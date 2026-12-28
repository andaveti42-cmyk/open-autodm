-- Use only in a fresh, disposable database with empty queues.
insert into webhook_inbox(body) values ('{"object":"instagram","entry":[]}');
insert into job_queue(job_type,payload,dedupe_key)
select 'auto_dm',jsonb_build_object('instagramAccountId', (i % 4)::text), 'test_'||i from generate_series(1,100) i;
insert into job_queue(job_type,payload,dedupe_key,run_after)
values ('auto_dm','{"instagramAccountId":"future"}','later',now()+interval '1 hour');
do $$
begin
  assert not has_function_privilege('anon','public.claim_due_jobs(integer)','execute');
  assert not has_function_privilege('authenticated','public.take_webhook(uuid)','execute');
  assert has_function_privilege('service_role','public.take_webhook(uuid)','execute');
  assert not has_table_privilege('authenticated','public.webhook_inbox','select');
end;
$$;
do $$
declare
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  summary jsonb;
begin
  insert into job_queue(job_type,payload,dedupe_key,status,run_after)
  values ('auto_dm',jsonb_build_object('instagramAccountId',a),'summary-a','pending',now()+interval '5 minutes'),
         ('auto_dm',jsonb_build_object('instagramAccountId',b),'summary-b','failed',now());
  summary := queue_summary(a);
  assert summary->>'delayed' = '1' and summary->>'failed' = '0';
  assert queue_summary(b)->>'failed' = '1';
  assert not has_function_privilege('authenticated','public.queue_summary(uuid)','execute');
end;
$$;

-- Replaying one logical action must create exactly one queue row.
do $$
begin
  insert into job_queue(job_type,payload,dedupe_key)
  select 'auto_dm','{"instagramAccountId":"replay"}'::jsonb,'same-event'
  from generate_series(1,100)
  on conflict (dedupe_key) do nothing;
  assert (select count(*) from job_queue where dedupe_key='same-event') = 1;
end;
$$;
