// Disposable cluster only. Disconnect between send acknowledgement and queue completion.
const assert=require('node:assert/strict');
module.exports=async function(db,create){
  const worker=create();
  await worker.connect();
  try {
    await db.query("create temp table actors as select gen_random_uuid() a from generate_series(1,100)");
    await db.query("insert into auth.users(id) select a from actors");
    await db.query("insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold) select a,a,a::text,'worker','dummy',now()-interval '2 days',null from actors");
    await db.query("insert into automations(id,user_id,instagram_account_id,name,type) select a,a,a,'recovery','dm_reply' from actors");
    await db.query(`insert into automation_sessions(id,automation_id,instagram_account_id,audience_ig_user_id,expires_at,response_snapshot)
      select a,a,a,'reader',now()+interval '1 day','[{"content":"one"},{"content":"two"}]' from actors`);
    await db.query(`insert into job_queue(job_type,payload,dedupe_key)
      select 'follow_up',jsonb_build_object('sessionId',a,'sessionStep',1,'instagramAccountId',a,'automationId',a,
        'triggerUserId','reader','triggerType','dm_reply_followup','triggerTimestamp',floor(extract(epoch from now())*1000)-1000,
        'triggerEventId','first'),'crash-'||a from actors`);
    const accounts=(await db.query('select a from actors')).rows.map(r=>r.a);
    const claim=async client=>(await client.query('select id,locked_at::text lease,payload from claim_guarded_jobs($1,25)',[accounts])).rows;
    const send=async(client,j)=>{
      const r=(await client.query("select reserve_delivery($1,$2,$3,$4) r",[j.id,j.lease,j.payload.instagramAccountId,{id:'reader'}])).rows[0].r;
      assert.ok(r.ticket,JSON.stringify(r));
      const args=[r.ticket,j.id,j.lease];
      const finish=async()=> (await client.query("select finish_session_delivery($1,$2,$3,false) ok",args)).rows[0].ok;
      assert.equal(await finish(),true);
      assert.equal(await finish(),false);
    };
    for(let i=0;i<4;i++){
      const batch=await claim(worker);assert.equal(batch.length,25);
      for(const j of batch) await send(worker,j);
    }
    await worker.end();
    // Advance the test fixtures beyond the lease and cooldown without changing production clocks.
    await db.query("update job_queue set locked_at=now()-interval '11 minutes' where dedupe_key like 'crash-%'");
    await db.query('update instagram_accounts set delivery_after=null where id in (select a from actors)');
    for(let i=0;i<4;i++){
      const batch=await claim(db);assert.ok(batch.length>0 && batch.length<=25);
      for(const j of batch) await send(db,j);
    }
    assert.equal((await db.query('select * from automation_sessions where id in(select a from actors) and completed and response_cursor=2')).rowCount,100);
    assert.equal((await db.query("select * from delivery_attempts where account_id in (select a from actors) and outcome='accepted'")).rowCount,200);
    console.log('PASS 100 interrupted sessions, 200 distinct acknowledgements');
    await db.query("delete from job_queue where dedupe_key like 'crash-%'");
    // The second send starts a real cooldown. Claims must be blocked until it ends.
    const cooldown=await db.query("select ceil(extract(epoch from max(delivery_after)-clock_timestamp())*1000) ms from instagram_accounts where id in (select a from actors)");
    const wait=Number(cooldown.rows[0].ms);
    assert.ok(wait>0 && wait<=60000);
    await new Promise(resolve=>setTimeout(resolve,wait+200));
    for(const n of [100,500,1000]){
      await db.query('begin');
      await db.query(`insert into job_queue(job_type,payload,dedupe_key) select 'auto_dm',jsonb_build_object('instagramAccountId',a,'triggerUserId',i::text),'burst-'||a||'-'||i from actors cross join generate_series(1,$1::int) i`,[n/100]);
      const ids=new Set();
      while(ids.size<n){
        const batch=await claim(db);assert.ok(batch.length>0 && batch.length<=25);
        for(const j of batch) { assert.ok(!ids.has(j.id)); ids.add(j.id); }
        await db.query("update job_queue set status='done',locked_at=null where id=any($1::uuid[])",[batch.map(j=>j.id)]);
      }
      assert.equal(ids.size,n);
      assert.equal((await claim(db)).length,0);
      assert.equal((await db.query("select id from job_queue where dedupe_key like 'burst-%' and status='done'")).rowCount,n);
      await db.query('rollback');
      console.log('PASS unique claims',n);
    }
  } finally {await worker.end();}
};
