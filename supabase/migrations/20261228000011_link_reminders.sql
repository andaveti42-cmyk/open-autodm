-- Opt in per rule only from the trusted backend. No defaults for content or delay.
create table public.link_reminder_settings (
  automation_id uuid primary key references public.automations(id) on delete cascade,
  enabled boolean not null default false,
  delay_minutes integer not null check(delay_minutes between 1 and 1439),
  body text not null check(length(trim(body)) between 1 and 1000)
);
alter table public.link_reminder_settings enable row level security;
revoke all on public.link_reminder_settings from public,anon,authenticated;
grant select,insert,update,delete on public.link_reminder_settings to service_role;
alter table public.job_queue drop constraint job_queue_job_type_check;
alter table public.job_queue add constraint job_queue_job_type_check
  check(job_type in ('auto_dm','follow_up','operator','link_reminder'));

-- Group tracked deliveries from the same inbound event, including split responses.
alter table public.message_links add column source_event text;
create index message_links_event on public.message_links(account_id,audience,source_event)
  where source_event is not null;

-- A paused account must never replay a reminder when resumed.
alter table public.instagram_accounts add column reminder_cutoff timestamptz;
create function public.reminder_pause_cutoff() returns trigger language plpgsql set search_path=public as $$
begin
  if new.paused_until>clock_timestamp() or not new.is_active or new.delivery_hold is not null then
    new.reminder_cutoff:=clock_timestamp();
  end if;
  return new;
end;
$$;
create trigger reminder_pause_cutoff before update of paused_until,is_active,delivery_hold on public.instagram_accounts
  for each row execute function public.reminder_pause_cutoff();
revoke execute on function public.reminder_pause_cutoff() from public,anon,authenticated;

-- Track even delayed inbound events whose provider timestamp predates last_inbound.
alter table public.inbox_threads add column inbound_revision bigint not null default 0;
create function public.bump_inbound_revision() returns trigger language plpgsql set search_path=public as $$
begin
  new.inbound_revision:=old.inbound_revision+1;
  return new;
end;
$$;
create trigger inbound_revision before update of last_inbound on public.inbox_threads
  for each row execute function public.bump_inbound_revision();

create function public.schedule_link_reminder() returns trigger language plpgsql set search_path=public as $$
declare j job_queue; cfg link_reminder_settings; th inbox_threads; due timestamptz;
begin
  select * into j from job_queue where id=new.job_id and job_type in ('auto_dm','follow_up')
    and payload->>'triggerType' in ('dm','story_reply','dm_reply_followup');
  if not found or not exists(select 1 from message_links where ticket=new.id) then return new; end if;
  update message_links set source_event=j.payload->>'triggerEventId' where ticket=new.id;
  select * into cfg from link_reminder_settings where automation_id=(j.payload->>'automationId')::uuid and enabled;
  if not found then return new; end if;
  due:=new.finished_at+make_interval(mins=>cfg.delay_minutes);
  select * into th from inbox_threads where account_id=new.account_id and audience=j.payload->>'triggerUserId'
    and last_inbound=to_timestamp((j.payload->>'triggerTimestamp')::double precision/1000)
    and not stopped and not human and not ('purchased'=any(tags));
  if not found or due>=queue_deadline(j.payload)
    or exists(select 1 from message_links where ticket=new.id and opens>0) then return new; end if;
  insert into job_queue(job_type,dedupe_key,run_after,payload)
    values('link_reminder','reminder:'||th.id||':'||(j.payload->>'triggerEventId'),due,
      jsonb_build_object('instagramAccountId',new.account_id,'igAccountIgsid',j.payload->>'igAccountIgsid',
        'automationId',cfg.automation_id,'triggerType',j.payload->>'triggerType',
        'triggerUserId',th.audience,'triggerEventId',j.payload->>'triggerEventId',
        'triggerTimestamp',j.payload->'triggerTimestamp','sessionId',j.payload->'sessionId',
        'sessionExpiresAtMs',j.payload->'sessionExpiresAtMs','threadId',th.id,
        'inboundRevision',th.inbound_revision,'sourceTicket',new.id,
        'delayMinutes',cfg.delay_minutes,'messageText',cfg.body))
    on conflict(dedupe_key) do nothing;
  return new;
end;
$$;
create trigger schedule_link_reminder after update of outcome on public.delivery_attempts
  for each row when (old.outcome='in_flight' and new.outcome='accepted')
  execute function public.schedule_link_reminder();
revoke execute on function public.schedule_link_reminder(),public.bump_inbound_revision() from public,anon,authenticated;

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
  th inbox_threads;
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
     or (j.job_type<>'operator' and not exists (select 1 from automations where id::text=j.payload->>'automationId'
       and is_active and instagram_account_id=a.id))
  then return '{"blocked":"Delivery locked"}'; end if;
  event_at := to_timestamp((j.payload->>'triggerTimestamp')::double precision/1000);
  if event_at is null or not isfinite(event_at) or event_at < a.delivery_since
     or event_at > t or event_at <= t-interval '24 hours' or nullif(j.payload->>'triggerUserId','') is null
     or nullif(j.payload->>'triggerEventId','') is null
  then return '{"blocked":"Invalid or expired event"}'; end if;
  select * into th from inbox_threads where account_id=a.id and audience=j.payload->>'triggerUserId' for update;
  if th.stopped then return '{"blocked":"Contact opted out"}'; end if;
  if j.job_type='operator' then
    if th.id is null or not th.human or th.id::text is distinct from j.payload->>'threadId'
      or a.user_id::text is distinct from j.payload->>'operatorId'
      or th.last_inbound is null or th.last_inbound<=t-interval '24 hours'
      or j.created_at<th.operator_since
      or p_recipient is distinct from jsonb_build_object('id',th.audience)
    then return '{"blocked":"Operator reply unavailable"}'; end if;
    k:='operator:'||j.id;
  elsif th.human or th.pause_until>t or event_at<=th.cutoff then
    return '{"blocked":"Automation paused"}';
  elsif j.payload->>'triggerType'='comment' then
    if p_recipient is distinct from jsonb_build_object('comment_id',j.payload->>'triggerEventId')
       or nullif(j.payload->>'postId','') is null
    then return '{"blocked":"Private reply only"}'; end if;
    k := 'comment:'||(j.payload->>'postId')||':'||(j.payload->>'triggerUserId');
  elsif j.payload->>'triggerType' in ('dm','story_reply','dm_reply_followup')
      and p_recipient=jsonb_build_object('id',j.payload->>'triggerUserId') then
    if j.job_type='link_reminder' then
      -- Serialize with clicks on every button in the originating delivery.
      perform 1 from message_links ml where ml.account_id=a.id and ml.audience=th.audience
        and ml.source_event=j.payload->>'triggerEventId' order by token for update;
      if not found then return '{"blocked":"Missing source"}'; end if;
      perform 1 from link_reminder_settings where automation_id::text=j.payload->>'automationId'
        and enabled and body=j.payload->>'messageText' and delay_minutes::text=j.payload->>'delayMinutes' for share;
      if not found then return '{"blocked":"Reminder disabled"}'; end if;
      if j.payload->>'sessionId' is not null then
        select * into s from automation_sessions where id::text=j.payload->>'sessionId'
          and instagram_account_id=a.id and automation_id::text=j.payload->>'automationId'
          and audience_ig_user_id=th.audience for share;
        if not found or s.expires_at is null then return '{"blocked":"Missing session"}'; end if;
      end if;
      t:=clock_timestamp();
      if 'purchased'=any(th.tags) or event_at<=a.reminder_cutoff
        or th.id is null or th.id::text is distinct from j.payload->>'threadId'
        or th.last_inbound is distinct from event_at
        or th.inbound_revision::text is distinct from j.payload->>'inboundRevision'
        or j.run_after>t or queue_deadline(j.payload)<=t or s.expires_at<=t
        or j.locked_at<=t-interval '90 seconds' or a.token_expires_at<=t
        or not exists(select 1 from delivery_attempts d join message_links l on l.ticket=d.id
          where d.id=(j.payload->>'sourceTicket')::uuid and d.account_id=a.id and d.outcome='accepted'
            and l.source_event=j.payload->>'triggerEventId' and l.audience=th.audience and l.automation_id::text=j.payload->>'automationId'
            and d.finished_at+make_interval(mins=>(j.payload->>'delayMinutes')::int)<=t)
        or exists(select 1 from message_links ml where ml.account_id=a.id and ml.audience=th.audience
        and ml.source_event=j.payload->>'triggerEventId' and opens>0)
      then return '{"blocked":"Reminder cancelled"}'; end if;
      k:='reminder:'||th.id||':'||(j.payload->>'triggerEventId');
    elsif j.job_type='follow_up' then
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
  update job_queue q set status='done',last_error='Reminder cancelled'
    from instagram_accounts a where q.status='pending' and q.job_type='link_reminder'
      and a.id::text=any(p_accounts) and a.id::text=q.payload->>'instagramAccountId'
      and (a.paused_until>now() or a.delivery_hold is not null or not a.is_active
        or to_timestamp((q.payload->>'triggerTimestamp')::double precision/1000)<=a.reminder_cutoff);
  -- Retire blocked work even if its run_after is in the future.
  update job_queue q set status='done',last_error='Conversation stopped'
    from inbox_threads h where q.status='pending' and h.account_id::text=any(p_accounts)
      and h.account_id::text=q.payload->>'instagramAccountId' and h.audience=q.payload->>'triggerUserId'
      and (h.stopped or (q.job_type='operator' and (not h.human or q.created_at<h.operator_since))
        or (q.job_type<>'operator' and (h.human or h.pause_until>now()
          or queue_deadline(q.payload)-interval '24 hours'<=h.cutoff)));
  return query
  with pending as (
    select q.id,a.id as account_id,q.created_at,q.run_after,
      row_number() over (partition by a.id,q.payload->>'triggerUserId' order by (q.job_type='link_reminder'),q.created_at,q.id) as position,
      q.run_after - case
        when q.job_type in ('operator','follow_up') or q.payload ? 'remainingResponses' then interval '5 minutes'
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




