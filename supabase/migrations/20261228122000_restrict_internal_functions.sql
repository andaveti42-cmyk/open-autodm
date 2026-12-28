-- Only the worker should run maintenance. Auth invokes the profile trigger internally.
revoke execute on function public.cleanup_old_rows() from public, anon, authenticated;
grant execute on function public.cleanup_old_rows() to service_role;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
