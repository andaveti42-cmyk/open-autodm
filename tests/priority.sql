begin;
do $$
declare a uuid:=gen_random_uuid(); p jsonb; winner text;
begin
  insert into auth.users(id) values(a);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
    values(a,a,'priority','test','dummy',now()-interval '1 day',null);
  p:=jsonb_build_object('instagramAccountId',a,'triggerTimestamp',floor(extract(epoch from now())*1000));
  insert into job_queue(job_type,payload,dedupe_key,run_after) values
    ('operator',p||'{"triggerUserId":"a"}','priority-a',now()-interval '10 seconds'),
    ('follow_up',p||'{"triggerUserId":"b"}','priority-b',now());
  select job_type into winner from claim_guarded_jobs(array[a::text],3);
  assert winner='follow_up','confirmation waited behind recent operator job';
  assert not exists(select from claim_guarded_jobs(array[a::text],3));
end $$;
rollback;
