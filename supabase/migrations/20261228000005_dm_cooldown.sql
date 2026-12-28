-- NULL preserves once per person. Existing queued work has no opt-in snapshot.
alter table public.automations add column dm_cooldown_minutes integer
  check (dm_cooldown_minutes is null or (type='dm_reply' and dm_cooldown_minutes between 1 and 10080));
create index dm_latest_send on public.dm_sent_log(automation_id,trigger_user_id,sent_at desc);

create or replace function public.reserve_delivery(p_job uuid,p_lease timestamptz,p_igsid text,p_recipient jsonb)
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
  previous timestamptz;
  minutes integer;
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

  -- First outbound action only. The account row is already locked.
  if j.job_type='auto_dm' and not (j.payload ? 'remainingResponses') then
    select dm_cooldown_minutes into minutes from automations
      where id::text=j.payload->>'automationId' and instagram_account_id=a.id and is_active
      for share;
    if not found then return '{"blocked":"Rule unavailable"}'; end if;
    if exists (select 1 from dm_sent_log where automation_id=(j.payload->>'automationId')::uuid
        and trigger_event_id=j.payload->>'triggerEventId')
    then return '{"blocked":"Duplicate event"}'; end if;
    select max(sent_at) into previous from dm_sent_log
      where automation_id=(j.payload->>'automationId')::uuid
      and trigger_user_id=j.payload->>'triggerUserId';
    if previous is not null and (j.payload->>'triggerType' is distinct from 'dm'
        or minutes is null or j.payload->'dmCooldownMinutes' is distinct from to_jsonb(minutes)
        or event_at < previous + make_interval(mins=>minutes))
    then return '{"blocked":"Repeat not eligible"}'; end if;
  end if;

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

-- Acknowledgement and audience history must commit together, even if the worker crashes.
create function public.record_accepted_opening() returns trigger
language plpgsql set search_path=public as $$
declare j job_queue;
begin
  select * into strict j from job_queue where id=new.job_id;
  if j.job_type='auto_dm' and not (j.payload ? 'remainingResponses') then
    insert into dm_sent_log(instagram_account_id,automation_id,trigger_user_id,trigger_event_id,sent_at)
      values(new.account_id,(j.payload->>'automationId')::uuid,j.payload->>'triggerUserId',
        j.payload->>'triggerEventId',new.finished_at)
      on conflict (automation_id,trigger_event_id) do nothing;
  end if;
  return new;
end;
$$;
revoke execute on function public.record_accepted_opening() from public, anon, authenticated;
create trigger record_accepted_opening after update of outcome on public.delivery_attempts
  for each row when (old.outcome='in_flight' and new.outcome='accepted')
  execute function public.record_accepted_opening();
drop index public.uq_dm_sent_log_automation_user;
