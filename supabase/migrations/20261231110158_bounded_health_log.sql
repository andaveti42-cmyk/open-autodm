-- Global operational counters only. No payloads, identities or free text.
create table public.autodm_health (
  sampled_at timestamptz primary key,
  blocked bigint not null, failed bigint not null, review bigint not null,
  overdue bigint not null, heartbeat_seconds int not null, stale_attempts bigint not null,
  accepted bigint not null, throttled bigint not null, webhook_backlog bigint not null,
  db_bytes bigint not null
);
alter table public.autodm_health enable row level security;
revoke all on public.autodm_health from public,anon,authenticated;
grant select on public.autodm_health to service_role;

create function public.sample_autodm_health() returns void language plpgsql
security invoker set search_path=pg_catalog,public as $$
begin
  insert into public.autodm_health
  select date_bin(interval '5 minutes',now(),timestamptz '2000-01-01 UTC'),
    (select count(*) from instagram_accounts where is_active and (delivery_hold is not null or delivery_since is null)),
    (select count(*) from job_queue where status='failed' and updated_at>=now()-interval '30 minutes'),
    count(*) filter(where outcome='review' and finished_at>=now()-interval '30 minutes'),
    (select count(*) from job_queue where status='pending' and run_after<now()-interval '5 minutes'),
    coalesce((select greatest(0,extract(epoch from now()-checked_at)::int) from queue_heartbeat where id=1),999999),
    count(*) filter(where outcome='in_flight' and started_at<now()-interval '10 minutes'),
    count(*) filter(where outcome='accepted' and finished_at>=now()-interval '30 minutes'),
    count(*) filter(where outcome='throttled' and finished_at>=now()-interval '30 minutes'),
    (select count(*) from webhook_inbox where available_at<now()-interval '5 minutes' or failed_at is not null),
    pg_database_size(current_database())
  from delivery_attempts where outcome='in_flight' or finished_at>=now()-interval '30 minutes'
  on conflict do nothing;
  delete from public.autodm_health where sampled_at<=now()-interval '47 hours 55 minutes';
  delete from public.debug_events where created_at<=now()-interval '47 hours 55 minutes';
end $$;
revoke execute on function public.sample_autodm_health() from public,anon,authenticated,service_role;
create index autodm_recent_results on public.delivery_attempts(finished_at) where finished_at is not null;
-- Production already uses pg_cron. Local test databases need no extension.
do $$ begin
  if exists(select from pg_extension where extname='pg_cron') then
    perform cron.schedule('autodm-health-5m','*/5 * * * *','select public.sample_autodm_health()');
  end if;
end $$;
