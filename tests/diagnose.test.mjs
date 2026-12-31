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

import {guardedDiagnosis} from '../scripts/diagnose.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('healthy and minor incidents are local, one daily escalation even in parallel',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'autodm-test-'));
  let calls=0;
  const opts={dir,key:'fake',enabled:true,request:async()=>{calls++;return new Response('',{status:503})}};
  try {
    for(const n of [0,1,2]) await guardedDiagnosis([0,n,n,0,60,0],opts);
    await guardedDiagnosis([1,0,0,0,60,0],{...opts,enabled:false});
    assert.equal(calls,0);
    await Promise.all(Array.from({length:10},()=>guardedDiagnosis([1,0,0,0,60,0],opts)));
    assert.equal(calls,2);
    assert.equal((await guardedDiagnosis([1,0,0,0,60,0],opts)).status,'budget-closed');
  } finally { await rm(dir,{recursive:true,force:true}); }
});
