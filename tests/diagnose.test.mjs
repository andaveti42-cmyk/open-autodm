import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnose} from '../scripts/diagnose.mjs';
test('local fallback, strict input and secondary model',async()=>{
  const counts=[0,2,1,0,30,0];
  assert.equal((await diagnose(counts,'')).status,'local-only');
  await assert.rejects(diagnose([...counts,'private'],'key'));
  let calls=0;
  const result=await diagnose(counts,'fake-secret',async (_,options)=>{
    assert.ok(!options.body.includes('fake-secret'));
    return ++calls===1?new Response('',{status:503}):Response.json({choices:[{message:{content:'check'}}]});
  });
  assert.equal(result.advice,'check');
  assert.equal(calls,2);
  assert.equal((await diagnose(counts,'key',async()=>new Response('',{status:429}))).status,'provider-unavailable');
});
