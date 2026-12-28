const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');

module.exports = async (db,click) => {
  const a=randomUUID(), token=randomUUID();
  const query=async (sql,...args)=>(await db.query(sql,args)).rows;
  await click.connect();
  try {
    await query('insert into auth.users(id) values($1)',a);
    await query("insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold) values($1,$1,'creator62','test','dummy',now()-interval '1 day',null)",a);
    await query("insert into automations(id,user_id,instagram_account_id,name,type) values($1,$1,$1,'rule','comment_dm')",a);
    await query("insert into link_reminder_settings(automation_id,delay_minutes,body) values($1,1,'fixture')",a);
    await query("insert into automation_sessions(id,automation_id,instagram_account_id,audience_ig_user_id,expires_at) values($1,$1,$1,'visitor',now()+interval '1 hour')",a);
    const ts=Date.now()-180000;
    await query("select inbox_record($1,'visitor','mid',$2,'tap','incoming','message')",a,ts);
    const payload={instagramAccountId:a,automationId:a,igAccountIgsid:'creator62',triggerUserId:'visitor',
      triggerType:'dm_reply_followup',triggerEventId:'mid',triggerTimestamp:ts,sessionId:a,sessionStep:1,sessionExpiresAtMs:ts+3600000};
    const [source]=await query("insert into job_queue(job_type,dedupe_key,status,locked_at,payload) values('follow_up','source','processing',clock_timestamp(),$1) returning id,locked_at::text lease",payload);
    const [{r}]=await query(`select reserve_link_delivery($1,$2,'creator62','{"id":"visitor"}',$3) r`,
      source.id,source.lease,JSON.stringify([{token,destination:'https://example.org/story'}]));
    assert.ok(r.ticket,JSON.stringify(r));
    const count=async()=> (await query("select id from job_queue where job_type='link_reminder'")).length;
    await query('begin');
    await query('select finish_delivery($1,true,null)',r.ticket);
    assert.equal(await count(),0);
    await query('rollback');
    await query('update link_reminder_settings set enabled=true where automation_id=$1',a);
    await query('select finish_delivery($1,true,null)',r.ticket);
    await query("update job_queue set status='done' where id=$1",source.id);
    await query("update automation_sessions set completed=true where id=$1",a);
    assert.equal(await count(),1);
    const claim=()=>query("select id,locked_at::text lease from claim_guarded_jobs(array[$1::text],1)",a);
    await query("update instagram_accounts set delivery_after=null where id=$1",a);
    assert.equal((await claim()).length,0);
    await query("update delivery_attempts set finished_at=now()-interval '2 minutes' where id=$1",r.ticket);
    await query("update job_queue set run_after=now() where job_type='link_reminder'");
    await query('begin');
    await query("insert into job_queue(job_type,dedupe_key,created_at,payload) values('auto_dm','reminder-priority-62b',now()+interval '1 second',$1)",payload);
    const [priority]=await claim();
    assert.equal((await query('select dedupe_key from job_queue where id=$1',priority.id))[0].dedupe_key,'reminder-priority-62b');
    await query('rollback');
    const [job]=await claim();
    assert.ok(job);
    assert.equal((await claim()).length,0);
    const reserve=async()=> (await query(`select reserve_delivery($1,$2,'creator62','{"id":"visitor"}') r`,job.id,job.lease))[0].r;
    for(const sql of [
      "update inbox_threads set stopped=true",
      "update inbox_threads set tags=array['purchased']",
      "update instagram_accounts set paused_until=now()+interval '1 hour'; update instagram_accounts set paused_until=null",
      "update inbox_threads set human=true",
      "update inbox_threads set cutoff=now()",
      "update inbox_threads set last_inbound=now()",
      "update inbox_threads set last_inbound=last_inbound",
      "update instagram_accounts set paused_until=now()+interval '1 hour'",
      "update automation_sessions set expires_at=now()",
      "update link_reminder_settings set enabled=false",
      "update job_queue set payload=payload||'{\"sessionExpiresAtMs\":1000000000000}'::jsonb"
    ]){
      await query('begin');
      await query(sql);
      assert.ok((await reserve()).blocked,sql);
      await query('rollback');
    }
    await click.query('begin');
    await click.query('select record_link_open($1)',[token]);
    const waiting=reserve();
    try {
      const [{blocked}]=await click.query("select cardinality(pg_blocking_pids($1))>0 blocked from pg_sleep(0.1)",[db.processID]).then(x=>x.rows);
      assert.ok(blocked);
    } finally {await click.query('commit');}
    assert.ok((await waiting).blocked);
    await query('update message_links set opens=0,first_open=null,last_open=null where token=$1',token);
    await query("update instagram_accounts set delivery_after=now()+interval '1 minute' where id=$1",a);
    assert.ok((await reserve()).wait);
    await query("update instagram_accounts set delivery_after=null where id=$1",a);
    const result=await reserve();
    assert.ok(result.ticket,JSON.stringify(result));
    await query('select finish_delivery($1,true,null)',result.ticket);
    assert.ok((await reserve()).blocked);
    assert.equal(await count(),1);
  } finally {await click.end();}
};



