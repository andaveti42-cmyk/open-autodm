begin;
do $$
declare
  a uuid:=gen_random_uuid(); other uuid:=gen_random_uuid(); th uuid; req uuid:=gen_random_uuid();
  ts bigint:=floor(extract(epoch from now())*1000)-10000;
  job job_queue; res jsonb;
begin
  insert into auth.users(id) values(a);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
    values(a,a,'creator','test','dummy',now()-interval '2 days',null);
  insert into automations(id,user_id,instagram_account_id,name,type) values(a,a,a,'rule','dm_reply');
  assert not has_table_privilege('authenticated','inbox_messages','select');
  assert not has_function_privilege('authenticated','inbox_action(uuid,uuid,uuid,text,text[],text,uuid)','execute');
  assert inbox_record(a,'visitor','m1',ts,'Hello','incoming','message');
  perform inbox_record(a,'visitor','m1',ts,'Hello','incoming','message');
  select id into strict th from inbox_threads where account_id=a;
  assert (select count(*)=1 from inbox_messages where thread_id=th);
  assert not inbox_action(other,a,th,'take',null,null,null);
  assert inbox_action(a,a,th,'tags',array['Lead'],null,null);
  insert into job_queue(job_type,dedupe_key,payload)
    values('auto_dm','inbox-queued',jsonb_build_object('instagramAccountId',a,'automationId',a,'triggerUserId','visitor',
      'triggerType','dm','triggerEventId','m1','triggerTimestamp',ts));
  assert inbox_action(a,a,th,'pause',null,null,null);
  assert not exists(select 1 from claim_guarded_jobs(array[a::text],1));
  assert inbox_action(a,a,th,'resume',null,null,null);
  assert not inbox_record(a,'visitor','m1',ts,'Hello','incoming','message');
  assert inbox_action(a,a,th,'reply',null,'Hi',req);
  assert not inbox_action(a,a,th,'reply',null,'Hi',req);
  select * into strict job from claim_guarded_jobs(array[a::text],1);
  assert job.job_type='operator';
  assert reserve_delivery(job.id,job.locked_at,'creator','{"id":"wrong"}') ? 'blocked';
  res:=reserve_delivery(job.id,job.locked_at,'creator','{"id":"visitor"}');
  assert res ? 'ticket',res::text;
  assert finish_delivery((res->>'ticket')::uuid,true,null);
  update job_queue set status='done' where id=job.id;
  assert inbox_action(a,a,th,'reply',null,'Another',gen_random_uuid());
  assert not exists(select 1 from claim_guarded_jobs(array[a::text],1));
  update instagram_accounts set delivery_after=null where id=a; -- simulate elapsed account cooldown
  select * into strict job from claim_guarded_jobs(array[a::text],1);
  assert not inbox_record(a,'visitor','m2',ts+100,'STOP','incoming','stop');
  assert reserve_delivery(job.id,job.locked_at,'creator','{"id":"visitor"}') ? 'blocked';
  assert not inbox_action(a,a,th,'resume',null,null,null);
  assert not inbox_action(a,a,th,'reply',null,'Hi',gen_random_uuid());
  perform inbox_record(a,'old','old1',ts-86400000,'Hello','incoming','message');
  select id into strict th from inbox_threads where audience='old';
  perform inbox_record(a,'old','old2',ts,'Outgoing','outgoing','message');
  assert not inbox_action(a,a,th,'reply',null,'Hi',gen_random_uuid());
end;
$$;
rollback;
