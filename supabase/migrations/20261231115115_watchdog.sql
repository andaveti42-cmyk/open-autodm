-- Independent of Next.js, Vercel and the worker endpoint.
create function public.watch_autodm() returns void language plpgsql
security invoker set search_path=pg_catalog as $$
declare
  tick timestamptz:=date_trunc('minute',now());
  down boolean:=not exists(select from public.queue_heartbeat where id=1 and checked_at>=now()-interval '180 seconds');
begin
  insert into public.ops_events(kind,slot,state)
  values('watchdog',tick,case when down then 'offline' else 'online' end)
  on conflict(kind,slot) do nothing;
  if down then
    insert into public.ops_events(kind,slot,state) values('worker',tick,'heartbeat')
    on conflict(kind,slot) do nothing;
    raise warning 'AutoDM heartbeat missing for over 180 seconds';
  end if;
end $$;
revoke execute on function public.watch_autodm() from public,anon,authenticated,service_role;
select public.watch_autodm();
do $$ begin
  if exists(select from pg_extension where extname='pg_cron') then
    perform cron.schedule('autodm-watchdog','* * * * *','select public.watch_autodm()');
  end if;
end $$;

create or replace function public.ops_snapshot() returns jsonb language sql stable security invoker set search_path=pg_catalog as $$
 select jsonb_build_object(
 'watchdog',(select jsonb_build_object('at',slot,'state',state) from public.ops_events where kind='watchdog' order by slot desc limit 1),
 'lastOffline',(select max(slot) from public.ops_events where kind='watchdog' and state='offline' and slot>now()-interval '48 hours'),
 'lastFault',(select state from public.ops_events where kind='worker' and slot>now()-interval '48 hours' order by slot desc limit 1),
 'health',(select to_jsonb(h) from public.autodm_health h order by sampled_at desc limit 1),
 'heartbeat',coalesce((select greatest(0,extract(epoch from now()-checked_at)::int) from public.queue_heartbeat where id=1),999999),
 'expired',(select count(*) from public.instagram_accounts where is_active and token_expires_at<=now()),
 'unconfigured',(select count(*) from public.instagram_accounts i where i.is_active and not exists
   (select from public.automations a where a.instagram_account_id=i.id and a.is_active)),
 'lastIncident',(select max(slot) from public.ops_events where kind='worker' and slot>now()-interval '48 hours'),
 'advice',(select advice from public.ops_events where kind='ai' and slot>now()-interval '48 hours' and advice is not null order by slot desc limit 1),
 'totals',(select to_jsonb(t) from (select max(bucket) latest, count(*) buckets,
   coalesce(sum(no_active_rule),0) skipped,coalesce(sum(debug_errors),0) errors,
   coalesce(sum(jobs_failed),0) failed,coalesce(sum(http_5xx),0) http,
   coalesce(sum(accepted),0) accepted,coalesce(sum(review),0) review
   from public.autodm_diagnostics where bucket>now()-interval '48 hours') t)
 )
$$;

create or replace function public.queue_activity(p_owner uuid,p_account uuid) returns jsonb
language sql stable set search_path=public as $$
  select jsonb_build_object(
    'accepted',(select count(*) from delivery_attempts where account_id=i.id and outcome='accepted'
      and started_at>now()-interval '24 hours'),
    'items',coalesce((select jsonb_agg(row_to_json(x) order by x.at desc) from (
      select j.id,j.job_type kind,j.status,j.updated_at "at",j.run_after due,j.attempts,j.max_attempts budget,
        a.name, d.outcome,queue_deadline(j.payload) deadline,
        case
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
