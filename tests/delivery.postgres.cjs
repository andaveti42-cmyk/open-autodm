// Disposable local PostgreSQL only. Set PGPORT and provide pg via NODE_PATH.
// Uses a fresh database and the three existing Supabase roles.
const { Pool } = require('pg');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const name = 'guard_test_' + Date.now();
const config = {host:'127.0.0.1', port:Number(process.env.PGPORT), user:'postgres', max:24};
assert.ok(config.port);
const admin = new Pool({...config, database:'postgres'});
const db = new Pool({...config, database:name});
const q = async (sql, args) => (await db.query(sql,args)).rows;
const read = file => fs.readFileSync(__dirname + '/../supabase/migrations/' + file + '.sql','utf8');
async function run() {
  await admin.query('create database ' + name);
  await q(`create table instagram_accounts(id uuid primary key, instagram_user_id text, user_id uuid, paused_until timestamptz,
    token_expires_at timestamptz, is_active boolean default true);
    create table automations(id uuid primary key,instagram_account_id uuid,is_active boolean default true,type text default 'comment_dm',updated_at timestamptz default now());
    create table dm_sent_log(instagram_account_id uuid,automation_id uuid,trigger_user_id text,trigger_event_id text,
      sent_at timestamptz default now(),unique(automation_id,trigger_event_id));
    create unique index uq_dm_sent_log_automation_user on dm_sent_log(automation_id,trigger_user_id);
    create table automation_sessions(id uuid,instagram_account_id uuid,automation_id uuid,audience_ig_user_id text,
      completed boolean default false,expires_at timestamptz,started_at timestamptz,current_step int);
    create function handle_updated_at() returns trigger language plpgsql as $$ begin new.updated_at=now();return new;end;$$`);
  for (const file of ['20260729000003_job_queue_and_rate_limiter','20261228000001_reliable_queue','20261228000002_delivery_guard','20261228000005_dm_cooldown','20261228000006_queue_priority','20261228000007_queue_review','20261228000008_inbox']) await q(read(file));
  const account = async () => {
    const [{id}] = await q("insert into instagram_accounts(id,instagram_user_id) values(gen_random_uuid(),'creator') returning id");
    await q("insert into automations values($1,$1,true)",[id]);
    return id;
  };
  const enable = async id => { await q("update instagram_accounts set delivery_since=clock_timestamp(),delivery_hold=null where id=$1",[id]); await q("select pg_sleep(0.005)"); };
  const add = (id,n=1) => q(`insert into job_queue(job_type,dedupe_key,payload)
    select 'auto_dm',gen_random_uuid()::text,jsonb_build_object('instagramAccountId',$1::text,'automationId',$1::text,
    'triggerTimestamp',floor(extract(epoch from clock_timestamp())*1000),'triggerType','comment','postId','post',
    'triggerEventId',gen_random_uuid()::text,'triggerUserId',gen_random_uuid()::text) from generate_series(1,$2) i returning id`,[id,n]);
  const claim = () => q("select id,locked_at::text as lease,payload from claim_guarded_jobs(array(select id::text from instagram_accounts),1)");
  const race = async fn => (await Promise.all(Array.from({length:24},fn))).flat();
  const reserve = async (j,to={comment_id:j.payload.triggerEventId}) => (await q("select reserve_delivery($1,$2,'creator',$3) as r",[j.id,j.lease,to]))[0].r;
  const finish = (ticket,ok) => q("select finish_delivery($1,$2,'review')",[ticket,ok]);
  const id = await account();
  await add(id);
  assert.equal((await claim()).length,0);
  await enable(id);
  assert.equal((await claim()).length,0);
  await add(id,4);
  assert.equal((await q("select * from claim_due_jobs(1)")).length,0);
  assert.equal((await q("select * from claim_guarded_jobs('{}',1)")).length,0);
  const jobs = await race(claim);
  assert.equal(jobs.length,1);
  const j=jobs[0];
  assert.ok((await reserve(j,{id:'audience'})).blocked);
  assert.ok((await reserve({...j,lease:'2001-01-01'})).blocked);
  const tickets=(await race(()=>reserve(j))).filter(x=>x.ticket);
  assert.equal(tickets.length,1);
  await finish(tickets[0].ticket,true);
  assert.ok((await reserve(j)).blocked);
  await q("update job_queue set status='done' where id=$1",[j.id]);
  assert.equal((await claim()).length,0);
  await q("update instagram_accounts set delivery_after=null where id=$1",[id]);
  const [second]=await claim();
  await q("insert into delivery_attempts(account_id,job_id,action_key,started_at,outcome) select $1,gen_random_uuid(),i::text,now()-interval '20 minutes','accepted' from generate_series(1,9)i",[id]);
  assert.ok((await reserve(second)).wait>2000);
  await q("insert into delivery_attempts(account_id,job_id,action_key,started_at,outcome) select $1,gen_random_uuid(),i::text,now()-interval '3 hours','accepted' from generate_series(10,29)i",[id]);
  assert.ok((await reserve(second)).wait>70000);
  await q("update instagram_accounts set delivery_since=null,delivery_hold='stopped' where id=$1",[id]);
  assert.ok((await reserve(second)).blocked);
  const b=await account(); await enable(b); await add(b,2);
  const [other] = await claim();
  const token=await reserve(other);
  assert.ok(token.ticket);
  await finish(token.ticket,false);
  assert.equal((await q('select delivery_since from instagram_accounts where id=$1',[b]))[0].delivery_since,null);
  const c=await account(); await enable(c); await add(c,1000);
  assert.match((await q('select delivery_hold from instagram_accounts where id=$1',[c]))[0].delivery_hold,/Burst/);
  assert.equal((await claim()).length,0);
  const d=await account(); await enable(d); await add(d,2);
  const [orphan]=await claim(); assert.ok((await reserve(orphan)).ticket);
  await q("update job_queue set locked_at=now()-interval '11 minutes' where id=$1",[orphan.id]);
  assert.equal((await claim()).length,0);
  assert.equal((await q("select has_function_privilege('authenticated','reserve_delivery(uuid,timestamptz,text,jsonb)','execute') as permitted"))[0].permitted,false);
  console.log('PASS default hold, no backlog replay, private reply, stale lease, 24 concurrent claims/reservations, cooldown, rolling caps, manual stop, rejection, 1000-job burst, crash, permissions');
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>Promise.all([db.end(),admin.end()]));
