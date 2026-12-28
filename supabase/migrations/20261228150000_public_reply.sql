alter table public.delivery_attempts add column public_reply_claimed_at timestamptz;

-- Claim only the optional acknowledgement for an accepted private reply.
create function public.claim_public_reply(p_job uuid,p_lease timestamptz,p_text text)
returns boolean language plpgsql set search_path = public as $$
begin
  update delivery_attempts d set public_reply_claimed_at=clock_timestamp()
  from job_queue j join instagram_accounts i on i.id::text=j.payload->>'instagramAccountId'
    join automations a on a.instagram_account_id=i.id and a.id::text=j.payload->>'automationId'
  where j.id=p_job and j.status='processing' and j.locked_at=p_lease
    and j.locked_at>now()-interval '90 seconds' and j.job_type='auto_dm'
    and j.payload->>'triggerType'='comment' and d.job_id=j.id and d.account_id=i.id
    and d.action_key='comment_event:'||(j.payload->>'triggerEventId')
    and d.outcome='accepted' and d.public_reply_claimed_at is null
    and i.is_active and i.delivery_hold is null and i.delivery_since<=j.created_at
    and (i.paused_until is null or i.paused_until<=now())
    and a.is_active and a.type='comment_dm' and a.keywords=array['*ANY_LINK*']
    and a.comment_reply_options=array[p_text] and length(p_text) between 1 and 120
    and not exists(select 1 from inbox_threads th where th.account_id=i.id
      and th.audience=j.payload->>'triggerUserId' and (th.stopped or th.human or th.pause_until>now()));
  return found;
end;
$$;
revoke execute on function public.claim_public_reply(uuid,timestamptz,text) from public,anon,authenticated;
grant execute on function public.claim_public_reply(uuid,timestamptz,text) to service_role;
