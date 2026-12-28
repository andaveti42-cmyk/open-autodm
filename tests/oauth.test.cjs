const {test}=require('node:test');
const assert=require('node:assert/strict');
const ts=require('typescript');
const fs=require('node:fs');
const origin='https://example.org';
const callback=origin+'/api/instagram/callback';
const mockSettings={metaAppId:'123',metaAppSecret:'fixture-only'};
function setup({owner='me',actor='me',subscription=true,denied=false}={}) {
  const writes=[], calls=[], logs=[];
  const used=new Set();
  const db={
    insert({nonce}){if(used.has(nonce))return {error:true};used.add(nonce);return {};},
    from(){return this},select(){return this},eq(){return this},
    upsert(){return {}},maybeSingle(){return {data:{user_id:owner}}},
    update(values){writes.push(values);return this},single(){return {}}
  };
  const mocks={
    'jose':require('jose'),
    '@/lib/env':{getEnv:()=>({TOKEN_ENCRYPTION_KEY:'9'.repeat(64)}),getAppUrl:()=>origin+'/'},
    '@/lib/crypto':{randomToken:()=>require('node:crypto').randomUUID(),encrypt:()=>'<encrypted>'},
    '@/lib/settings':{getMetaSettings:async()=>mockSettings},
    '@/lib/auth':{getAuthenticatedUser:async()=>actor ? {id:actor} : null},
    '@/lib/supabase/service':{createServiceClient:()=>db},
    '@/lib/logger':{createLogger:()=>({error:(...args)=>logs.push(args),info(){},warn(){}})},
    '@/lib/debugLog':{debugLog:(...args)=>logs.push(args)},
    '@/lib/instagram/api':{subscribeToWebhookFields:async()=>({ok:subscription})}
  };
  const fetch=async(url,options)=>{
    calls.push({url,options});
    if(denied)return new Response('private_identity',{status:400});
    if(url.includes('/me?'))return Response.json({user_id:'12345678912345678',username:'fixture'});
    return Response.json({access_token:'local_token',expires_in:9999});
  };
  function load(p){
    const source=fs.readFileSync('src/'+p+'.ts','utf8');
    const out={};
    new Function('exports','require','fetch',ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}))(out,k=>{assert.ok(mocks[k],k);return mocks[k]},fetch);
    return out;
  }
  const oauth=mocks['@/lib/instagram/oauth']=load('lib/instagram/oauth');
  const connect=load('app/api/instagram/connect/route'),finish=load('app/api/instagram/callback/route');
  const start=async()=>new URL((await (await connect.GET(new Request(origin+'/api/instagram/connect'))).json()).url);
  const complete=async state=>new URL((await finish.GET(new Request(callback+'?code=fresh&state='+state))).headers.get('location'));
  return {start,complete,oauth,calls,writes,logs};
}
test('login and exchange use exactly the same callback and preserve existing holds',async()=>{
  const a=setup(),url=await a.start(),p=url.searchParams;
  assert.equal(p.get('redirect_uri'),callback);
  assert.equal(p.get('force_reauth'),'true');
  assert.equal((await a.complete(p.get('state'))).search,'?instagram_connected=true');
  assert.equal(a.calls[0].options.body.get('redirect_uri'),p.get('redirect_uri'));
  assert.equal(a.calls[0].options.body.get('client_id'),p.get('client_id'));
  assert.equal(a.writes.length,1);
  assert.ok(!('paused_until' in a.writes[0]));
});
test('app or callback mismatch stops before Meta',async()=>{
  const a=setup();
  for(const [uri,id] of [[callback,'321'],[callback+'/','123']]){
    const state=await a.oauth.signOAuthState('me',uri,id);
    assert.equal((await a.complete(state)).search,'?instagram_error=callback_changed');
  }
  assert.equal((await a.complete('bad')).search,'?instagram_error=state_mismatch');
  assert.equal(a.calls.length,0);
});
test('code rejection never leaks raw response or retries',async()=>{
  const a=setup({denied:true});
  assert.equal((await a.complete((await a.start()).searchParams.get('state'))).search,'?instagram_error=code_exchange');
  assert.equal(a.calls.length,1);
  assert.doesNotMatch(JSON.stringify(a.logs),/private_identity|fixture-only/);
});
test('webhook failure is distinct from an account saved successfully',async()=>{
  const a=setup({subscription:false});
  assert.equal((await a.complete((await a.start()).searchParams.get('state'))).search,'?instagram_error=webhook_subscription');
  assert.equal(a.writes.length,1);
});
test('reconnection cannot reassign an account to another owner',async()=>{
  const a=setup({owner:'other'});
  assert.equal((await a.complete((await a.start()).searchParams.get('state'))).search,'?instagram_error=account_already_connected');
  assert.equal(a.writes.length,0);
});
test('exchange errors retain only safe, actionable categories',()=>{
  const {exchangeCategory:category}=setup().oauth;
  assert.equal(category({error_message:'Please make sure your redirect_uri is identical'},400),'redirect_rejected');
  assert.equal(category({error:{message:'invalid client_secret'}},400),'app_credentials');
  assert.equal(category({error_message:'code has already been used'},400),'code_expired');
  assert.equal(category({error_description:'sensitive detail'},400),'code_exchange');
  assert.equal(category(null,429),'login_limited');
  assert.equal(category('oops',502),'login_unavailable');
});
test('same-app secret updates preserve webhook credentials and identical inputs do not write',async()=>{
  const saved=[],out={};
  const ig='a'.repeat(32),fb='b'.repeat(32),next='c'.repeat(32);
  let failed=false;
  const db={from(){return this},select(){return this},eq(){return this},maybeSingle(){return {
    error:failed,data:{meta_app_id:'123456',webhook_verify_token:'fixture',meta_fb_app_secret_encrypted:'enc'}
  }}};
  const mocks={
    zod:require('zod'),
    '@/lib/auth':{getAuthenticatedUser:async()=>({id:'me'})},
    '@/lib/env':{getEnv:()=>({}),getAppUrl:()=>origin},
    '@/lib/supabase/service':{createServiceClient:()=>db},
    '@/lib/crypto':{safeCompare:(a,b)=>a===b},
    '@/lib/settings':{getMetaSettings:async fresh=>{if(fresh!==undefined) assert.equal(fresh,true);return {metaAppSecret:ig,metaFbAppSecret:fb}},saveMetaSettings:async input=>saved.push(input)}
  };
  const source=fs.readFileSync('src/app/api/setup/route.ts','utf8');
  const env={SETUP_ADMIN_USER_ID:'me'};
  new Function('exports','require','process',ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}))(out,k=>mocks[k],{env});
  const post=metaAppSecret=>out.POST(new Request(origin+'/api/setup',{method:'POST',body:JSON.stringify({metaAppId:'123456',metaAppSecret})}));
  const status=async()=> (await out.GET(new Request(origin+'/api/setup'))).json();
  assert.equal((await status()).canManageCredentials,true);
  env.SETUP_ADMIN_USER_ID='other';
  const restricted=await status();
  assert.equal(restricted.canManageCredentials,false);
  assert.equal(restricted.webhookVerifyToken,null);
  assert.equal((await post(ig)).status,403);
  env.SETUP_ADMIN_USER_ID='me';
  assert.equal((await (await post(ig)).json()).unchanged,true);
  assert.equal((await post(fb)).status,400);
  assert.equal(saved.length,0);
  const result=await post(next);
  assert.equal(result.status,200);
  assert.ok(!(await result.text()).includes(next));
  assert.deepEqual(saved,[{metaAppId:'123456',metaAppSecret:next,metaFbAppSecret:fb,webhookVerifyToken:'fixture'}]);
  failed=true;
  assert.equal((await post(next)).status,503);
  assert.equal(saved.length,1);
});

test('callback requires matching session and consumes its state once',async()=>{
  for(const actor of [null,'other']){
    const f=setup({actor});
    const state=await f.oauth.signOAuthState('me',callback,'123');
    assert.equal((await f.complete(state)).search,'?instagram_error=state_mismatch');
    assert.equal(f.calls.length,0);
  }
  const f=setup();
  const state=(await f.start()).searchParams.get('state');
  const results=await Promise.all([f.complete(state),f.complete(state)]);
  assert.deepEqual(results.map(r=>r.search).sort(),['?instagram_connected=true','?instagram_error=state_mismatch']);
  assert.equal(f.writes.length,1);
});

test('refresh rejects errors without retaining raw provider response',async()=>{
  const f=setup({denied:true});
  assert.deepEqual(await f.oauth.refreshLongLivedToken('fixture'),{error:'invalid',status:400});
});
