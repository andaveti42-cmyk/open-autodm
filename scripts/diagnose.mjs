// Local Codex incident helper. No Instagram credentials or write operations.
import {pathToFileURL} from 'node:url';
export async function diagnose(values, key=process.env.NVIDIA_API_KEY, request=fetch) {
  if(values.length!==6 || !values.every(v=>Number.isSafeInteger(v)&&v>=0)) throw Error('Expected six nonnegative counters');
  const [blocked,failed,review,overdue,heartbeatSeconds,staleAttempts]=values;
  const metrics={blocked,failed,review,overdue,heartbeatSeconds,staleAttempts};
  if(!key) return {metrics,status:'local-only'};
  for(const model of ['nvidia/nemotron-3-ultra-550b-a55b','nvidia/nemotron-3-nano-30b-a3b']){
    try{
      const response=await request('https://integrate.api.nvidia.com/v1/chat/completions',{
        method:'POST',signal:AbortSignal.timeout(30000),redirect:'error',
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:JSON.stringify({model,max_tokens:600,messages:[
          {role:'system',content:'Analyze Instagram delivery counters. failed and review cover 30 minutes. overdue means ready for over 5 minutes. heartbeat runs every minute. staleAttempts are older than ten minutes. Give likely causes, missing evidence and read-only checks. No resends, policy bypasses, or executable commands. Answer in Armenian.'},
          {role:'user',content:JSON.stringify(metrics)}
        ]})
      });
      if([401,403,429].includes(response.status)) break;
      if(!response.ok) continue;
      const advice=(await response.json()).choices?.[0]?.message?.content;
      if(typeof advice==='string'&&advice.trim()) return {metrics,model,advice:advice.slice(0,4000)};
    }catch{ /* Never log credentials or provider response bodies. */ }
  }
  return {metrics,status:'provider-unavailable'};
}
import {mkdir,writeFile,readdir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

// One escalation per UTC day per installation, including concurrent launches.
// Reserve before network I/O. A missing key or a write error never triggers a request.
export async function guardedDiagnosis(values, {
  key=process.env.NVIDIA_API_KEY, enabled=process.env.AUTODM_NVIDIA_ENABLED==='true',
  dir=fileURLToPath(new URL('../.autodm-budget/',import.meta.url)), request=fetch
}={}) {
  const {metrics}=await diagnose(values,'');
  const [blocked,failed,review,overdue,seconds,stale]=values;
  if(!enabled || !key || !(blocked||failed>=3||review>=3||overdue>=5||seconds>600||stale))
    return {metrics,status:'local-only'};
  const day=new Date().toISOString().slice(0,10);
  try {
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,day+'.lock'),'reserved',{flag:'wx'});
    for(const name of await readdir(dir)){
      if(/^\d{4}-\d{2}-\d{2}\.lock$/.test(name) && name<day) await unlink(join(dir,name));
    }
  } catch { return {metrics,status:'budget-closed'}; }
  return diagnose(values,key,request);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await guardedDiagnosis(process.argv.slice(2).map(Number))));
