-- Apply before deploying the scoped debug API. Legacy debug rows remain unassigned.
alter table public.instagram_accounts add constraint instagram_account_owner unique(id,user_id);
alter table public.automations add constraint automation_account_owner
  foreign key (instagram_account_id,user_id) references public.instagram_accounts(id,user_id)
  on delete cascade;

alter table public.debug_events add column instagram_account_id uuid
  references public.instagram_accounts(id) on delete cascade;
create index debug_events_by_account on public.debug_events(instagram_account_id,created_at desc);
revoke all on public.debug_events from public, anon, authenticated;
grant select,insert,delete on public.debug_events to service_role;

revoke execute on function public.record_contact_interaction(uuid,text,text,text,uuid),
  public.update_contact_profile(uuid,text,text,boolean),
  public.increment_automation_dms_sent(uuid) from public,anon,authenticated;
grant execute on function public.record_contact_interaction(uuid,text,text,text,uuid),
  public.update_contact_profile(uuid,text,text,boolean),
  public.increment_automation_dms_sent(uuid) to service_role;
