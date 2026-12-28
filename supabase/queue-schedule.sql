-- Run once per production project after replacing the origin with its trusted HTTPS domain.
-- The generated credential can be redeemed once within 55 seconds. No static secrets in cron.job.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('open-autodm-process-jobs','* * * * *',$schedule$
  delete from public.queue_ticks where expires_at<=now();
  with tick as (insert into public.queue_ticks default values returning token)
  select net.http_post(
    url:='https://YOUR_PRODUCTION_DOMAIN/api/cron/process-jobs',
    headers:=jsonb_build_object('Authorization','Bearer tick-'||token::text),
    body:='{}'::jsonb,timeout_milliseconds:=55000
  ) from tick;
$schedule$);
