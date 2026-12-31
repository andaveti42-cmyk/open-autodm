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
        when q.job_type='link_reminder' then interval '-2 minutes'
        when q.job_type='follow_up' or q.payload ? 'remainingResponses' then interval '6 minutes'
        when q.job_type='operator' then interval '5 minutes'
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

alter table public.delivery_attempts add column reply_state text
  check(reply_state in ('pending','sending','accepted','review','failed','cancelled'));
create index reply_pending on public.delivery_attempts(finished_at) where reply_state='pending';

-- Only new confirmed DMs can create work. Never backfill old comments.
create function public.plan_comment_reply() returns trigger language plpgsql set search_path=public as $$
begin
  if exists(select from job_queue j join automations a on a.id::text=j.payload->>'automationId'
    where j.id=new.job_id and j.job_type='auto_dm' and j.payload->>'triggerType'='comment'
      and j.payload->>'instagramAccountId'=new.account_id::text and a.instagram_account_id=new.account_id
      and new.action_key='comment_event:'||(j.payload->>'triggerEventId')
      and a.is_active and a.type='comment_dm' and a.keywords=array['*ANY_LINK*']
      and cardinality(a.comment_reply_options) between 1 and 30) then
    new.reply_state:='pending';
  end if;
  return new;
end $$;
revoke execute on function public.plan_comment_reply() from public,anon,authenticated;
create trigger plan_comment_reply before update of outcome on public.delivery_attempts
  for each row when(old.outcome='in_flight' and new.outcome='accepted')
  execute function public.plan_comment_reply();

create function public.take_comment_reply(p_accounts text[]) returns jsonb language plpgsql set search_path=public as $$
declare r record; choice text;
begin
  update delivery_attempts set reply_state='review' where account_id::text=any(p_accounts)
    and ((reply_state='sending' and public_reply_claimed_at<now()-interval '2 minutes')
      or (reply_state='pending' and public_reply_claimed_at is not null));
  update delivery_attempts set reply_state='cancelled' where account_id::text=any(p_accounts)
    and reply_state='pending' and finished_at<now()-interval '15 minutes';
  select d.id,i.id account,i.access_token_encrypted token,j.payload->>'triggerEventId' comment_id,
    a.comment_reply_options options,i.last_public_reply previous into r
  from delivery_attempts d join job_queue j on j.id=d.job_id
    join instagram_accounts i on i.id=d.account_id and i.id::text=j.payload->>'instagramAccountId'
    join automations a on a.id::text=j.payload->>'automationId' and a.instagram_account_id=i.id
  where d.reply_state='pending' and d.public_reply_claimed_at is null and d.outcome='accepted'
    and d.action_key='comment_event:'||(j.payload->>'triggerEventId')
    and i.id::text=any(p_accounts) and i.is_active and i.delivery_hold is null and i.delivery_since<=j.created_at
    and coalesce(i.paused_until,'-infinity')<=now() and coalesce(i.token_expires_at,'infinity')>now()
    and queue_deadline(j.payload)>now() and a.is_active and a.type='comment_dm' and a.keywords=array['*ANY_LINK*']
    and cardinality(a.comment_reply_options) between 1 and 30
    and not exists(select from inbox_threads th where th.account_id=i.id and th.audience=j.payload->>'triggerUserId'
      and (th.stopped or th.human or th.pause_until>now()))
  order by d.finished_at limit 1 for update of i,d skip locked;
  if not found then return null; end if;
  select v into choice from unnest(r.options) v where length(v) between 1 and 120
    and (cardinality(r.options)=1 or v is distinct from r.previous) order by random() limit 1;
  if choice is null then
    update delivery_attempts set reply_state='cancelled' where id=r.id;
    return null;
  end if;
  update delivery_attempts set reply_state='sending',public_reply_claimed_at=clock_timestamp() where id=r.id;
  update instagram_accounts set last_public_reply=choice where id=r.account;
  return jsonb_build_object('id',r.id,'account',r.account,'comment',r.comment_id,'token',r.token,'message',choice);
end $$;
revoke execute on function public.take_comment_reply(text[]) from public,anon,authenticated;
grant execute on function public.take_comment_reply(text[]) to service_role;


create table public.comment_audits(
  account_id uuid references public.instagram_accounts(id) on delete cascade,
  rule_id uuid primary key references public.automations(id) on delete cascade,
  checked_at timestamptz not null default now(), post_id text, checked integer, missing integer
);
create index comment_audits_account on public.comment_audits(account_id,checked_at desc);
alter table public.comment_audits enable row level security;
revoke all on public.comment_audits from public,anon,authenticated;
grant select,update,insert,delete on public.comment_audits to service_role;

create function public.take_comment_audit(p_accounts text[]) returns jsonb language plpgsql set search_path=public as $$
declare target jsonb;
begin
  perform pg_advisory_xact_lock(73019, 3);
  delete from comment_audits where checked_at<now()-interval '48 hours';
  if exists(select from comment_audits where checked_at>now()-interval '4 minutes') then return null; end if;
  select jsonb_build_object('account',i.id,'owner',i.instagram_user_id,'rule',a.id,'post',a.post_id,
    'since',greatest(a.created_at,i.delivery_since,now()-interval '24 hours'),'token',i.access_token_encrypted)
    into target from automations a join instagram_accounts i on i.id=a.instagram_account_id
    left join comment_audits c on c.rule_id=a.id
    where i.id::text=any(p_accounts) and i.is_active and i.delivery_since is not null and i.delivery_hold is null
      and coalesce(i.paused_until,'-infinity')<=now() and coalesce(i.token_expires_at,'infinity')>now()
      and a.is_active and a.type='comment_dm' and a.keywords=array['*ANY_LINK*']
    order by c.checked_at nulls first,a.id limit 1;
  if target is null then return null; end if;
  insert into comment_audits(account_id,rule_id) values((target->>'account')::uuid,(target->>'rule')::uuid)
    on conflict(rule_id) do update set checked_at=now(),post_id=null,checked=null,missing=null,account_id=excluded.account_id;
  return target;
end $$;
revoke execute on function public.take_comment_audit(text[]) from public,anon,authenticated;
grant execute on function public.take_comment_audit(text[]) to service_role;

create or replace function public.queue_activity(p_owner uuid,p_account uuid) returns jsonb
language sql stable set search_path=public as $$
  select jsonb_build_object(
    'audit',(select jsonb_build_object('at',checked_at,'checked',checked,'missing',missing,'post',post_id)
      from comment_audits where account_id=i.id and checked_at>now()-interval '48 hours'
      order by checked_at desc limit 1),
    'accepted',(select count(*) from delivery_attempts where account_id=i.id and outcome='accepted'
      and started_at>now()-interval '24 hours'),
    'items',coalesce((select jsonb_agg(row_to_json(x) order by x.at desc) from (
      select j.id,j.job_type kind,j.status,j.updated_at "at",j.run_after due,j.attempts,j.max_attempts budget,
        a.name, d.outcome, j.created_at queued,
        (select jsonb_agg(jsonb_build_object('started',h.started_at,'finished',h.finished_at,
          'outcome',h.outcome,'reply',case when h.public_reply_claimed_at is not null and h.reply_state='pending'
            then 'review' else h.reply_state end) order by h.started_at,h.id)
          from delivery_attempts h where h.job_id=j.id and h.account_id=i.id) history,queue_deadline(j.payload) deadline,
        case
          when j.last_error in ('Follow recheck','Follow check limit reached','Follow not confirmed') then j.last_error
          when j.last_error like 'Unknown delivery outcome%' then 'Delivery uncertain' ||
            coalesce(' · ' || substring(j.last_error from 'HTTP [1-5][0-9]{2}'),'')
          when j.last_error like 'Permission denied%' then 'Instagram permission denied'
          when j.last_error like 'Credential rejected%' then 'Instagram credentials rejected'
          when j.last_error like 'Invalid message parameters%' then 'Invalid message parameters'
          when j.last_error like 'Policy restriction%' then 'Instagram policy restriction'
          when j.last_error like 'Provider rate limit%' then 'Provider rate limit'
          when j.last_error in ('Invalid or expired event','Delivery progress unconfirmed','Unexpected worker failure',
            'Invalid event timestamp','Invalid comment flow','Interaction required','Reservation unconfirmed',
            'Action already attempted','Stale conversation','Rule unavailable','Invalid delivery reservation',
            'Delivery acknowledgement unavailable. Manual review required.') then j.last_error
          when j.last_error in ('Temporary preflight failure','Provider rate limit','Window expired',
          'Expired before delivery','Account paused','Preflight retries exhausted','Rate limit retries exhausted',
          'Conversation stopped','Reminder cancelled') then j.last_error
          when j.status='done' and d.outcome is null and m.status='skipped' and m.error_message in
            ('Duplicate event','Event outside 24-hour DM window','Automation not found or inactive',
            'User already received this automation','DM received during cooldown','DM disabled','Session already active')
            then m.error_message
          end reason
      from job_queue j left join automations a on a.id::text=j.payload->>'automationId' and a.instagram_account_id=i.id
      left join dm_jobs m on j.job_type='auto_dm' and m.instagram_account_id=i.id and m.automation_id=a.id
        and m.trigger_event_id=j.payload->>'triggerEventId'
      left join lateral (select outcome
        from delivery_attempts where job_id=j.id and account_id=i.id order by started_at desc limit 1) d on true
      where j.payload->>'instagramAccountId'=i.id::text
      order by j.updated_at desc limit 100
    ) x),'[]'::jsonb)
  ) from instagram_accounts i where i.id=p_account and i.user_id=p_owner;
$$;
