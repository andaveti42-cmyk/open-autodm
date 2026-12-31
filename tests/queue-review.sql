begin;
do $$
declare
  a uuid:=gen_random_uuid();
  other uuid:=gen_random_uuid();
  j uuid:=gen_random_uuid();
  stale uuid:=gen_random_uuid();
  event_ms bigint:=floor(extract(epoch from now())*1000)-10000;
  p jsonb;
  report jsonb;
begin
  insert into auth.users(id) values(a);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
    values(a,a,'review','test','dummy',now()-interval '2 days',null);
  insert into automations(id,user_id,instagram_account_id,name,type) values(a,a,a,'rule','dm_reply');
  p:=jsonb_build_object('instagramAccountId',a,'automationId',a,'triggerTimestamp',event_ms,
    'triggerUserId','secret-audience','triggerEventId','first','triggerType','dm','messageText','secret-text');
  insert into job_queue(id,job_type,payload,dedupe_key,status,attempts,last_error)
    values(j,'auto_dm',p,'review-check','failed',3,'Preflight retries exhausted');
  assert not has_function_privilege('authenticated','recover_queue_job(uuid,uuid,uuid)','execute');
  assert not has_function_privilege('anon','queue_review(uuid,uuid)','execute');
  assert queue_deadline(p||jsonb_build_object('sessionExpiresAtMs',event_ms+60000))
    =to_timestamp((event_ms+60000)::double precision/1000);
  assert queue_review(other,a) is null;
  assert queue_activity(other,a) is null;
  update job_queue set last_error='Unknown delivery outcome · HTTP 500 / code -1 secret-content' where id=j;
  assert queue_activity(a,a)#>>'{items,0,reason}'='Delivery uncertain · HTTP 500';
  assert queue_activity(a,a)::text not like '%secret-%';
  update job_queue set last_error='Preflight retries exhausted' where id=j;
  report:=queue_review(a,a);
  assert report::text not like '%secret-%';
  assert report#>>'{items,0,eligible}'='true',report::text;
  assert not recover_queue_job(other,a,j);
  update instagram_accounts set delivery_hold='stop' where id=a;
  assert not recover_queue_job(a,a,j);
  update instagram_accounts set delivery_hold=null where id=a;
  assert recover_queue_job(a,a,j);
  assert not recover_queue_job(a,a,j);
  update job_queue set status='failed',last_error='Preflight retries exhausted' where id=j;
  assert not recover_queue_job(a,a,j);
  insert into job_queue(id,job_type,payload,dedupe_key,run_after) values
   (stale,'auto_dm',p||jsonb_build_object('triggerTimestamp',event_ms-86400000),'review-expired',now()),
   (gen_random_uuid(),'auto_dm',p,'review-delayed',now()+interval '1 day');
  perform expire_queue_windows();
  assert queue_review(a,a)->>'expired'='2';
  assert not recover_queue_job(a,a,stale);
  insert into job_queue(job_type,payload,dedupe_key,status,attempts,last_error)
    values('auto_dm',p,'review-uncertain','failed',3,'Preflight retries exhausted') returning id into j;
  insert into delivery_attempts(account_id,job_id,action_key) values(a,j,'review-test');
  assert not recover_queue_job(a,a,j);
  assert queue_review(a,a)#>>'{items,0,urgent}'='true';
  assert finish_delivery((select id from delivery_attempts where job_id=j),false,'Unknown delivery outcome · HTTP 500 / code -1');
  assert (select delivery_since is not null and delivery_hold is null from instagram_accounts where id=a);
  assert not finish_delivery((select id from delivery_attempts where job_id=j),true,null);
  update instagram_accounts set delivery_after=null where id=a;
  insert into job_queue(job_type,payload,dedupe_key) select 'auto_dm',p,'load-'||x from generate_series(1,25) x;
  assert (select delivery_hold is null and delivery_after>now() from instagram_accounts where id=a);
  insert into delivery_attempts(account_id,job_id,action_key,started_at) values(a,stale,'lost',now()-interval '11 minutes');
  perform expire_queue_windows();
  assert (select outcome='review' from delivery_attempts where job_id=stale);
  insert into delivery_attempts(account_id,job_id,action_key) values(a,j,'policy');
  assert finish_delivery((select id from delivery_attempts where action_key='policy'),false,'Permission denied');
  assert (select delivery_since is null and delivery_hold='Permission denied' from instagram_accounts where id=a);
  assert not recover_queue_job(a,a,j);
  assert not has_function_privilege('authenticated','sample_autodm_health()','execute');
  assert not has_table_privilege('anon','autodm_health','select');
  perform sample_autodm_health();
  update autodm_health set sampled_at=now()-interval '49 hours';
  perform sample_autodm_health();
  perform sample_autodm_health();
  assert (select count(*)=1 and max(blocked)>0 and max(review)>0 from autodm_health);
end;
$$;
rollback;

begin;
do $$
declare
 a uuid:=gen_random_uuid(); j uuid:=gen_random_uuid(); ticket uuid:=gen_random_uuid();
begin
 insert into auth.users(id) values(a);
 insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
 values(a,a,'step','test','dummy',now()-interval '1 day',null);
 insert into automations(id,user_id,instagram_account_id,name,type) values(a,a,a,'rule','dm_reply');
 insert into job_queue(id,job_type,payload,dedupe_key,status,locked_at)
 values(j,'auto_dm',jsonb_build_object('triggerType','dm','automationId',a,'instagramAccountId',a,'triggerEventId','first','triggerUserId','person'),'atomic-step','processing',now());
 insert into delivery_attempts(id,account_id,job_id,action_key) values(ticket,a,j,'step');
 assert not finish_delivery_step(ticket,true,null,j,now()-interval '1 second','[]');
 assert finish_delivery_step(ticket,true,null,j,now(),'[{"type":"text"}]');
 assert not finish_delivery_step(ticket,true,null,j,now(),'[]');
 assert (select payload->'remainingResponses' from job_queue where id=j)='[{"type":"text"}]'::jsonb;
 assert not has_function_privilege('authenticated','ops_snapshot()','execute');
 assert not has_table_privilege('anon','ops_events','select');
 assert ops_snapshot()->'totals' is not null;
end $$;
rollback;

begin;
do $$
begin
  delete from ops_events where kind in ('watchdog','worker');
  delete from queue_heartbeat;
  perform watch_autodm();
  assert ops_snapshot()#>>'{watchdog,state}'='offline';
  assert ops_snapshot()->>'lastFault'='heartbeat';
  delete from ops_events where kind='watchdog';
  insert into queue_heartbeat(id,checked_at) values(1,now());
  perform watch_autodm();
  assert ops_snapshot()#>>'{watchdog,state}'='online';
  assert not has_function_privilege('authenticated','watch_autodm()','execute');
end $$;
rollback;
