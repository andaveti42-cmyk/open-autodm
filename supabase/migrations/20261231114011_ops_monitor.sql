create function public.finish_delivery_step(p_ticket uuid,p_accepted boolean,p_reason text,
 p_job uuid,p_lease timestamptz,p_remaining jsonb) returns boolean
language plpgsql security invoker set search_path=pg_catalog as $$
begin
  if p_accepted is not true or jsonb_typeof(p_remaining) is distinct from 'array' then return false; end if;
  perform 1 from public.job_queue where id=p_job and locked_at=p_lease
    and status='processing' and job_type='auto_dm' and payload->>'triggerType'<>'comment' for update;
  if not found or not exists(select from public.delivery_attempts where id=p_ticket and job_id=p_job) then return false; end if;
  if public.finish_delivery(p_ticket,true,null) is not true then return false; end if;
  update public.job_queue set payload=jsonb_set(payload,'{remainingResponses}',p_remaining) where id=p_job;
  return true;
end $$;

create table public.ops_events (
 kind text not null, slot timestamptz not null, state text not null default 'reserved',
 advice text, primary key(kind,slot)
);
alter table public.ops_events enable row level security;
revoke all on public.ops_events from public,anon,authenticated;
grant select,insert,update,delete on public.ops_events to service_role;

create function public.ops_snapshot() returns jsonb language sql stable security invoker set search_path=pg_catalog as $$
 select jsonb_build_object(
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
revoke execute on function public.ops_snapshot(),public.finish_delivery_step(uuid,boolean,text,uuid,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.ops_snapshot(),public.finish_delivery_step(uuid,boolean,text,uuid,timestamptz,jsonb) to service_role;
do $$ begin
 if exists(select from pg_extension where extname='pg_cron') then
   perform cron.schedule('autodm-ops-clean','*/5 * * * *',
     $job$delete from public.ops_events where slot<=now()-interval '48 hours'$job$);
 end if;
end $$;
