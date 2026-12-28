alter table public.automation_sessions add column source_comment_id text;
create unique index automation_sessions_comment_unique on public.automation_sessions
  (automation_id, source_comment_id) where source_comment_id is not null;
create unique index automation_sessions_legacy_active on public.automation_sessions
  (automation_id, audience_ig_user_id) where completed=false and source_comment_id is null;
drop index public.automation_sessions_active_unique;
