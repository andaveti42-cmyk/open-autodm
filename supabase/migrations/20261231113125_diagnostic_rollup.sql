-- Completed five-minute UTC buckets. Independent of the delivery transaction.
create table public.autodm_diagnostics (
  bucket timestamptz primary key,
  no_active_rule bigint not null, debug_errors bigint not null,
  jobs_failed bigint not null, unknown_delivery bigint not null,
  http_5xx bigint not null, meta_code_1 bigint not null,
  accepted bigint not null, review bigint not null
);
alter table public.autodm_diagnostics enable row level security;
revoke all on public.autodm_diagnostics from public,anon,authenticated;
grant select on public.autodm_diagnostics to service_role;

create function public.collect_autodm_diagnostics() returns void
language plpgsql security invoker set search_path=pg_catalog as $$
declare
  stop_at timestamptz := date_bin(interval '5 minutes',now(),timestamptz '2000-01-01 UTC');
  start_at timestamptz;
begin
  select greatest(stop_at-interval '47 hours 55 minutes',
    coalesce(max(bucket)-interval '5 minutes',stop_at-interval '48 hours'))
    into start_at from public.autodm_diagnostics;
  insert into public.autodm_diagnostics
  with d as (
    select date_bin(interval '5 minutes',created_at,start_at) b,
      count(*) filter(where event_type='automations_fetch' and status='skipped') skips,
      count(*) filter(where level='error') errors
    from public.debug_events where created_at>=start_at and created_at<stop_at group by 1
  ), j as (
    select date_bin(interval '5 minutes',updated_at,start_at) b, count(*) failures,
      count(*) filter(where last_error like 'Unknown delivery outcome%') unknowns,
      count(*) filter(where last_error ~ 'HTTP 5[0-9]{2}') server_errors,
      count(*) filter(where last_error ~ 'code 1([^0-9]|$)') ones
    from public.job_queue where status='failed' and updated_at>=start_at and updated_at<stop_at group by 1
  ), a as (
    select date_bin(interval '5 minutes',finished_at,start_at) b,
      count(*) filter(where outcome='accepted') ok,count(*) filter(where outcome='review') uncertain
    from public.delivery_attempts where finished_at>=start_at and finished_at<stop_at group by 1
  )
  select b,coalesce(skips,0),coalesce(errors,0),coalesce(failures,0),coalesce(unknowns,0),
    coalesce(server_errors,0),coalesce(ones,0),coalesce(ok,0),coalesce(uncertain,0)
  from generate_series(start_at,stop_at-interval '5 minutes',interval '5 minutes') t(b)
  left join d using(b) left join j using(b) left join a using(b)
  on conflict(bucket) do update set no_active_rule=excluded.no_active_rule,debug_errors=excluded.debug_errors,
    jobs_failed=excluded.jobs_failed,unknown_delivery=excluded.unknown_delivery,http_5xx=excluded.http_5xx,
    meta_code_1=excluded.meta_code_1,accepted=excluded.accepted,review=excluded.review;
  delete from public.autodm_diagnostics where bucket<=now()-interval '48 hours';
end $$;
revoke execute on function public.collect_autodm_diagnostics() from public,anon,authenticated,service_role;
select public.collect_autodm_diagnostics();
do $$ begin
  if exists(select from pg_extension where extname='pg_cron') then
    perform cron.schedule('autodm-diagnostics-5m','*/5 * * * *','select public.collect_autodm_diagnostics()');
  end if;
end $$;
