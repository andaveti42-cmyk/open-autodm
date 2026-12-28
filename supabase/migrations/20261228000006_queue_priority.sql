-- Bounded priority within each account. Never advance run_after or reorder a conversation.
create or replace function public.claim_guarded_jobs(p_accounts text[],p_limit integer default 1)
returns setof public.job_queue language plpgsql set search_path = public as $$
begin
  perform pg_advisory_xact_lock(73019, 1);
  update job_queue set status='pending', locked_at=null
    where status='processing' and payload->>'instagramAccountId'=any(p_accounts) and locked_at < now()-interval '10 minutes';
  -- Expired work must never become a catch-up campaign.
  update job_queue set status='failed', last_error='Expired before delivery'
    where status='pending' and payload->>'instagramAccountId'=any(p_accounts) and created_at < now()-interval '24 hours';
  return query
  with pending as (
    select q.id,a.id as account_id,q.created_at,q.run_after,
      row_number() over (partition by a.id,q.payload->>'triggerUserId' order by q.created_at,q.id) as position,
      q.run_after - case
        when q.job_type='follow_up' or q.payload ? 'remainingResponses' then interval '5 minutes'
        when q.payload->>'triggerType' in ('dm','story_reply') then interval '2 minutes'
        else interval '0 minutes' end as priority_time
    from job_queue q join instagram_accounts a on a.id::text=q.payload->>'instagramAccountId'
    where q.status='pending' and a.is_active and a.id::text=any(p_accounts)
      and a.delivery_since is not null and a.delivery_hold is null
      and q.created_at >= a.delivery_since
      and coalesce(a.delivery_after, '-infinity') <= now()
      and coalesce(a.paused_until, '-infinity') <= now()
      and not exists (select 1 from delivery_attempts d where d.account_id=a.id and d.outcome='in_flight')
      and not exists (select 1 from job_queue b where b.status='processing'
        and b.payload->>'instagramAccountId'=a.id::text)
  ), heads as (
    select distinct on (account_id) id,run_after,created_at from pending
    where position=1 and run_after<=now()
    order by account_id,priority_time,created_at,id
  )
  update job_queue j set status='processing', locked_at=clock_timestamp()
    where j.id in (select id from heads order by run_after,created_at,id limit greatest(1,least(p_limit,25)))
      and j.status='pending' returning j.*;
end;
$$;

