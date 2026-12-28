begin;
do $$
declare
  a uuid := gen_random_uuid();
  t timestamptz := date_trunc('milliseconds',now())-interval '2 hours';
  event_ms bigint := extract(epoch from t)*1000;
  j uuid;
  lease timestamptz := clock_timestamp();
  r jsonb;
  recipient jsonb := '{"id":"visitor"}';
begin
  insert into auth.users(id) values(a);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
    values(a,a,'creator','test','fixture',t-interval '1 day',null);
  insert into automations(id,user_id,instagram_account_id,name,type) values(a,a,a,'rule','dm_reply');
  insert into dm_sent_log(instagram_account_id,automation_id,trigger_user_id,trigger_event_id,sent_at)
    values(a,a,'visitor','first',t);
  insert into job_queue(job_type,dedupe_key,status,locked_at,payload)
    values('auto_dm','repeat-test','processing',lease,jsonb_build_object(
    'instagramAccountId',a,'automationId',a,'triggerUserId','visitor','triggerType','dm',
    'triggerEventId','second','triggerTimestamp',event_ms+3599999)) returning id into j;
  assert reserve_delivery(j,lease,'creator',recipient)->>'blocked'='Repeat not eligible';
  update automations set dm_cooldown_minutes=60 where id=a;
  assert reserve_delivery(j,lease,'creator',recipient)->>'blocked'='Repeat not eligible';
  update job_queue set payload=payload||'{"dmCooldownMinutes":60}'::jsonb where id=j;
  assert reserve_delivery(j,lease,'creator',recipient)->>'blocked'='Repeat not eligible';
  update job_queue set payload=payload||jsonb_build_object('triggerTimestamp',event_ms+3600000) where id=j;
  r:=reserve_delivery(j,lease,'creator',recipient);
  assert r ? 'ticket', r::text;
  assert finish_delivery((r->>'ticket')::uuid,true,null);
  assert (select count(*) from dm_sent_log where automation_id=a)=2;
  assert reserve_delivery(j,lease,'creator',recipient)->>'blocked'='Action already attempted';
  update job_queue set payload=payload||'{"triggerEventId":"third"}'::jsonb where id=j;
  assert reserve_delivery(j,lease,'creator',recipient)->>'blocked'='Repeat not eligible';
  assert (select count(*) from delivery_attempts where account_id=a)=1;
  assert not has_function_privilege('authenticated','reserve_delivery(uuid,timestamptz,text,jsonb)','execute');
end;
$$;
rollback;

begin;
do $$
declare
  a uuid := gen_random_uuid();
  item record;
  picked job_queue;
  expected text;
begin
  insert into auth.users(id) values(a);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
    values(a,a,'priority','test','fixture',now()-interval '1 day',null);
  for item in select * from (values
    ('old','u0','comment',600,600), ('comment','u1','comment',70,70),
    ('dm','u2','dm',40,40), ('button','u3','dm_reply_followup',5,5),
    ('waiting','u4','dm',90,-600), ('later','u4','dm_reply_followup',12,12)
  ) as cases(label,visitor,kind,age,due) loop
    insert into job_queue(job_type,dedupe_key,created_at,run_after,payload)
      values(case when item.kind='dm_reply_followup' then 'follow_up' else 'auto_dm' end,
        item.label||'-priority',now()-make_interval(secs=>item.age),now()-make_interval(secs=>item.due),
        jsonb_build_object('instagramAccountId',a,'triggerUserId',item.visitor,'postId','priority-post','triggerType',item.kind));
  end loop;
  foreach expected in array array['old','button','dm','comment'] loop
    select * into picked from claim_guarded_jobs(array[a::text],1);
    assert picked.dedupe_key=expected||'-priority', coalesce(picked.dedupe_key,'missing');
    update job_queue set status='done' where id=picked.id;
  end loop;
  assert not exists(select 1 from claim_guarded_jobs(array[a::text],1));
end;
$$;
rollback;
