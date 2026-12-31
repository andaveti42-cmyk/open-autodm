const http=require('node:http');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const calls=[];
let age=0;
const server=http.createServer((req,res)=>{
  const name=req.url.split('?')[0].split('/').pop();
  calls.push(name);
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify(name==='queue_heartbeat'?[{checked_at:new Date(Date.now()-age).toISOString()}]:
    ['take_webhook','claim_guarded_jobs'].includes(name)?[]:null));
});
function run(){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['.standby.cjs','--once'],{stdio:'inherit',env:{
      NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:'+server.address().port,
      NEXT_PUBLIC_SUPABASE_ANON_KEY:'a'.repeat(24),SUPABASE_SERVICE_ROLE_KEY:'s'.repeat(24),
      CRON_SECRET:'c'.repeat(20),TOKEN_ENCRYPTION_KEY:'0'.repeat(64),OUTBOUND_ACCOUNT_IDS:'fixture'}});
    child.once('exit',code=>code===0?resolve():reject(Error('worker failed')));
  });
}
server.listen(0,'127.0.0.1',async()=>{
  try {
    await run();assert.deepEqual(calls,['queue_heartbeat']);
    age=240000;await run();
    for(const name of ['take_webhook','claim_guarded_jobs','take_comment_reply','take_comment_audit'])
      assert.ok(calls.includes(name),name);
    console.log('PASS healthy primary and stale primary');
  }finally{server.close()}
});
