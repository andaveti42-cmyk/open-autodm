begin;
do $$
declare a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); t bigint:=floor(extract(epoch from now())*1000);
begin
 insert into auth.users(id) values(a),(b);
 insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted)
 values(a,a,'stop-test','a','dummy'),(b,b,'other-test','b','dummy');
 insert into webhook_inbox(created_at,body) values(now()-interval '25 hours',
 jsonb_build_object('object','instagram','entry',jsonb_build_array(jsonb_build_object('id','stop-test','messaging',
 (select jsonb_agg(jsonb_build_object('sender',jsonb_build_object('id','u'||i),
 'recipient',jsonb_build_object('id','stop-test'),'timestamp',t-90000000,
 'message',jsonb_build_object('mid','m'||i,'text',case i%3 when 0 then 'դադարեցնել' when 1 then 'STOP!' else 'стоп' end)))
 from generate_series(1,100) i)))));
 -- Simulate worker outage until the queue cleaner runs.
 perform take_webhook(null);
 assert (select count(*) from inbox_threads where account_id=a and stopped)=100,'opt-outs lost after outage';
 assert not exists(select from inbox_threads where account_id=b and stopped),'cross-account stop';
end $$;
rollback;
begin;
do $$
declare a uuid:=gen_random_uuid(); j uuid:=gen_random_uuid(); sid uuid:=gen_random_uuid(); ticket uuid:=gen_random_uuid(); k int;
begin
 insert into auth.users(id) values(a);
 insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
 values(a,a,'progress-test','a','dummy',now()-interval '1 day',null);
 insert into automations(id,user_id,instagram_account_id,name,type) values(a,a,a,'flow','dm_reply');
 insert into automation_sessions(id,automation_id,instagram_account_id,audience_ig_user_id,expires_at,response_snapshot)
 values(sid,a,a,'user',now()+interval '1 day','[{"content":"one"},{"content":"two"}]');
 insert into job_queue(id,job_type,payload,dedupe_key,status,locked_at)
 values(j,'follow_up',jsonb_build_object('sessionId',sid,'sessionStep',1,'instagramAccountId',a,'automationId',a,'triggerUserId','user'),'progress-test','processing',now());
 for k in 0..1 loop
  ticket:=gen_random_uuid();
  insert into delivery_attempts(id,account_id,job_id,action_key) values(ticket,a,j,'session:'||sid||':1:'||k);
  if to_regprocedure('public.finish_session_delivery(uuid,uuid,timestamptz,boolean)') is null then
    assert finish_delivery(ticket,true,null);
  else
    assert not finish_session_delivery(ticket,j,now()-interval '1 second',false);
    assert finish_session_delivery(ticket,j,now(),false);
    assert not finish_session_delivery(ticket,j,now(),false);
  end if;
  -- No second database write is possible if the process dies after acknowledgement.
  assert (select response_cursor=k+1 and completed=(k=1) from automation_sessions where id=sid),'accepted follow-up has stale progress';
 end loop;
end $$;
rollback;

begin;
do $$
declare a uuid:=gen_random_uuid(); j uuid:=gen_random_uuid(); p jsonb; u text; attempted boolean;
begin
 insert into auth.users(id) values(a);
 insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
 values(a,a,'comment-test','c','dummy',now()-interval '2 days',null);
 insert into automations(id,user_id,instagram_account_id,name,type) values(a,a,a,'rule','comment_dm');
 foreach u in array array['accepted','review','in_flight','never_sent'] loop
   j:=gen_random_uuid();
   p:=jsonb_build_object('instagramAccountId',a,'triggerType','comment','postId','post','triggerUserId',u,
     'automationId',a,'triggerEventId','old-'||u,'triggerTimestamp',floor(extract(epoch from now())*1000)-5000);
   insert into job_queue(id,job_type,payload,dedupe_key,status,last_error,attempts)
   values(j,'auto_dm',p,'old-'||u,'failed','Preflight retries exhausted',3);
   if u<>'never_sent' then
    insert into delivery_attempts(account_id,job_id,action_key,outcome) values(a,j,'comment_event:old-'||u,u);
   end if;
   attempted:=true;
   begin
    insert into job_queue(job_type,payload,dedupe_key) values('auto_dm',p||jsonb_build_object(
      'triggerTimestamp',floor(extract(epoch from now())*1000),'triggerEventId','new-'||u),'old-'||u);
   exception when unique_violation then attempted:=false;
   end;
   assert attempted=(u='never_sent'),'new comment incorrectly handled for '||u;
   assert not recover_queue_job(a,a,j),'obsolete job revived';
 end loop;
end $$;
rollback;
