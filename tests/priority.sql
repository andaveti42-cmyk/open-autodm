begin;
do $$
declare a uuid:=gen_random_uuid(); p jsonb; winner text;
begin
  insert into auth.users(id) values(a);
  insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold)
    values(a,a,'priority','test','dummy',now()-interval '1 day',null);
  insert into automations(id,user_id,instagram_account_id,name,type,keywords,created_at,updated_at)
    values(a,a,a,'rule','comment_dm',array['*ANY_LINK*'],now()-interval '1 hour',now()-interval '1 hour');
  update instagram_accounts set recovery_since=now()-interval '10 minutes' where id=a;
  perform take_comment_audit(array[a::text]);
  assert not has_function_privilege('authenticated','recover_comment_gap(uuid,uuid,text,text,text,timestamptz)','execute');
  assert not recover_comment_gap(a,a,'12','34','56',now()-interval '12 minutes');
  assert not recover_comment_gap(a,a,'12','34','56',now()-interval '1 minute');
  assert recover_comment_gap(a,a,'12','34','56',now()-interval '4 minutes');
  assert not recover_comment_gap(a,a,'12','34','57',now()-interval '3 minutes');
  assert (select count(*)=1 from comment_receipts where account_id=a);
  assert jsonb_array_length(queue_activity(a,a)->'forecast')=1;
  assert recover_comment_gap(a,a,'12','35','58',now()-interval '4 minutes');
  assert not recover_comment_gap(a,a,'12','36','59',now()-interval '4 minutes');
  begin
    insert into job_queue(job_type,dedupe_key,payload)
      select job_type,'different-key',payload from job_queue where dedupe_key='comment_'||a||'_12_34';
    raise exception 'late webhook duplicated recovered comment';
  exception when unique_violation then null;
  end;
  p:=jsonb_build_object('instagramAccountId',a,'triggerTimestamp',floor(extract(epoch from now())*1000));
  insert into job_queue(job_type,payload,dedupe_key,run_after) values
    ('operator',p||'{"triggerUserId":"a"}','priority-a',now()-interval '10 seconds'),
    ('follow_up',p||'{"triggerUserId":"b"}','priority-b',now());
  select job_type into winner from claim_guarded_jobs(array[a::text],3);
  assert winner='follow_up','confirmation waited behind recent operator job';
  assert not exists(select from claim_guarded_jobs(array[a::text],3));
end $$;
rollback;
