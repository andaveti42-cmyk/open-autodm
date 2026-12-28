-- Apply before deploying the worker. Only service_role may consume the queues.
create table public.webhook_inbox (
  id uuid primary key default gen_random_uuid(),
  body jsonb,
  attempts int not null default 0,
  available_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  failed_at timestamptz
);
alter table public.webhook_inbox enable row level security;
revoke all on public.webhook_inbox from public, anon, authenticated;
grant select, insert, update, delete on public.webhook_inbox to service_role;
create index webhook_available on public.webhook_inbox(available_at) where failed_at is null;

create function public.take_webhook(p_id uuid default null)
returns setof public.webhook_inbox language plpgsql set search_path = public as $$
begin
  if p_id is null then
    delete from public.webhook_inbox where created_at < now() - interval '24 hours';
  end if;
  -- A crashed function leaves a two-minute lease. Stop after five claims.
  update public.webhook_inbox set failed_at = now(), body = null
    where attempts >= 5 and failed_at is null and available_at <= now();
  return query update public.webhook_inbox w
    set attempts = attempts + 1, available_at = now() + interval '2 minutes'
    where w.id = (select id from public.webhook_inbox
      where failed_at is null and available_at <= now() and attempts < 5
        and (p_id is null or id = p_id)
      order by available_at, id limit 1 for update skip locked)
    returning w.*;
end;
$$;
revoke execute on function public.take_webhook(uuid) from public, anon, authenticated;
grant execute on function public.take_webhook(uuid) to service_role;

alter table public.automation_sessions add column response_cursor int not null default 0;
create index queue_busy_account on public.job_queue ((payload->>'instagramAccountId'))
  where status = 'processing';

create or replace function public.claim_due_jobs(p_limit integer default 10)
returns setof public.job_queue language plpgsql security definer set search_path = public as $$
begin
  -- Serialize the short claim transaction only. Network sends run independently.
  perform pg_advisory_xact_lock(73019, 1);
  update public.job_queue set status = 'pending', locked_at = null
    where status = 'processing' and locked_at < now() - interval '10 minutes';
  return query
  with heads as (
    select distinct on (q.payload->>'instagramAccountId') q.id, q.run_after, q.created_at
    from public.job_queue q
    where q.status = 'pending' and q.run_after <= now()
      and not exists (select 1 from public.job_queue b where b.status = 'processing'
        and b.payload->>'instagramAccountId' = q.payload->>'instagramAccountId')
    order by q.payload->>'instagramAccountId', q.run_after, q.created_at, q.id
  )
  update public.job_queue j set status = 'processing', locked_at = clock_timestamp()
    where j.id in (select id from heads order by run_after, created_at, id limit p_limit)
      and j.status = 'pending' returning j.*;
end;
$$;
revoke execute on function public.claim_due_jobs(integer) from public, anon, authenticated;
grant execute on function public.claim_due_jobs(integer) to service_role;
revoke execute on function public.check_and_record_dm_rate_limit(uuid, integer) from public, anon, authenticated;
grant execute on function public.check_and_record_dm_rate_limit(uuid, integer) to service_role;

create table public.queue_heartbeat (
  id int primary key check (id = 1),
  checked_at timestamptz not null default now()
);
alter table public.queue_heartbeat enable row level security;
revoke all on public.queue_heartbeat from public, anon, authenticated;
grant select, insert, update on public.queue_heartbeat to service_role;
create index queue_account_status on public.job_queue ((payload->>'instagramAccountId'), status, run_after);

create function public.queue_summary(p_account uuid)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'ready', count(*) filter (where status = 'pending' and run_after <= now()),
    'delayed', count(*) filter (where status = 'pending' and run_after > now()),
    'processing', count(*) filter (where status = 'processing'),
    'failed', count(*) filter (where status = 'failed' and updated_at >= now()-interval '24 hours'),
    'lastCheck', (select checked_at from public.queue_heartbeat where id = 1),
    'nextDue', min(run_after) filter (where status = 'pending' and run_after > now())
  ) from public.job_queue where payload->>'instagramAccountId' = p_account::text and status <> 'done';
$$;
revoke execute on function public.queue_summary(uuid) from public, anon, authenticated;
grant execute on function public.queue_summary(uuid) to service_role;
