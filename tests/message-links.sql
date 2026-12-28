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
end;
$$;
rollback;
