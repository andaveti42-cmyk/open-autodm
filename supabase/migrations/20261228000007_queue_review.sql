-- Terminal failures are visible without returning message text or audience identifiers.
alter table public.job_queue add column recovered_at timestamptz, add column recovered_by uuid;
create index queue_review_account on public.job_queue ((payload->>'instagramAccountId'), updated_at desc)
  where status='failed';
create index delivery_job_lookup on public.delivery_attempts(job_id);

create function public.queue_deadline(payload jsonb) returns timestamptz
language sql immutable as $$
  select case when payload->>'triggerTimestamp' ~ '^[0-9]{10,13}$'
    then least(to_timestamp((payload->>'triggerTimestamp')::double precision / 1000 + 86400),
      case when payload->>'sessionExpiresAtMs' ~ '^[0-9]{10,13}$'
        then to_timestamp((payload->>'sessionExpiresAtMs')::double precision / 1000)
        else 'infinity'::timestamptz end)
    else '-infinity'::timestamptz end
$$;

create function public.expire_queue_windows() returns integer
language plpgsql set search_path=public as $$
declare n integer;
begin
  update job_queue set status='failed',last_error='Window expired',locked_at=null
    where status='pending' and greatest(now(),run_after)>=queue_deadline(payload);
  get diagnostics n=row_count;
  return n;
end;
$$;

-- A manual recovery is a single extra execution of an untouched opening only.
create function public.recoverable_job(j public.job_queue, a public.instagram_accounts) returns boolean
language sql stable set search_path=public as $$
  select j.status='failed' and j.last_error='Preflight retries exhausted'
    and j.attempts>=j.max_attempts and j.recovered_at is null and j.locked_at is null
    and j.job_type='auto_dm' and not (j.payload ? 'remainingResponses')
    and j.payload->>'instagramAccountId'=a.id::text and a.is_active and a.delivery_hold is null
    and a.delivery_since is not null and j.created_at>=a.delivery_since
    and coalesce(a.paused_until,'-infinity')<=now()
    and coalesce(a.token_expires_at,'infinity')>now()
    and queue_deadline(j.payload)-interval '24 hours' between a.delivery_since and now()
    and greatest(now(),a.delivery_after)<queue_deadline(j.payload)
    and exists(select 1 from automations r where r.id::text=j.payload->>'automationId'
      and r.instagram_account_id=a.id and r.is_active and r.updated_at<=j.created_at)
    and not exists(select 1 from delivery_attempts d where d.job_id=j.id
      or (d.account_id=a.id and d.outcome='in_flight'))
    and not exists(select 1 from dm_sent_log l where l.instagram_account_id=a.id
      and l.trigger_event_id=j.payload->>'triggerEventId')
    and not exists(select 1 from job_queue newer where newer.payload->>'instagramAccountId'=a.id::text
      and newer.payload->>'triggerUserId'=j.payload->>'triggerUserId' and newer.created_at>j.created_at)
$$;

create function public.recover_queue_job(p_owner uuid,p_account uuid,p_job uuid) returns boolean
language plpgsql set search_path=public as $$
declare j job_queue; a instagram_accounts;
begin
  select * into j from job_queue where id=p_job and payload->>'instagramAccountId'=p_account::text for update;
  if not found then return false; end if;
  select * into a from instagram_accounts where id=p_account and user_id=p_owner for update;
  if not found or recoverable_job(j,a) is not true then return false; end if;
  update job_queue set status='pending',run_after=clock_timestamp(),last_error=null,
    recovered_at=clock_timestamp(),recovered_by=p_owner where id=j.id;
  return true;
end;
$$;

create function public.queue_review(p_owner uuid,p_account uuid) returns jsonb
language sql stable set search_path=public as $$
  select jsonb_build_object(
    'expired', (select count(*) from job_queue q where q.payload->>'instagramAccountId'=a.id::text
      and q.status='failed' and q.last_error in ('Window expired','Expired before delivery')
      and q.updated_at>=now()-interval '24 hours'),
    'items', coalesce((select jsonb_agg(x order by x.urgent desc,x.at desc) from (
      select j.id,coalesce(d.started_at,j.updated_at) as at,j.attempts,
        coalesce(d.outcome='in_flight',false) as urgent,
        case when d.outcome='in_flight' then 'Awaiting confirmation'
          when j.last_error ~ '^(Policy restriction|Provider rate limit|Credential rejected|Permission denied|Invalid message parameters|Unknown delivery outcome) · HTTP [0-9]{3} / code ([0-9]+|unknown)$' then j.last_error
          when d.outcome='review' then 'Delivery needs review'
          when d.outcome='accepted' then 'Accepted by Meta · check progress'
          when j.last_error in ('Window expired','Preflight retries exhausted','Delivery progress unconfirmed',
            'Unexpected worker failure','Reservation unconfirmed') then j.last_error
          else 'Check job status' end as reason,
        coalesce(recoverable_job(j,a),false) as eligible,
        j.recovered_at is not null as recovered
      from job_queue j left join lateral (
        select outcome,started_at from delivery_attempts where job_id=j.id and account_id=a.id
        order by started_at desc limit 1
      ) d on true
      where j.payload->>'instagramAccountId'=a.id::text
        and ((j.status='failed' and j.updated_at>now()-interval '24 hours')
          or d.outcome='in_flight' or (d.outcome='review' and d.started_at>now()-interval '24 hours'))
      order by urgent desc,at desc limit 20
    ) x),'[]'::jsonb))
  from instagram_accounts a where a.id=p_account and a.user_id=p_owner
$$;

revoke execute on function public.recover_queue_job(uuid,uuid,uuid),public.queue_review(uuid,uuid),
  public.queue_deadline(jsonb),public.expire_queue_windows(),public.recoverable_job(public.job_queue,public.instagram_accounts)
  from public,anon,authenticated;
grant execute on function public.recover_queue_job(uuid,uuid,uuid),public.queue_review(uuid,uuid),
  public.queue_deadline(jsonb),public.expire_queue_windows(),public.recoverable_job(public.job_queue,public.instagram_accounts)
  to service_role;
