import {getEnv} from '@/lib/env';
import {createServiceClient} from '@/lib/supabase/service';
import {approvedAccounts} from '@/lib/instagram/delivery';
import {drainInbox} from '@/lib/automation/inbox';
import {processDueJobs} from '@/lib/automation/engine';
import {runPublicReply} from '@/lib/automation/publicReply';
import {scanComments} from '@/lib/automation/scanComments';
import {setTimeout as wait} from 'node:timers/promises';

// Standalone Node process. Never call Vercel or update the primary heartbeat.
async function tick() {
  const {data,error}=await createServiceClient().from('queue_heartbeat').select('checked_at').eq('id',1).maybeSingle();
  if(error) throw new Error('Heartbeat unavailable');
  if(data && Date.parse(data.checked_at)>Date.now()-180000) return;
  const start=Date.now();
  const routing=drainInbox();
  const claim=()=>processDueJobs(25,start+23000,3);
  const work=await Promise.allSettled([routing,routing.then(claim,claim),runPublicReply(),scanComments()]);
  const [inbox,jobs]=work;
  if(work.some(r=>r.status==='rejected') || (inbox.status==='fulfilled' && inbox.value.failed) ||
    (jobs.status==='fulfilled' && (jobs.value.failed || jobs.value.interrupted))) throw new Error('Worker issue');
  console.log('Standby tick complete');
}
async function main() {
  if(!approvedAccounts().length || !getEnv().NEXT_PUBLIC_SUPABASE_URL) throw new Error('Configuration required');
  const once=process.argv.includes('--once');
  const stop=new AbortController();
  for(const event of ['SIGINT','SIGTERM']) process.once(event,()=>stop.abort());
  while(!stop.signal.aborted) {
    try {await tick()} catch {
      console.error('Standby tick failed');
      if(once) process.exitCode=1;
    }
    if(once) break;
    await wait(60000,undefined,{signal:stop.signal}).catch(()=>{});
  }
}
main().catch(()=>{console.error('Standby unavailable');process.exitCode=1});
