-- Inbox content is accessible only via owner-scoped server queries.
create table public.inbox_threads (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.instagram_accounts(id) on delete cascade,
  audience text not null, last_at timestamptz not null, last_inbound timestamptz,
  stopped boolean not null default false, human boolean not null default false,
  operator_since timestamptz, pause_until timestamptz, cutoff timestamptz, tags text[] not null default '{}',
  unique(account_id,audience)
);
create index inbox_recent on public.inbox_threads(account_id,last_at desc);
create table public.inbox_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.inbox_threads(id) on delete cascade,
  mid text not null, direction text not null check(direction in ('incoming','outgoing','operator')),
  body text not null, occurred_at timestamptz not null, unique(thread_id,mid)
);
create index inbox_retention on public.inbox_messages(occurred_at);
create index inbox_history on public.inbox_messages(thread_id,occurred_at desc);
alter table public.inbox_threads enable row level security;
alter table public.inbox_messages enable row level security;
revoke all on public.inbox_threads, public.inbox_messages from public,anon,authenticated;
grant select,insert,update,delete on public.inbox_threads,public.inbox_messages to service_role;
alter table public.job_queue drop constraint job_queue_job_type_check;
alter table public.job_queue add constraint job_queue_job_type_check check(job_type in ('auto_dm','follow_up','operator'));

create function public.inbox_record(p_account uuid,p_audience text,p_mid text,p_at bigint,p_body text,
  p_direction text,p_command text) returns boolean language plpgsql set search_path=public as $$
declare th inbox_threads; ts timestamptz:=to_timestamp(p_at/1000.0); incoming boolean:=p_direction='incoming';
begin
  if nullif(p_mid,'') is null or nullif(p_audience,'') is null or ts is null then return false; end if;
  ts:=least(ts,clock_timestamp());
  if ts<now()-interval '30 days' and p_command<>'stop' then return false; end if;
  insert into inbox_threads(account_id,audience,last_at)
    values(p_account,p_audience,ts)
    on conflict(account_id,audience) do update set last_at=greatest(inbox_threads.last_at,excluded.last_at)
    returning * into th;
  insert into inbox_messages(thread_id,mid,direction,body,occurred_at)
    values(th.id,p_mid,p_direction,left(p_body,4000),ts)
    on conflict(thread_id,mid) do nothing;
  if found and incoming then
    update inbox_threads set last_inbound=greatest(last_inbound,ts),
      stopped=stopped or p_command='stop', human=human or p_command='human',
      operator_since=case when p_command='human' and not human then now() else operator_since end,
      cutoff=case when p_command in ('stop','human') then clock_timestamp() else cutoff end
      where id=th.id returning * into th;
  end if;
  return incoming and not th.stopped and not th.human
    and coalesce(th.pause_until,'-infinity')<=clock_timestamp()
    and ts>coalesce(th.cutoff,'-infinity') and p_command='message';
end;
$$;

create function public.inbox_action(p_owner uuid,p_account uuid,p_thread uuid,p_action text,
  p_tags text[],p_text text,p_request uuid) returns boolean language plpgsql set search_path=public as $$
declare a instagram_accounts; th inbox_threads; t timestamptz:=clock_timestamp();
begin
  select * into a from instagram_accounts where id=p_account and user_id=p_owner for update;
  if not found then return false; end if;
  select * into th from inbox_threads where id=p_thread and account_id=a.id for update;
  if not found then return false; end if;
  if p_action='tags' then
    if p_tags is null or cardinality(p_tags)>12 then return false; end if;
    update inbox_threads set tags=p_tags where id=th.id;
    return true;
  end if;
  if th.stopped then return false; end if;
  if p_action='reply' then
    if not a.is_active or a.delivery_since is null or a.delivery_hold is not null or a.paused_until>t
      or a.token_expires_at<=t or th.last_inbound is null or th.last_inbound<a.delivery_since
      or th.last_inbound<=greatest(t,a.delivery_after)-interval '24 hours'
      or p_request is null or coalesce(length(trim(p_text)),0) not between 1 and 1000
      or exists(select 1 from delivery_attempts where account_id=a.id and outcome='in_flight')
    then return false; end if;
    insert into job_queue(job_type,dedupe_key,payload) values('operator','operator:'||th.id||':'||p_request,
      jsonb_build_object('instagramAccountId',a.id,'igAccountIgsid',a.instagram_user_id,
        'triggerType','operator','triggerUserId',th.audience,'triggerEventId',p_request,
        'triggerTimestamp',floor(extract(epoch from th.last_inbound)*1000)::bigint,
        'messageText',trim(p_text),'threadId',th.id,'operatorId',p_owner))
      on conflict(dedupe_key) do nothing;
    if not found then return false; end if;
  elsif p_action not in ('take','pause','resume') then return false;
  end if;
  update inbox_threads set operator_since=case when p_action in ('take','reply') then
    case when human then operator_since else now() end else null end, human=p_action in ('take','reply'),
    pause_until=case when p_action='pause' then t+interval '30 minutes' end,
    cutoff=case when p_action='pause' then t+interval '30 minutes' else t end
    where id=th.id;
  return true;
end;
$$;
revoke execute on function public.inbox_record(uuid,text,text,bigint,text,text,text),
  public.inbox_action(uuid,uuid,uuid,text,text[],text,uuid) from public,anon,authenticated;
grant execute on function public.inbox_record(uuid,text,text,bigint,text,text,text),
  public.inbox_action(uuid,uuid,uuid,text,text[],text,uuid) to service_role;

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
      row_number() over (partition by a.id,q.payload->>'triggerUserId' order by q.created_at,q.id) as position,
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

