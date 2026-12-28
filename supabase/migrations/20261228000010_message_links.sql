-- Only configured HTTPS buttons use this path. Register links and reserve delivery atomically.
alter table public.automation_sessions add column source_post_id text;
create table public.message_links (
  token uuid primary key,
  ticket uuid not null references public.delivery_attempts(id) on delete cascade,
  account_id uuid not null references public.instagram_accounts(id) on delete cascade,
  automation_id uuid not null, post_id text, audience text not null,
  destination text not null check(length(destination) between 9 and 2048 and destination like 'https://%'),
  opens bigint not null default 0, first_open timestamptz, last_open timestamptz,
  created_at timestamptz not null default now()
);
create index message_links_account on public.message_links(account_id,created_at desc);
create index message_links_ticket on public.message_links(ticket);
alter table public.message_links enable row level security;
revoke all on public.message_links from public,anon,authenticated;
grant select,insert,update,delete on public.message_links to service_role;

create function public.reserve_link_delivery(p_job uuid,p_lease timestamptz,p_igsid text,p_recipient jsonb,p_links jsonb)
returns jsonb language plpgsql set search_path=public as $$
declare result jsonb; j job_queue;
begin
  if jsonb_typeof(p_links) is distinct from 'array' or jsonb_array_length(p_links) not between 1 and 3
    then raise exception 'Invalid link set'; end if;
  result:=reserve_delivery(p_job,p_lease,p_igsid,p_recipient);
  if not (result ? 'ticket') then return result; end if;
  select * into strict j from job_queue where id=p_job and job_type in ('auto_dm','follow_up');
  insert into message_links(token,ticket,account_id,automation_id,post_id,audience,destination)
    select (item->>'token')::uuid,(result->>'ticket')::uuid,(j.payload->>'instagramAccountId')::uuid,
      (j.payload->>'automationId')::uuid,j.payload->>'postId',j.payload->>'triggerUserId',item->>'destination'
    from jsonb_array_elements(p_links) as item;
  return result;
end;
$$;

create function public.record_link_open(p_token uuid) returns void
language sql set search_path=public as $$
  update message_links set opens=opens+1,first_open=coalesce(first_open,now()),last_open=now()
  where token=p_token
$$;

-- Group by channel account, post and target. Only confirmed sends enter the denominator.
create function public.link_stats(p_owner uuid,p_account uuid,p_from timestamptz,p_to timestamptz,p_rule uuid)
returns table(post_id text,destination text,sends bigint,recipients bigint,opens bigint,clicked bigint)
language sql stable set search_path=public as $$
  select l.post_id,l.destination,count(distinct l.ticket),count(distinct l.audience),
    sum(l.opens)::bigint,count(distinct l.audience) filter(where l.opens>0)
  from message_links l join delivery_attempts d on d.id=l.ticket and d.account_id=l.account_id
  join instagram_accounts a on a.id=l.account_id and a.user_id=p_owner
  where l.account_id=p_account and d.outcome='accepted'
    and d.finished_at>=p_from and d.finished_at<p_to and (p_rule is null or l.automation_id=p_rule)
  group by l.post_id,l.destination order by 5 desc,3 desc,l.post_id,l.destination limit 201
$$;
revoke execute on function public.reserve_link_delivery(uuid,timestamptz,text,jsonb,jsonb),
 public.record_link_open(uuid),public.link_stats(uuid,uuid,timestamptz,timestamptz,uuid) from public,anon,authenticated;
grant execute on function public.reserve_link_delivery(uuid,timestamptz,text,jsonb,jsonb),
 public.record_link_open(uuid),public.link_stats(uuid,uuid,timestamptz,timestamptz,uuid) to service_role;
