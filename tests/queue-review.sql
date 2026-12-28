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
  update delivery_attempts set outcome='review' where job_id=j;
  assert not recover_queue_job(a,a,j);
end;
$$;
rollback;
