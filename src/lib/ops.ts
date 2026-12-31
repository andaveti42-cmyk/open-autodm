import { createServiceClient } from '@/lib/supabase/service';

export type Snapshot = {
  watchdog?:{at:string;state:string}|null; lastOffline?:string|null; lastFault?:string|null;
  heartbeat:number; expired:number; unconfigured:number; advice:string|null; lastIncident:string|null;
  health:null|{sampled_at:string; blocked:number; failed:number; review:number; overdue:number; stale_attempts:number; webhook_backlog:number};
  totals:{latest:string|null; buckets:number; skipped:number; errors:number; failed:number; http:number; accepted:number; review:number};
};

export function channels() {
  return {
    telegram:process.env.AUTODM_TELEGRAM_ENABLED==='true' && !!process.env.TELEGRAM_BOT_TOKEN && !!process.env.TELEGRAM_CHAT_ID,
    ai:process.env.AUTODM_NVIDIA_ENABLED==='true' && !!process.env.NVIDIA_API_KEY
  };
}

export function problems(s:Snapshot, now=Date.now()) {
  const h=s.health;
  const issues:string[]=[];
  if ('watchdog' in s && (!s.watchdog || now-Date.parse(s.watchdog.at)>180000)) issues.push('Independent monitor delayed');
  else if (s.watchdog?.state==='offline') issues.push('Independent monitor detected missing heartbeat');
  if (!h || now-Date.parse(h.sampled_at)>600000) issues.push('Health sampler delayed');
  if (!s.totals.latest || now-Date.parse(s.totals.latest)>900000) issues.push('Diagnostics delayed');
  if (s.heartbeat>180) issues.push('Worker heartbeat delayed');
  if (s.lastIncident && now-Date.parse(s.lastIncident)<1800000) issues.push('Worker interruption' + (s.lastFault && s.lastFault!=='reserved' ? ' · '+s.lastFault : ''));
  if (s.expired) issues.push('Expired Instagram token');
  if (h?.blocked) issues.push('Delivery on hold');
  if (h?.failed) issues.push('Failed jobs');
  if (h?.review) issues.push('Check uncertain delivery before resending');
  if (h?.overdue || h?.webhook_backlog) issues.push('Backlog');
  if (h?.stale_attempts) issues.push('Stale delivery');
  return issues;
}

export async function snapshot() {
  const {data,error}=await createServiceClient().rpc('ops_snapshot');
  if(error || !data) throw Error('Health data unavailable');
  return data as Snapshot;
}

// Primary key reserves each UTC slot across concurrent serverless instances.
export async function reserve(kind:string, ms:number) {
  const slot=new Date(Math.floor(Date.now()/ms)*ms).toISOString();
  const {error}=await createServiceClient().from('ops_events').insert({kind,slot});
  if(error && error.code!=='23505') throw Error('Reservation unavailable');
  return error ? null : slot;
}

let incidentSequence=Math.floor(Math.random()*1000);
export async function recordFaults(faults:string[]) {
  // Postgres stores microseconds. Use INSERT, never overwrite simultaneous faults.
  const db=createServiceClient();
  const time=new Date(Date.now()).toISOString().slice(0,-1);
  for(let attempt=0;attempt<5;attempt++){
    const micros=(incidentSequence++ % 1000).toString().padStart(3,'0');
    const {error}=await db.from('ops_events').insert({
      kind:'worker',slot:time+micros+'Z',state:faults.join(', ') || 'worker'
    });
    if(!error) return;
    if(error.code!=='23505') break;
  }
  throw Error('Could not record worker failure');
}

export async function monitor(interrupted:boolean, faults:string[] = []) {
  if(interrupted) await recordFaults(faults);
  const enabled=channels();
  if(!enabled.ai && !enabled.telegram) return;
  const s=await snapshot();
  const issues=problems(s);
  if(!issues.length) return;
  const metrics={issues,heartbeat:s.heartbeat,expired:s.expired,totals48h:s.totals};
  await Promise.allSettled((['telegram','ai'] as const).map(async kind=>{
    if(!enabled[kind]) return;
    const slot=await reserve(kind,kind==='ai'?86400000:1800000);
    if(!slot) return;
    let state='failed', advice:string|null=null;
    try {
      const ai=kind==='ai';
      const url=ai?'https://integrate.api.nvidia.com/v1/chat/completions':
        'https://api.telegram.org/bot'+process.env.TELEGRAM_BOT_TOKEN+'/sendMessage';
      const headers:Record<string,string>={'Content-Type':'application/json'};
      if(ai) headers.Authorization='Bearer '+process.env.NVIDIA_API_KEY;
      const body=ai?{model:'nvidia/nemotron-3-nano-30b-a3b',max_tokens:450,messages:[
        {role:'system',content:'Explain these AutoDM incident counters in Armenian. Give read-only checks. No automatic resends. Separate evidence from guesses.'},
        {role:'user',content:JSON.stringify(metrics)}
      ]}:{chat_id:process.env.TELEGRAM_CHAT_ID,text:'AutoDM • '+issues.join(', ')+'\n48h: '+s.totals.failed+' failed, '+s.totals.review+' uncertain. Check Settings.'};
      const response=await fetch(url,{method:'POST',redirect:'error',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(ai?8500:3500)});
      if(response.ok){
        const result=await response.json();
        const message=result.choices?.[0]?.message?.content;
        if(ai && typeof message==='string' && message.trim()) advice=message.slice(0,2500);
        if(ai?advice:result.ok===true) state='sent';
      }
    } catch { /* Never log provider URLs or raw responses. */ }
    await createServiceClient().from('ops_events').update({state,advice}).eq('kind',kind).eq('slot',slot);
  }));
}
