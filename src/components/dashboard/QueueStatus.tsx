'use client';

import { useQuery, useMutation } from '@tanstack/react-query';
import { apiClient } from '@/lib/api/client';

type ReviewItem = {
  id: string; at: string; attempts: number; reason: string;
  urgent: boolean; eligible: boolean; recovered: boolean;
};
type Summary = {
  review: { expired: number; items: ReviewItem[] } | null;
  ready: number; delayed: number; processing: number; failed: number;
  hold: string | null; nextAllowed: string | null; attemptsHour: number; attemptsDay: number; unresolved: number;
  lastCheck: string | null; pausedUntil: string | null; nextDue: string | null;
};

const local = (value: string) => new Date(value).toLocaleString();

export function QueueStatus({ accountId }: { accountId: string }) {
  const { data, isError, refetch } = useQuery({
    queryKey: ['queue-summary', accountId],
    queryFn: () => apiClient<Summary>('/queue-summary?accountId=' + encodeURIComponent(accountId)),
    refetchInterval: 30000,
    gcTime: 0,
    retry: 1,
  });
  const stop = useMutation({
    mutationFn: () => apiClient('/queue-summary', {
      method: 'POST', body: JSON.stringify({ accountId, action: 'stop' }),
    }),
    onSuccess: () => { void refetch(); },
  });
  const recover = useMutation({
    gcTime: 0,
    mutationFn: (jobId: string) => apiClient('/queue-summary', {
      method: 'POST', body: JSON.stringify({accountId, jobId, action:'recover'}),
    }),
    retry: false,
    onSettled: () => { void refetch(); },
  });
  const stale = !data?.lastCheck || Date.now() - Date.parse(data.lastCheck) > 180000;
  return (
    <section className="bg-card border border-border rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-heading font-semibold">Message queue</h2>
        <button type="button" disabled={stop.isPending || stop.isSuccess}
          onClick={() => stop.mutate()}
          className="rounded-lg bg-red-700 px-3 py-2 text-xs font-semibold text-white hover:bg-red-800 disabled:opacity-60">
          {stop.isPending ? 'Stopping…' : stop.isSuccess ? 'Stop confirmed' : 'Stop sends for this account'}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">Stopping blocks new sends until manual review. A request already authorized may finish.</p>
      {stop.isError && <p role="alert" className="text-sm text-red-600">Stop not confirmed. Check the connection and try again.</p>}
      {isError ? <p className="text-sm text-destructive">Queue status unavailable. Retrying automatically.</p>
        : !data ? <p className="text-sm text-muted-foreground">Checking queue…</p> : <>
          <div role="status" className="rounded-lg border border-border bg-muted/40 p-3 text-sm space-y-1">
            <p className="font-semibold">{stop.isSuccess ? 'Stopped by account owner' : data.hold
              ? 'Stopped · ' + data.hold : data.unresolved ? 'Waiting for delivery confirmation'
              : data.pausedUntil && Date.parse(data.pausedUntil) > Date.now() ? 'Paused' : 'Pilot limits enabled'}</p>
            <p className="text-xs">Attempts · {data.attemptsHour}/10 in 1 hour · {data.attemptsDay}/30 in 24 hours · 60s minimum gap</p>
            {data.unresolved > 0 && <p className="text-xs">One request is unresolved. Further sends are blocked.</p>}
            {data.nextAllowed && Date.parse(data.nextAllowed) > Date.now() &&
              <p className="text-xs">Cooldown until {local(data.nextAllowed)}</p>}
            <p className="text-xs">Public replies and catch-all triggers are off. 20 new jobs in 60 seconds stops this account.</p>
          </div>
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            {Object.entries({ Waiting: data.ready, Scheduled: data.delayed, Processing: data.processing,
              'Failed (24h)': data.failed }).map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="font-heading text-xl font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          {!data.review ? <p role="alert" className="text-xs text-destructive">Delivery review unavailable.</p> :
            <div className="border-t border-border pt-4 space-y-2">
              <div className="flex flex-wrap justify-between gap-2">
                <h3 className="text-sm font-semibold">Delivery review</h3>
                <span className="text-xs text-muted-foreground">{data.review.expired} expired in 24h</span>
              </div>
              <p className="text-xs text-muted-foreground">Latest 20 issues. Only checks that failed before sending can be retried once.
                For uncertain deliveries, verify the conversation in Instagram before taking any action.</p>
              {!data.review.items.length && <p className="text-sm">No recent issues.</p>}
              {data.review.items.map(item => <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 p-3">
                <div>
                  <p className="text-sm font-medium">{item.reason}</p>
                  <p className="text-xs text-muted-foreground">{local(item.at)} · Job {item.id.slice(0,8)}
                    {item.recovered ? ' · Recovery used' : ''}</p>
                  {item.urgent && Date.now() - Date.parse(item.at) > 90000 &&
                    <p className="text-xs text-amber-700 dark:text-amber-400">Confirmation overdue. Account blocked.</p>}
                </div>
                {item.eligible && !data.hold && !stop.isSuccess && <button type="button"
                  disabled={recover.isPending || stop.isPending}
                  onClick={() => {
                    if (window.confirm('Requeue this job once? It may send a message if all checks pass.')) recover.mutate(item.id);
                  }}
                  className="rounded-lg border border-border bg-card px-3 py-2 text-xs font-semibold disabled:opacity-50">
                  {recover.isPending && recover.variables === item.id ? 'Queuing…' : 'Retry checks'}
                </button>}
              </div>)}
              {recover.isSuccess && <p role="status" className="text-xs">Job requeued. Delivery is not yet confirmed.</p>}
              {recover.isError && <p role="alert" className="text-xs text-destructive">Recovery not confirmed. Check the latest queue status.</p>}
            </div>}
          <div className="text-xs text-muted-foreground space-y-1">
            {data.pausedUntil && Date.parse(data.pausedUntil) > Date.now() &&
              <p className="font-semibold">Account paused until {local(data.pausedUntil)}</p>}
            {data.nextDue && <p>Next scheduled job due {local(data.nextDue)}</p>}
            <p>Last successful cron check · {data.lastCheck ? local(data.lastCheck) : 'None recorded'}</p>
            {stale && <p className="font-medium text-amber-700 dark:text-amber-400">
              No successful check in the last 3 minutes. Check the Supabase schedule in Setup.
            </p>}
          </div>
        </>}
    </section>
  );
}
