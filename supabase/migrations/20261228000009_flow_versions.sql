-- Drafts only. No grant to run or overwrite the source automation.
create table public.flow_versions (
  automation_id uuid not null references public.automations(id) on delete cascade,
  version integer not null check(version>0),
  created_at timestamptz not null default now(),
  graph jsonb not null check(jsonb_typeof(graph)='object' and octet_length(graph::text)<=200000),
  primary key(automation_id,version)
);
alter table public.flow_versions enable row level security;
revoke all on public.flow_versions from public,anon,authenticated;
grant select,insert on public.flow_versions to service_role;

create function public.save_flow_version(p_owner uuid,p_account uuid,p_rule uuid,p_base integer,p_graph jsonb)
returns integer language plpgsql set search_path=public as $$
declare head integer;
begin
  perform 1 from automations where id=p_rule and user_id=p_owner and instagram_account_id=p_account
    and type::text=p_graph->>'channel' for update;
  if not found then return -1; end if;
  select coalesce(max(version),0) into head from flow_versions where automation_id=p_rule;
  if head is distinct from p_base then return 0; end if;
  insert into flow_versions(automation_id,version,graph) values(p_rule,head+1,p_graph);
  return head+1;
end;
$$;
revoke execute on function public.save_flow_version(uuid,uuid,uuid,integer,jsonb) from public,anon,authenticated;
grant execute on function public.save_flow_version(uuid,uuid,uuid,integer,jsonb) to service_role;
