-- Production scheduler issues a fresh short-lived, single-use credential per tick.
create table public.queue_ticks (
  token uuid primary key default gen_random_uuid(),
  expires_at timestamptz not null default now()+interval '55 seconds'
);
alter table public.queue_ticks enable row level security;
revoke all on public.queue_ticks from public,anon,authenticated;
grant select,delete on public.queue_ticks to service_role;

alter table public.delivery_attempts drop constraint delivery_attempts_outcome_check,
  add constraint delivery_attempts_outcome_check check(outcome in ('in_flight','accepted','review','throttled'));

create index queue_activity_account on public.job_queue ((payload->>'instagramAccountId'),updated_at desc);
create index queue_attempt_job on public.delivery_attempts(job_id,started_at desc);

create function public.queue_activity(p_owner uuid,p_account uuid) returns jsonb
language sql stable set search_path=public as $$
  select jsonb_build_object(
    'accepted',(select count(*) from delivery_attempts where account_id=i.id and outcome='accepted'
      and started_at>now()-interval '24 hours'),
    'items',coalesce((select jsonb_agg(row_to_json(x) order by x.at desc) from (
      select j.id,j.job_type kind,j.status,j.updated_at "at",j.run_after due,j.attempts,j.max_attempts budget,
        a.name, d.outcome,queue_deadline(j.payload) deadline,
        case when j.last_error in ('Temporary preflight failure','Provider rate limit','Window expired',
          'Expired before delivery','Account paused','Preflight retries exhausted','Rate limit retries exhausted',
          'Conversation stopped','Reminder cancelled') then j.last_error end reason
      from job_queue j left join automations a on a.id::text=j.payload->>'automationId' and a.instagram_account_id=i.id
      left join lateral (select outcome
        from delivery_attempts where job_id=j.id and account_id=i.id order by started_at desc limit 1) d on true
      where j.payload->>'instagramAccountId'=i.id::text
      order by j.updated_at desc limit 100
    ) x),'[]'::jsonb)
  ) from instagram_accounts i where i.id=p_account and i.user_id=p_owner;
$$;

-- Release only a confirmed 429 rejection. Preserve its attempt for audit and rate accounting.
create function public.defer_rejected_comment(p_ticket uuid,p_job uuid,p_lease timestamptz,p_seconds integer)
returns boolean language plpgsql set search_path=public as $$
declare j job_queue; aid uuid;
begin
  select * into j from job_queue where id=p_job and status='processing' and locked_at=p_lease
    and locked_at>now()-interval '90 seconds' and job_type='auto_dm'
    and payload->>'triggerType'='comment' and not (payload ? 'remainingResponses') for update;
  if not found or p_seconds is null or p_seconds not between 60 and 86400 then return false; end if;
  aid:=(j.payload->>'instagramAccountId')::uuid;
  perform 1 from instagram_accounts where id=aid for update;
  update delivery_attempts set outcome='throttled',finished_at=clock_timestamp(),action_key='throttled:'||id::text
    where id=p_ticket and account_id=aid and job_id=p_job and outcome='in_flight'
      and action_key='comment_event:'||(j.payload->>'triggerEventId');
  if not found then return false; end if;
  update instagram_accounts set delivery_after=greatest(delivery_after,clock_timestamp()+make_interval(secs=>p_seconds))
    where id=aid;
  return true;
end;
$$;
revoke execute on function public.queue_activity(uuid,uuid),public.defer_rejected_comment(uuid,uuid,timestamptz,integer)
  from public,anon,authenticated;
grant execute on function public.queue_activity(uuid,uuid),public.defer_rejected_comment(uuid,uuid,timestamptz,integer)
  to service_role;
