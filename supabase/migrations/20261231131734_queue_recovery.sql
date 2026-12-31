alter table public.instagram_accounts add column recovery_since timestamptz default now();
alter table public.comment_audits add column recovered integer not null default 0;
alter table public.delivery_attempts add column reply_attempts integer not null default 0,
  add column reply_due timestamptz;

create function public.recover_comment_gap(p_account uuid,p_rule uuid,p_post text,p_author text,p_comment text,p_time timestamptz)
returns boolean language plpgsql set search_path=public as $$
declare i instagram_accounts; winner uuid; ticket uuid;
begin
  if p_time is null or p_time>now()-interval '2 minutes' or p_time<now()-interval '30 minutes'
    or coalesce(p_author,'') !~ '^[0-9]{1,40}$' or coalesce(p_comment,'') !~ '^[0-9]{1,40}$'
    or coalesce(p_post,'') !~ '^[0-9]{1,40}$' then return false; end if;
  select * into i from instagram_accounts where id=p_account and is_active and delivery_hold is null
    and recovery_since<=p_time and delivery_since<=p_time and instagram_user_id<>p_author
    and coalesce(paused_until,'-infinity')<=p_time and coalesce(token_expires_at,'infinity')>now() for update;
  if not found then return false; end if;
  select id into winner from automations where instagram_account_id=i.id and type='comment_dm' and is_active
    and keywords=array['*ANY_LINK*'] and (post_id is null or post_id=p_post)
    order by post_id nulls last,id limit 1 for share;
  if winner is distinct from p_rule or winner is null or not exists(select from automations
    where id=winner and greatest(created_at,updated_at)<=p_time) then return false; end if;
  if exists(select from inbox_threads where account_id=i.id and audience=p_author and
    (stopped or human or pause_until>p_time or cutoff>=p_time))
    or exists(select from comment_receipts where account_id=i.id and post_id=p_post and audience=p_author)
    or exists(select from delivery_attempts where account_id=i.id and action_key='comment_event:'||p_comment)
    then return false; end if;
  update comment_audits set recovered=recovered+1 where account_id=i.id and rule_id=winner
    and checked_at>now()-interval '1 minute' and recovered<2;
  if not found then return false; end if;
  insert into job_queue(job_type,dedupe_key,payload) values('auto_dm','comment_'||i.id||'_'||p_post||'_'||p_author,
    jsonb_build_object('automationId',winner,'instagramAccountId',i.id,'igAccountIgsid',i.instagram_user_id,
    'triggerType','comment','triggerUserId',p_author,'triggerUsername',null,'triggerEventId',p_comment,
    'triggerTimestamp',floor(extract(epoch from p_time)*1000),'postId',p_post,'commentText','','messageText',null,
    'recoveredComment',true)) returning id into ticket;
  return ticket is not null;
exception when unique_violation then return false;
end $$;
revoke execute on function public.recover_comment_gap(uuid,uuid,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.recover_comment_gap(uuid,uuid,text,text,text,timestamptz) to service_role;

create or replace function public.take_comment_reply(p_accounts text[]) returns jsonb language plpgsql set search_path=public as $$
declare r record; choice text;
begin
  update delivery_attempts set reply_state='review' where account_id::text=any(p_accounts)
    and ((reply_state='sending' and public_reply_claimed_at<now()-interval '2 minutes')
      or (reply_state='pending' and public_reply_claimed_at is not null and reply_due is null));
  update delivery_attempts set reply_state='cancelled' where account_id::text=any(p_accounts)
    and reply_state='pending' and finished_at<now()-interval '15 minutes';
  select d.id,d.reply_attempts,i.id account,i.access_token_encrypted token,j.payload->>'triggerEventId' comment_id,
    a.comment_reply_options options,i.last_public_reply previous into r
  from delivery_attempts d join job_queue j on j.id=d.job_id
    join instagram_accounts i on i.id=d.account_id and i.id::text=j.payload->>'instagramAccountId'
    join automations a on a.id::text=j.payload->>'automationId' and a.instagram_account_id=i.id
  where d.reply_state='pending' and (d.public_reply_claimed_at is null or d.reply_due<=now()) and d.reply_attempts<3 and d.outcome='accepted'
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
  update delivery_attempts set reply_state='sending',reply_due=null,reply_attempts=reply_attempts+1,public_reply_claimed_at=clock_timestamp() where id=r.id;
  update instagram_accounts set last_public_reply=choice where id=r.account;
  return jsonb_build_object('attempt',r.reply_attempts,'id',r.id,'account',r.account,'comment',r.comment_id,'token',r.token,'message',choice);
end $$;
revoke execute on function public.take_comment_reply(text[]) from public,anon,authenticated;
grant execute on function public.take_comment_reply(text[]) to service_role;


create or replace function public.take_comment_audit(p_accounts text[]) returns jsonb language plpgsql set search_path=public as $$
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
    on conflict(rule_id) do update set checked_at=now(),recovered=0,post_id=null,checked=null,missing=null,account_id=excluded.account_id;
  return target;
end $$;
revoke execute on function public.take_comment_audit(text[]) from public,anon,authenticated;
grant execute on function public.take_comment_audit(text[]) to service_role;

create or replace function public.queue_activity(p_owner uuid,p_account uuid) returns jsonb
language sql stable set search_path=public as $$
  select jsonb_build_object(
    'forecast',coalesce((select jsonb_agg(row_to_json(q) order by q.reminder,q.created,q.id) from (
      select j.id,j.created_at created,j.job_type='link_reminder' reminder,
        dense_rank() over(order by j.payload->>'triggerUserId') thread,
        ceil(extract(epoch from j.run_after)*1000) due,
        case when j.job_type='link_reminder' then -2
          when j.job_type='follow_up' or j.payload ? 'remainingResponses' then 6
          when j.job_type='operator' then 5
          when j.payload->>'triggerType' in ('dm','story_reply') then 2 else 0 end boost
      from job_queue j where j.payload->>'instagramAccountId'=i.id::text and j.status='pending'
        and j.created_at>=i.delivery_since limit 201
    ) q),'[]'::jsonb),
    'sends',coalesce((select jsonb_agg(ceil(extract(epoch from d.started_at)*1000))
      from delivery_attempts d where d.account_id=i.id and started_at>now()-interval '24 hours'),'[]'::jsonb),
    'audit',(select jsonb_build_object('at',checked_at,'recovered',recovered,'checked',checked,'missing',missing,'post',post_id)
      from comment_audits where account_id=i.id and checked_at>now()-interval '48 hours'
      order by checked_at desc limit 1),
    'accepted',(select count(*) from delivery_attempts where account_id=i.id and outcome='accepted'
      and started_at>now()-interval '24 hours'),
    'items',coalesce((select jsonb_agg(row_to_json(x) order by x.at desc) from (
      select j.id,j.job_type kind,j.status,j.updated_at "at",j.run_after due,j.attempts,j.max_attempts budget,
        a.name, d.outcome, j.created_at queued,
        (select jsonb_agg(jsonb_build_object('started',h.started_at,'finished',h.finished_at,
          'outcome',h.outcome,'retry',h.reply_due,'reply',case when h.public_reply_claimed_at is not null and h.reply_state='pending' and h.reply_due is null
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
