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
  comment_link boolean := false;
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
    select exists(select 1 from automations where id::text=j.payload->>'automationId'
      and instagram_account_id=a.id and is_active and type='comment_dm'
      and keywords=array['*ANY_LINK*']) into comment_link;
    if comment_link then
      k := 'comment_event:'||(j.payload->>'triggerEventId');
    else
      k := 'comment:'||(j.payload->>'postId')||':'||(j.payload->>'triggerUserId');
    end if;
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
    if not comment_link and previous is not null and (j.payload->>'triggerType' is distinct from 'dm'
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
