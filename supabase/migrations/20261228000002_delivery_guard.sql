-- Deploy only after stopping legacy workers. All accounts start in review mode.
alter table public.instagram_accounts
  add column delivery_since timestamptz,
  add column delivery_hold text default 'Manual review required',
  add column delivery_after timestamptz;
alter table public.automation_sessions add column response_snapshot jsonb;
create table public.delivery_attempts (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.instagram_accounts(id) on delete cascade,
  job_id uuid not null,
  action_key text not null,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  outcome text not null default 'in_flight' check (outcome in ('in_flight','accepted','review')),
  unique(account_id, action_key)
);
alter table public.delivery_attempts enable row level security;
revoke all on public.delivery_attempts from public, anon, authenticated;
grant select, insert, update, delete on public.delivery_attempts to service_role;
create index delivery_window on public.delivery_attempts(account_id, started_at);
create unique index one_request_in_flight on public.delivery_attempts(account_id) where outcome='in_flight';

-- Older application versions have no send guard. They must never claim these jobs.
create or replace function public.claim_due_jobs(p_limit integer default 10)
returns setof public.job_queue language sql as $$ select * from public.job_queue where false $$;

create function public.claim_guarded_jobs(p_accounts text[],p_limit integer default 1)
returns setof public.job_queue language plpgsql set search_path = public as $$
begin
  perform pg_advisory_xact_lock(73019, 1);
  update job_queue set status='pending', locked_at=null
    where status='processing' and payload->>'instagramAccountId'=any(p_accounts) and locked_at < now()-interval '10 minutes';
  -- Expired work must never become a catch-up campaign.
  update job_queue set status='failed', last_error='Expired before delivery'
    where status='pending' and payload->>'instagramAccountId'=any(p_accounts) and created_at < now()-interval '24 hours';
  return query
  with heads as (
    select distinct on (a.id) q.id, q.run_after, q.created_at
    from job_queue q join instagram_accounts a on a.id::text=q.payload->>'instagramAccountId'
    where q.status='pending' and q.run_after<=now() and a.is_active and a.id::text=any(p_accounts)
      and a.delivery_since is not null and a.delivery_hold is null
      and q.created_at >= a.delivery_since
      and coalesce(a.delivery_after, '-infinity') <= now()
      and coalesce(a.paused_until, '-infinity') <= now()
      and not exists (select 1 from delivery_attempts d where d.account_id=a.id and d.outcome='in_flight')
      and not exists (select 1 from job_queue b where b.status='processing'
        and b.payload->>'instagramAccountId'=a.id::text)
    order by a.id, q.run_after, q.created_at, q.id
  )
  update job_queue j set status='processing', locked_at=clock_timestamp()
    where j.id in (select id from heads order by run_after,created_at,id limit greatest(1,least(p_limit,25)))
      and j.status='pending' returning j.*;
end;
$$;

-- Every HTTP send needs a new reservation. Tokens are never reused on process death.
create function public.reserve_delivery(p_job uuid,p_lease timestamptz,p_igsid text,p_recipient jsonb)
returns jsonb language plpgsql set search_path = public as $$
declare
  j job_queue;
  a instagram_accounts;
  s automation_sessions;
  t timestamptz;
  event_at timestamptz;
  earliest timestamptz;
  k text;
  ticket uuid;
begin
  select * into j from job_queue where id=p_job and status='processing'
    and locked_at=p_lease and locked_at > now()-interval '90 seconds' for update;
  if not found then return '{"blocked":"Invalid lease"}'; end if;
  select * into a from instagram_accounts where id::text=j.payload->>'instagramAccountId'
    and instagram_user_id=p_igsid and is_active for update;
  t := clock_timestamp();
  if a.id is null or a.delivery_since is null or a.delivery_hold is not null
     or j.created_at < a.delivery_since or a.paused_until > t or a.token_expires_at <= t
     or exists (select 1 from delivery_attempts where account_id=a.id and outcome='in_flight')
     or not exists (select 1 from automations where id::text=j.payload->>'automationId'
       and is_active and instagram_account_id=a.id)
  then return '{"blocked":"Delivery locked"}'; end if;
  event_at := to_timestamp((j.payload->>'triggerTimestamp')::double precision/1000);
  if event_at is null or not isfinite(event_at) or event_at < a.delivery_since
     or event_at > t or event_at <= t-interval '24 hours' or nullif(j.payload->>'triggerUserId','') is null
     or nullif(j.payload->>'triggerEventId','') is null
  then return '{"blocked":"Invalid or expired event"}'; end if;
  if j.payload->>'triggerType'='comment' then
    if p_recipient is distinct from jsonb_build_object('comment_id',j.payload->>'triggerEventId')
       or nullif(j.payload->>'postId','') is null
    then return '{"blocked":"Private reply only"}'; end if;
    k := 'comment:'||(j.payload->>'postId')||':'||(j.payload->>'triggerUserId');
  elsif j.payload->>'triggerType' in ('dm','story_reply','dm_reply_followup')
      and p_recipient=jsonb_build_object('id',j.payload->>'triggerUserId') then
    if j.job_type='follow_up' then
      select * into s from automation_sessions where id::text=j.payload->>'sessionId'
        and instagram_account_id=a.id and automation_id::text=j.payload->>'automationId'
        and audience_ig_user_id=j.payload->>'triggerUserId' and not completed and expires_at>t
        and started_at>=a.delivery_since and current_step::text=j.payload->>'sessionStep';
      if not found then return '{"blocked":"Stale conversation"}'; end if;
      k := 'session:'||s.id||':'||s.current_step||':'||s.response_cursor;
    else
      k := 'event:'||(j.payload->>'triggerEventId')||':'||
        coalesce(jsonb_array_length(j.payload->'remainingResponses'),-1);
    end if;
  else return '{"blocked":"Unexpected recipient"}'; end if;
  if exists(select 1 from delivery_attempts where account_id=a.id and action_key=k)
    then return '{"blocked":"Action already attempted"}'; end if;

  -- Conservative pilot ceilings, not Instagram guarantees. Count every attempt.
  select greatest(a.delivery_after,
    case when count(*) filter(where started_at>t-interval '1 hour')>=10
      then min(started_at) filter(where started_at>t-interval '1 hour')+interval '1 hour' end,
    case when count(*)>=30 then min(started_at)+interval '24 hours' end)
    into earliest from delivery_attempts where account_id=a.id and started_at>t-interval '24 hours';
  if earliest>t then
    update instagram_accounts set delivery_after=earliest where id=a.id;
    return jsonb_build_object('wait',ceil(extract(epoch from earliest-t)));
  end if;
  insert into delivery_attempts(account_id,job_id,action_key) values(a.id,j.id,k) returning id into ticket;
  return jsonb_build_object('ticket',ticket);
end;
$$;

create function public.finish_delivery(p_ticket uuid,p_accepted boolean,p_reason text)
returns boolean language plpgsql set search_path = public as $$
declare target uuid;
begin
  if p_accepted is null then return false; end if;
  update delivery_attempts set finished_at=clock_timestamp(),
    outcome=case when p_accepted then 'accepted' else 'review' end
    where id=p_ticket and outcome='in_flight' returning account_id into target;
  if not found then return false; end if;
  update instagram_accounts set delivery_after=greatest(delivery_after,clock_timestamp()+interval '60 seconds'),
    delivery_hold=case when p_accepted then delivery_hold else coalesce(delivery_hold,left(p_reason,100),'Review required') end,
    delivery_since=case when p_accepted then delivery_since else null end
    where id=target;
  return true;
end;
$$;

revoke execute on function public.claim_guarded_jobs(text[],integer), public.reserve_delivery(uuid,timestamptz,text,jsonb),
  public.finish_delivery(uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.claim_guarded_jobs(text[],integer), public.reserve_delivery(uuid,timestamptz,text,jsonb),
  public.finish_delivery(uuid,boolean,text) to service_role;

-- A sudden burst suspends delivery. Pending rows remain available for inspection.
create index queue_account_arrival on public.job_queue ((payload->>'instagramAccountId'),created_at);
create function public.watch_delivery_burst() returns trigger language plpgsql set search_path=public as $$
declare a instagram_accounts;
begin
  select * into a from instagram_accounts where id::text=new.payload->>'instagramAccountId' for update;
  if a.delivery_since is not null and a.delivery_hold is null and
     (select count(*) from job_queue where payload->>'instagramAccountId'=a.id::text
       and created_at>=greatest(a.delivery_since,clock_timestamp()-interval '60 seconds')) >= 20 then
    update instagram_accounts set delivery_since=null, delivery_hold='Burst detected. Manual review required' where id=a.id;
  end if;
  return new;
end;
$$;
revoke execute on function public.watch_delivery_burst() from public,anon,authenticated;
create trigger delivery_burst after insert on public.job_queue for each row execute function public.watch_delivery_burst();

create or replace function public.queue_summary(p_account uuid)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'ready', count(*) filter(where status='pending' and run_after<=now()),
    'delayed', count(*) filter(where status='pending' and run_after>now()),
    'processing', count(*) filter(where status='processing'),
    'failed', count(*) filter(where status='failed' and updated_at>=now()-interval '24 hours'),
    'lastCheck', (select checked_at from queue_heartbeat where id=1),
    'nextDue', min(run_after) filter(where status='pending' and run_after>now()),
    'attemptsHour', (select count(*) from delivery_attempts where account_id=p_account and started_at>now()-interval '1 hour'),
    'attemptsDay', (select count(*) from delivery_attempts where account_id=p_account and started_at>now()-interval '24 hours'),
    'unresolved', (select count(*) from delivery_attempts where account_id=p_account and outcome='in_flight')
  ) from job_queue where payload->>'instagramAccountId'=p_account::text and status<>'done';
$$;
