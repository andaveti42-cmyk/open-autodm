'use client';

import {useQuery} from '@tanstack/react-query';
import {apiClient} from '@/lib/api/client';

type Row={post_id:string|null;destination:string;sends:number;recipients:number;opens:number;clicked:number};
export function LinkStats(params:{accountId:string;automationId:string;from:string;to:string}){
  const {data,isError}=useQuery({
    queryKey:['link-stats',params],
    queryFn:()=>apiClient<{rows:Row[];truncated:boolean;configured:boolean}>('/link-stats?'+new URLSearchParams(params)),
    staleTime:30000,retry:1,
  });
  return <section className="space-y-3 rounded-xl border border-border bg-card p-5">
    <h2 className="font-semibold">Link performance</h2>
    <p className="text-xs text-muted-foreground">Button links accepted by Meta in this period. Opens include repeat visits and exclude known previews.
      Recipients are attributed by link, not verified visitors. Forwarding can affect results.</p>
    {isError?<p role="alert">Link analytics unavailable.</p>:!data?<p>Loading…</p>:<>
      {!data.configured&&<p className="text-sm">Tracking is off. Configure approved destination hosts before sending.</p>}
      {!data.rows.length?<p className="text-sm text-muted-foreground">No tracked sends in this period.</p>:
      <div className="overflow-x-auto"><table className="w-full text-right text-sm tabular-nums">
        <thead className="text-xs text-muted-foreground"><tr>
          <th className="py-2 text-left">Destination / Post ID</th>
          {['Sends','Recipients','Opens','Unique','No open','Open rate'].map(h=><th className="whitespace-nowrap px-2" key={h}>{h}</th>)}
        </tr></thead>
        <tbody>{data.rows.map(r=><tr key={JSON.stringify([r.destination,r.post_id])} className="border-t border-border">
          <td className="min-w-48 max-w-sm break-all py-3 text-left">{r.destination}
            <div className="text-xs text-muted-foreground">{r.post_id??'No post ID'}</div></td>
          {[r.sends,r.recipients,r.opens,r.clicked,r.recipients-r.clicked,
            (100*r.clicked/Math.max(1,r.recipients)).toFixed(1)+'%'].map((v,i)=><td className="px-2" key={i}>{v}</td>)}
        </tr>)}</tbody>
      </table></div>}
      {data.truncated&&<p className="text-xs">Top 200 results. Narrow the filters to see more.</p>}
    </>}
  </section>;
}
