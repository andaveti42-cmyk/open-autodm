-- A review keeps its unique action key. Never retry a possibly accepted POST.
create or replace function public.finish_delivery(p_ticket uuid,p_accepted boolean,p_reason text)
returns boolean language plpgsql set search_path=public as $$
declare target uuid;
begin
  if p_accepted is null then return false; end if;
  update delivery_attempts set finished_at=clock_timestamp(),
    outcome=case when p_accepted then 'accepted' else 'review' end
    where id=p_ticket and outcome='in_flight' returning account_id into target;
  if not found then return false; end if;
  if p_accepted or p_reason like 'Unknown delivery outcome%' or p_reason like 'Invalid message parameters%' then
    update instagram_accounts set delivery_after=greatest(delivery_after,clock_timestamp()+
      case when not p_accepted and (select count(*) from delivery_attempts
        where account_id=target and outcome='review' and started_at>now()-interval '10 minutes')>=3
        then interval '10 minutes' else interval '60 seconds' end) where id=target;
  else
    update instagram_accounts set delivery_since=null,
      delivery_hold=coalesce(delivery_hold,left(p_reason,100),'Review required') where id=target;
  end if;
  return true;
end;
$$;

-- The cron invokes this before claiming work. Never recycle an abandoned HTTP attempt.
create or replace function public.expire_queue_windows()
returns integer language plpgsql set search_path=public as $$
declare n integer;
begin
  with stale as (
    update delivery_attempts set outcome='review',finished_at=clock_timestamp()
    where outcome='in_flight' and started_at<now()-interval '10 minutes'
    returning job_id,account_id
  )
  update job_queue j set status='failed',last_error='Delivery acknowledgement unavailable',locked_at=null
    from stale s where j.id=s.job_id and j.payload->>'instagramAccountId'=s.account_id::text
      and j.status in ('processing','pending');
  update job_queue set status='failed',last_error='Window expired',locked_at=null
    where status='pending' and greatest(now(),run_after)>=queue_deadline(payload);
  get diagnostics n=row_count;
  return n;
end;
$$;

-- Keep the rolling send limits. A burst pauses claims once, never disables intake.
create or replace function public.watch_delivery_burst() returns trigger language plpgsql set search_path=public as $$
declare a instagram_accounts;
begin
  select * into a from instagram_accounts where id::text=new.payload->>'instagramAccountId' for update;
  if a.delivery_since is not null and a.delivery_hold is null
    and coalesce(a.delivery_after,'-infinity')<=now() and exists (
      select 1 from job_queue where payload->>'instagramAccountId'=a.id::text
        and created_at>=greatest(a.delivery_since,clock_timestamp()-interval '60 seconds') offset 19
    ) then
    update instagram_accounts set delivery_after=clock_timestamp()+interval '60 seconds' where id=a.id;
  end if;
  return new;
end;
$$;

