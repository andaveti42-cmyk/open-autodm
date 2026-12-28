-- A job may be retried, but a second comment cannot start another job.
lock table public.job_queue in share row exclusive mode;
create table public.comment_receipts (
  account_id uuid not null references public.instagram_accounts(id) on delete cascade,
  post_id text not null, audience text not null, job_id uuid not null,
  primary key(account_id,post_id,audience)
);
alter table public.comment_receipts enable row level security;
revoke all on public.comment_receipts from public,anon,authenticated;
grant select,insert on public.comment_receipts to service_role;

insert into public.comment_receipts
select i.id,j.payload->>'postId',j.payload->>'triggerUserId',j.id
from public.job_queue j join public.instagram_accounts i on i.id::text=j.payload->>'instagramAccountId'
where j.job_type='auto_dm' and j.payload->>'triggerType'='comment'
  and j.payload->>'postId' is not null and j.payload->>'triggerUserId' is not null
  and (j.status in ('processing','pending') or exists(select 1 from public.delivery_attempts d
    where d.job_id=j.id and d.outcome in ('accepted','review','in_flight')))
order by case j.status when 'pending' then 2 when 'processing' then 1 else 0 end,j.created_at,j.id
on conflict do nothing;

update public.job_queue j set status='done',last_error='Repeat comment'
from public.comment_receipts r where j.status='pending' and j.job_type='auto_dm'
  and j.payload->>'triggerType'='comment' and j.payload->>'instagramAccountId'=r.account_id::text
  and j.payload->>'postId'=r.post_id and j.payload->>'triggerUserId'=r.audience and r.job_id<>j.id;

create function public.record_comment_once() returns trigger language plpgsql set search_path=public as $$
begin
  insert into comment_receipts values ((new.payload->>'instagramAccountId')::uuid,
    new.payload->>'postId',new.payload->>'triggerUserId',new.id);
  return new;
end;
$$;
revoke execute on function public.record_comment_once() from public,anon,authenticated;
-- Runs before delivery_burst. A unique violation rolls back the queue insert.
create trigger comment_once after insert on public.job_queue for each row
when (new.job_type='auto_dm' and new.payload->>'triggerType'='comment')
execute function public.record_comment_once();

alter table public.instagram_accounts add column last_public_reply text;
create or replace function public.claim_public_reply(p_job uuid,p_lease timestamptz,p_text text)
returns boolean language plpgsql set search_path = public as $$
begin
  perform 1 from instagram_accounts i join job_queue j on j.payload->>'instagramAccountId'=i.id::text
    where j.id=p_job for update of i;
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
    and p_text=any(a.comment_reply_options)
    and (cardinality(a.comment_reply_options)=1 or i.last_public_reply is distinct from p_text) and length(p_text) between 1 and 120
    and not exists(select 1 from inbox_threads th where th.account_id=i.id
      and th.audience=j.payload->>'triggerUserId' and (th.stopped or th.human or th.pause_until>now()));
  if not found then return false; end if;
  update instagram_accounts i set last_public_reply=p_text from job_queue j
    where j.id=p_job and i.id::text=j.payload->>'instagramAccountId';
  return true;
end;
$$;
