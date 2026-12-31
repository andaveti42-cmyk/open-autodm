'use client';

import { useQuery, useMutation } from '@tanstack/react-query';
import { apiClient } from '@/lib/api/client';

type ReviewItem = {
  id: string; at: string; attempts: number; reason: string;
  urgent: boolean; eligible: boolean; recovered: boolean;
};
type Activity = {
  accepted:number;
  estimates?:Record<string,{rank:number;eta:number}>;
  audit?:{recovered:number;at:string; checked:number|null; missing:number|null; post:string|null}|null;
  items:{id:string; kind:string; name:string|null; status:string; at:string; due:string; deadline:string|null;
    queued?:string; history?:{started:string; finished:string|null; outcome:string; retry?:string|null; reply:string|null}[]|null;
    attempts:number; budget:number; outcome:string|null; reason:string|null}[];
};
type Summary = {
  activity?:Activity|null;
  review: { expired: number; items: ReviewItem[] } | null;
  ready: number; delayed: number; processing: number; failed: number;
  hold: string | null; nextAllowed: string | null; attemptsHour: number; attemptsDay: number; unresolved: number;
  lastCheck: string | null; pausedUntil: string | null; nextDue: string | null;
};

const local = (value: string) => new Date(value).toLocaleString();

function explanation(j:Activity['items'][number], hold:string|null) {
  if(j.outcome==='review' || j.reason?.startsWith('Delivery uncertain') || j.reason==='Action already attempted')
    return (j.reason || 'Delivery not confirmed')+'. Check Instagram sent messages before retrying.';
  if(j.outcome==='in_flight') return 'Waiting for confirmation from Instagram. Do not resend.';
  if(j.status==='pending' && hold) return 'Delivery on hold: '+hold;
  if(j.reason) return j.reason;
  if(j.status==='pending') return Date.parse(j.due)>Date.now() ? 'Waiting for scheduled time or delivery limits.' : 'Waiting for the next worker run.';
  if(j.status==='processing') return 'Worker is processing this job.';
  if(j.status==='failed') return j.outcome==='accepted' ? 'An earlier step was accepted. Check the conversation before retrying.' : 'Failure reason was not recorded. Check the job ID and time.';
  if(j.outcome!=='accepted') return 'No confirmed send. No specific reason was recorded.';
  return null;
}

export function QueueStatus({ accountId }: { accountId: string }) {
  const { data, isError, refetch } = useQuery({
    queryKey: ['queue-summary', accountId],
    queryFn: () => apiClient<Summary>('/queue-summary?accountId=' + encodeURIComponent(accountId)),
    refetchInterval: 15000,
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
        <div className="flex items-center gap-3">
          <h2 className="font-heading font-semibold">Message queue</h2>
          <button className="text-xs underline" onClick={()=>void refetch()}>Refresh</button>
        </div>
        <button type="button" disabled={stop.isPending || stop.isSuccess}
          onClick={() => { if(window.confirm("Stop all outgoing messages for this account? Manual review is required to restart.")) stop.mutate(); }}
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
              : data.pausedUntil && Date.parse(data.pausedUntil) > Date.now() ? 'Paused' : 'Delivery enabled'}</p>
            <p className="text-xs">Attempts · {data.attemptsHour}/10 in 1 hour · {data.attemptsDay}/30 in 24 hours · 60s minimum gap</p>
            {data.unresolved > 0 && <p className="text-xs">One request is unresolved. Further sends are blocked.</p>}
            {data.nextAllowed && Date.parse(data.nextAllowed) > Date.now() &&
              <p className="text-xs">Cooldown until {local(data.nextAllowed)}</p>}
            <p className="text-xs">20 new jobs in 60 seconds pause this account. Replies and operator messages get priority.</p>
          </div>
          <dl className="grid grid-cols-2 sm:grid-cols-5 gap-4">
            {Object.entries({ 'Accepted (24h)':data.activity?.accepted ?? '—', Waiting: data.ready, Scheduled: data.delayed, Processing: data.processing,
              'Failed (24h)': data.failed }).map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="font-heading text-xl font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          {data.activity === null && <p role="alert">Job history unavailable. Refresh to retry.</p>}
          {data.activity && <div className="space-y-3 border-t pt-4">
            <h3 className="text-sm font-semibold">Recent jobs · latest 100</h3>
            <p className="text-xs text-muted-foreground">Temporary checks and confirmed comment DM rate limits retry with increasing delays. Unknown outcomes require review. Times are local.</p>
            {data.activity.audit && <p className="text-xs">
              Comment sample · {local(data.activity.audit.at)} · {data.activity.audit.checked===null
                ? 'No sample available yet'
                : 'Post '+data.activity.audit.post+' · '+data.activity.audit.missing+' of '+data.activity.audit.checked+' commenters without a queue receipt at scan time · '+(data.activity.audit.recovered ?? 0)+' recovered to queue.'}
            </p>}
            {!data.activity.items.length && <p className="text-sm">No jobs yet.</p>}
            <div className="max-h-96 overflow-y-auto divide-y">
            {data.activity.items.map(j=>{
              const why=explanation(j,data.hold);
              const estimate=data.activity?.estimates?.[j.id];
              const pending=j.status==='pending';
              const label=pending ? (j.attempts ? 'Retry scheduled' : Date.parse(j.due)>Date.now() ? 'Scheduled' : 'Waiting')
                : j.outcome==='review' ? 'Needs review' : j.outcome==='in_flight' ? 'Confirming' : j.status==='failed' ? 'Failed'
                : j.status==='processing' ? 'Processing' : j.outcome==='accepted' ? 'Accepted' : 'Skipped';
              return <div key={j.id} className="grid gap-1 py-3 text-xs sm:grid-cols-[1fr_auto] sm:gap-x-4">
                <div className="font-medium">{j.name || j.kind.replaceAll('_',' ')} · #{j.id.slice(0,8)}</div>
                <strong className={label==='Accepted'?'text-emerald-600':label==='Failed'?'text-red-500':'text-foreground'}>{label}</strong>
                <div className="text-muted-foreground">{local(j.at)} · {j.kind.replaceAll('_',' ')}</div>
                <span>Attempts {Math.min(j.budget,j.attempts+(j.status==='processing'||j.outcome==='accepted'?1:0))}/{j.budget}</span>
                {j.queued && <details className="sm:col-span-2">
                  <summary className="cursor-pointer">Delivery history · {j.history?.length ?? 0} send attempts</summary>
                  <div>Queued · {local(j.queued)}</div>
                  {j.history?.map((h,index)=><div key={index}>
                    {local(h.started)} → {h.outcome}{h.finished && ' · '+local(h.finished)}
                    {h.reply && <div>Public reply · {h.reply}{h.retry && ' · Retry after '+local(h.retry)}{h.reply==='review' && ' · Check Instagram before responding.'}</div>}
                  </div>)}
                </details>}
                {why && <p className="sm:col-span-2 leading-relaxed"><strong>Why · </strong>{why}</p>}
                {pending && estimate && <div className="sm:col-span-2 font-medium">
                  Queue #{estimate.rank} · Estimated {local(new Date(estimate.eta).toISOString())}
                  {j.deadline && estimate.eta>=Date.parse(j.deadline) && ' · May expire before sending'}
                </div>}
                {pending && <div className="sm:col-span-2">Earliest run {local(new Date(Math.max(Date.parse(j.due),Date.parse(data.nextAllowed||'')||0,Date.parse(data.pausedUntil||'')||0)).toISOString())}{j.deadline && ' · Expires '+local(j.deadline)}</div>}
              </div>;
            })}
            </div>
          </div>}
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

export function DeliveryBanner({accountId}:{accountId:string}) {
  const {data,isError}=useQuery({
    queryKey:['queue-summary',accountId],
    queryFn:()=>apiClient<Summary>('/queue-summary?accountId='+encodeURIComponent(accountId)),
    refetchInterval:30000, retry:1, gcTime:0,
  });
  const now=Date.now();
  const until=Math.max(Date.parse(data?.pausedUntil||'')||0,Date.parse(data?.nextAllowed||'')||0);
  const issue=isError?'Delivery status unavailable':!data?'Checking delivery…':
    data.hold?'Delivery blocked · '+data.hold:
    !data.lastCheck||now-Date.parse(data.lastCheck)>180000?'Queue heartbeat overdue':
    until>now?'Next send no earlier than '+local(new Date(until).toISOString()):null;
  return <div role="status" className={'rounded-xl border px-4 py-3 text-sm '+(issue?'border-amber-500/50':'border-emerald-500/50')}>
    {issue||'Delivery enabled'}{data && !isError && <> · {data.ready} ready · {data.delayed} delayed · {data.activity?.accepted??'—'} accepted in 24h</>}
    {data?.activity?.items.some(i=>i.outcome==='review') && ' · Review uncertain sends in Queue'}
  </div>;
}
