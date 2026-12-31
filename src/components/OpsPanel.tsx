'use client';

import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/lib/api/client';
import type { Snapshot } from '@/lib/ops';

type Report = Snapshot & {issues:string[];channels:{ai:boolean;telegram:boolean}};

export default function OpsPanel(){
  const {data:s,isError,isFetching,refetch}=useQuery({
    queryKey:['admin-ops'],queryFn:()=>apiClient<Report>('/ops'),retry:1,refetchInterval:60000,gcTime:0
  });
  return <section className="rounded-2xl border bg-card p-5 space-y-4 text-sm" aria-label="System health">
    <div className="flex justify-between items-center">
      <h2 className="font-semibold">System health · 48 hours</h2>
      <button type="button" className="underline text-xs" disabled={isFetching} onClick={()=>refetch()}>{isFetching?'Checking…':'Refresh'}</button>
    </div>
    {isError ? <p role="alert">Health data unavailable. Check Supabase and refresh.</p> : s && <>
      <p className={s.issues.length?'text-amber-600':'text-emerald-600'}>{s.issues.join(' · ') || 'No active alerts'} · Heartbeat {s.heartbeat}s ago</p>
      <p className="text-xs text-muted-foreground">Supabase watchdog · {s.watchdog ? s.watchdog.state+' · '+new Date(s.watchdog.at).toLocaleString() : 'Awaiting check'}</p>
      {s.lastOffline && <p>Last missing heartbeat · {new Date(s.lastOffline).toLocaleString()}</p>}
      {s.lastIncident && <p>Last incident · {new Date(s.lastIncident).toLocaleString()} · {s.lastFault || 'Worker interrupted'}</p>}
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {Object.entries({Accepted:s.totals.accepted,Failed:s.totals.failed,Review:s.totals.review,'HTTP 5xx':s.totals.http,'No rule':s.totals.skipped,'Debug errors':s.totals.errors,'Overdue now':s.health?.overdue,'On hold now':s.health?.blocked}).map(([k,v])=>
          <div key={k} className="bg-muted/60 rounded-xl p-3"><dt className="text-xs text-muted-foreground">{k}</dt><dd className="font-semibold text-lg tabular-nums">{v??'—'}</dd></div>)}
      </dl>
      {!!s.unconfigured && <p>{s.unconfigured} active account(s) without rules. Check which account owns the post.</p>}
      {!!s.totals.review && <p>Check Instagram sent messages before retrying an uncertain delivery.</p>}
      <p className="text-xs text-muted-foreground">Last interval began {s.totals.latest?new Date(s.totals.latest).toLocaleString():'—'} · Telegram {s.channels.telegram?'configured':'off'} · NVIDIA {s.channels.ai?'configured':'off'}</p>
      {s.advice && <details><summary>Latest AI suggestion · verify before acting</summary><p className="whitespace-pre-wrap">{s.advice}</p></details>}
    </>}
  </section>;
}
