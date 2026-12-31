begin;
do $$
declare
  a uuid:=gen_random_uuid(); j uuid; token1 uuid:=gen_random_uuid(); token2 uuid:=gen_random_uuid();
  lease timestamptz:=clock_timestamp(); result jsonb; stats record;
begin
  insert into auth.users(id) values(a);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
    values(a,a,'creator','test','dummy',now()-interval '2 days',null);
  insert into automations(id,user_id,instagram_account_id,name,type) values(a,a,a,'rule','comment_dm');
  insert into job_queue(job_type,dedupe_key,status,locked_at,payload)
    values('auto_dm','link-test','processing',lease,jsonb_build_object(
    'instagramAccountId',a,'automationId',a,'triggerUserId','visitor','triggerType','comment',
    'postId','post1','triggerEventId','comment1','triggerTimestamp',floor(extract(epoch from now())*1000))) returning id into j;
  insert into automation_sessions(automation_id,instagram_account_id,audience_ig_user_id,source_comment_id,expires_at)
    values(a,a,'visitor','first',now()+interval '1 hour'),(a,a,'visitor','second',now()+interval '1 hour');
  begin
    insert into automation_sessions(automation_id,instagram_account_id,audience_ig_user_id,source_comment_id,expires_at)
      values(a,a,'visitor','first',now()+interval '1 hour');
    raise exception 'Duplicate session accepted';
  exception when unique_violation then null; end;
  assert not has_table_privilege('authenticated','message_links','select');
  assert not has_function_privilege('anon','record_link_open(uuid)','execute');
  begin
    perform reserve_link_delivery(j,lease,'creator','{"comment_id":"comment1"}',
      jsonb_build_array(jsonb_build_object('token',token1,'destination','http://example.org')));
    raise exception 'unexpected destination';
  exception when check_violation then null;
  end;
  assert not exists(select 1 from delivery_attempts where job_id=j);
  result:=reserve_link_delivery(j,lease,'creator','{"comment_id":"comment1"}',
    jsonb_build_array(jsonb_build_object('token',token1,'destination','https://example.org/article'),
    jsonb_build_object('token',token2,'destination','https://example.org/article')));
  assert result ? 'ticket',result::text;
  perform record_link_open(token1);
  assert not exists(select 1 from link_stats(a,a,now()-interval '1 hour',now()+interval '1 hour',null));
  assert finish_delivery((result->>'ticket')::uuid,true,null);
  perform record_link_open(token1);
  perform record_link_open(token2);
  select * into strict stats from link_stats(a,a,now()-interval '1 hour',now()+interval '1 hour',a);
  assert stats.sends=1 and stats.recipients=1 and stats.opens=3 and stats.clicked=1 and stats.post_id='post1';
  assert not exists(select 1 from link_stats(gen_random_uuid(),a,now()-interval '1 hour',now()+interval '1 hour',null));
  assert not exists(select 1 from link_stats(a,a,now()-interval '1 hour',now()+interval '1 hour',gen_random_uuid()));
  -- A second reel can receive a new private reply.
  update automations set keywords=array['*ANY_LINK*'],dm_opening_message='https://example.org' where id=a;
  update instagram_accounts set delivery_after=null where id=a;
  insert into dm_sent_log(instagram_account_id,automation_id,trigger_user_id,trigger_event_id)
    values(a,a,'visitor','comment1') on conflict do nothing;
  insert into job_queue(job_type,dedupe_key,status,locked_at,payload)
    select 'auto_dm','link-second','processing',lease,payload||'{"triggerEventId":"comment2","postId":"post2"}'::jsonb
    from job_queue where id=j returning id into j;
  result:=reserve_delivery(j,lease,'creator','{"comment_id":"comment2"}');
  assert result ? 'ticket',result::text;
  assert queue_activity(gen_random_uuid(),a) is null;
  assert not defer_rejected_comment((result->>'ticket')::uuid,j,lease-interval '1 second',120);
  assert defer_rejected_comment((result->>'ticket')::uuid,j,lease,120);
  assert not defer_rejected_comment((result->>'ticket')::uuid,j,lease,120);
  assert (select delivery_after>now()+interval '119 seconds' from instagram_accounts where id=a);
  assert jsonb_array_length(queue_activity(a,a)->'items')=2;
  assert (reserve_delivery(j,lease,'creator','{"comment_id":"comment2"}') ? 'wait');
  update instagram_accounts set delivery_after=null where id=a;
  result:=reserve_delivery(j,lease,'creator','{"comment_id":"comment2"}');
  assert result ? 'ticket',result::text;
  update instagram_accounts set last_public_reply='👍' where id=a;
  update automations set comment_reply_options=array['❤️','👍'] where id=a;
  assert not claim_public_reply(j,lease,'❤️');
  assert finish_delivery((result->>'ticket')::uuid,true,null);
  assert (select jsonb_array_length(item->'history')=2 and item->'history'->1->>'outcome'='accepted'
    from jsonb_array_elements(queue_activity(a,a)->'items') item where item->>'id'=j::text)
    is true,'missing delivery history after rejection and acceptance';
  assert not has_function_privilege('authenticated','take_comment_reply(text[])','execute');
  assert take_comment_reply(array[gen_random_uuid()::text]) is null;
  update instagram_accounts set delivery_hold='stop' where id=a;
  assert take_comment_reply(array[a::text]) is null;
  update instagram_accounts set delivery_hold=null where id=a;
  begin
    assert (take_comment_reply(array[a::text])->>'message'='❤️') is true,'missing independent reply';
    assert take_comment_reply(array[a::text]) is null;
    assert not claim_public_reply(j,lease,'❤️');
    update delivery_attempts set reply_due=now()+interval '3 minutes',reply_state='pending'
      where job_id=j and outcome='accepted';
    assert take_comment_reply(array[a::text]) is null,'retry too early';
    update delivery_attempts set reply_due=now()-interval '1 second'
      where job_id=j and outcome='accepted';
    assert (take_comment_reply(array[a::text])->>'attempt'='1') is true,'retry missing';
    assert take_comment_reply(array[a::text]) is null;
    assert (select count(*)=1 from delivery_attempts where job_id=j and outcome='accepted');
    raise exception sqlstate 'P1001';
  exception when sqlstate 'P1001' then null;
  end;
  assert not claim_public_reply(j,lease,'wrong');
  assert not claim_public_reply(j,lease,'👍');
  assert claim_public_reply(j,lease,'❤️');
  assert not claim_public_reply(j,lease,'❤️');
  result:=reserve_delivery(j,lease,'creator','{"comment_id":"comment2"}');
  assert result ? 'blocked',result::text;
  assert not has_function_privilege('anon','take_comment_audit(text[])','execute');
  assert take_comment_audit(array[gen_random_uuid()::text]) is null;
  assert (take_comment_audit(array[a::text])->>'rule'=a::text) is true;
  assert take_comment_audit(array[a::text]) is null;
  assert queue_activity(a,a)::text not like '%dummy%';
end;
$$;
rollback;
