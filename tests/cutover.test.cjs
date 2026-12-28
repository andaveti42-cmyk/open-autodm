const {test}=require('node:test');
const assert=require('node:assert/strict');
const ts=require('typescript');
const {createHmac}=require('node:crypto');
const key='local-fixture';
const sign=data=>createHmac('sha256',key).update(data);
const writes=[];
const query={
  update(value){writes.push(value);return this},
  eq(column,value){writes.push([column,value]);return this},
  lt(){return {error:null}}
};
function route(path) {
  const mocks={
    'node:crypto':require('node:crypto'),
    '@/lib/settings':{getMetaSettings:async()=>({metaAppSecret:key})},
    '@/lib/supabase/service':{createServiceClient:()=>({from:()=>query})},
    '@/lib/logger':{createLogger:()=>({warn(){}})},
    '@/lib/debugLog':{debugLog(){}},
    '@/lib/crypto':{safeCompare:(a,b)=>a===b,hmacSha256Hex:(_,body)=>sign(body).digest('hex')}
  };
  const source=require('fs').readFileSync('src/app/api/'+path+'/route.ts','utf8');
  const out={};
  new Function('exports','require',ts.transpile(source,{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}))(out,k=>{assert.ok(mocks[k],k);return mocks[k]});
  return out;
}
test('Only a signed revocation can invalidate the matching active account',async()=>{
  const {POST}=route('instagram/deauthorize');
  const post=value=>POST(new Request('https://example.org',{method:'POST',body:new URLSearchParams({signed_request:value})}));
  const payload=Buffer.from(JSON.stringify({issued_at:Math.floor(Date.now()/1000),algorithm:'HMAC-SHA256',user_id:'17840000000000001'})).toString('base64url');
  const signed=sign(payload).digest('base64url')+'.'+payload;
  for(const bad of ['',signed+'a','invalid'])assert.equal((await post(bad)).status,403);
  assert.equal(writes.length,0);
  assert.equal((await post(signed)).status,200);
  assert.deepEqual(writes,[{is_active:false,access_token_encrypted:'',token_expires_at:null},['instagram_user_id','17840000000000001'],['is_active',true]]);
});
test('Migration hold acknowledges valid events without loading any delivery code',async()=>{
  const {POST}=route('webhook');
  const body='{"object":"instagram","entry":[]}';
  const req=headers=>new Request('https://example.org',{method:'POST',body,headers});
  assert.equal((await POST(req({}))).status,403);
  const res=await POST(req({'x-hub-signature-256':'sha256='+sign(body).digest('hex')}));
  assert.deepEqual(await res.json(),{status:'paused'});
});
