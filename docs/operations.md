# AutoDM operations

Apply the diagnostic_rollup and ops_monitor migrations before deploying the new worker. The hosted project already has both. Check that pg_cron is enabled before first install. Ensure SETUP_ADMIN_USER_ID is the verified administrator's Supabase UUID. Open Settings → System health. Other users get 403 from /api/ops.

The five-minute buckets are global counts. Review and failed can refer to the same attempt. Accepted does not prove receipt. The 48h window excludes incomplete buckets. Debug counters require the existing debug event stream. If a queue lease expires, inspect delivery_attempts before taking action. Never replay a POST on an unknown result. Transient preflight errors use bounded backoff, confirmed rate-limit rejections use the provider delay. Partial webhook receipts are retried with stable job keys. A storage error stops routing for that entry to preserve opt-outs.

Telegram requires TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID and AUTODM_TELEGRAM_ENABLED=true. Verify the destination privately before enabling. For optional AI suggestions use NVIDIA_API_KEY and AUTODM_NVIDIA_ENABLED=true. The hosted worker sends aggregate metrics only. It reserves one AI attempt per UTC day and one Telegram attempt per UTC half-hour. The CLI has a separate local budget. No automatic action follows an AI suggestion. Both integrations default off. Changing Vercel variables requires a deployment.

Check provider state with this read-only SQL.

~~~sql
select kind, slot, state from public.ops_events
where kind in ('telegram','ai') order by slot desc limit 20;
select public.ops_snapshot();
~~~

Apply the watchdog migration. Supabase Cron checks queue_heartbeat every minute independently of Next.js. After 180 seconds without a heartbeat it records an offline event and raises a PostgreSQL warning. Check ops_snapshot() in SQL Editor while the app is unavailable. External channels still require a running worker. A Supabase outage or a failure affecting only the web UI requires separate monitoring. Dashboard → Message queue shows the latest 100 jobs per account and safe reasons when available. Raw provider responses are never stored. If a deployment fails, revert the application version and retain both additive migrations. Disable external switches if needed. Do not replay failed jobs in bulk.
