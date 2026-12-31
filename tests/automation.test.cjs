const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Compile the actual source, with only external boundaries replaced. No live
// database, credentials, network or timers are used by these regression tests.
function sourceLoader(stubs = {}, globals = {}) {
  const cache = new Map();
  function load(name) {
    if (name === 'node:crypto' || name === 'node:async_hooks') return require(name);
    if (name === '@/lib/supabase/service' && !stubs[name]) return { createServiceClient() { throw Error('Unexpected DB access'); } };
    if (Object.hasOwn(stubs, name)) return stubs[name];
    if (!name.startsWith('@/')) throw new Error(`Unexpected dependency: ${name}`);
    if (cache.has(name)) return cache.get(name).exports;
    const filename = path.join(__dirname, '../src', name.slice(2) + '.ts');
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: filename,
    }).outputText;
    const module = { exports: {} };
    cache.set(name, module);
    vm.runInNewContext(output, {
      module, exports: module.exports, require: load, console, URL, AbortSignal, process: {env: { OUTBOUND_ACCOUNT_IDS: "account" }},
      setTimeout: (fn) => { fn(); return 0; }, ...globals,
    }, { filename });
    return module.exports;
  }
  return load;
}

function memoryDb(tables = {}, failure = () => null) {
  const operations = [];
  return {
    tables, operations,
    rpc: async name => ({ data: name === 'inbox_record' ? true : [{ allowed: true, current_count: 1 }], error: null }),
    from(table) {
      tables[table] ??= [];
      let action = 'select', values, single = false;
      const filters = [];
      let sortKey, maxRows, upper;
      const query = {
        select() { return query; },
        order(key) { sortKey=key; return query; },
        limit(n) { maxRows=n; return query; },
        lte(key,value) { upper=[key,value]; return query; },
        eq(key, value) { filters.push([key, value]); return query; },
        insert(input) { action = 'insert'; values = input; return query; },
        upsert(input) { action = 'upsert'; values = input; return query; },
        update(input) { action = 'update'; values = input; return query; },
        delete() { action = 'delete'; return query; },
        single() { single = true; return query; },
        maybeSingle() { single = true; return query; },
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            operations.push({ table, action, values, filters });
            const error = failure(table, action);
            if (error) return { data: null, error };
            let rows = tables[table].filter(row => filters.every(([k, v]) => row[k] === v));
            if (upper) rows=rows.filter(row=>row[upper[0]]<=upper[1]);
            if (sortKey) rows.sort((a,b)=>Date.parse(b[sortKey])-Date.parse(a[sortKey]));
            if (maxRows) rows=rows.slice(0,maxRows);
            if (action === 'insert' || action === 'upsert') {
              rows = (Array.isArray(values) ? values : [values]).map(row => ({ id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', ...row }));
              tables[table].push(...rows);
            } else if (action === 'update') rows.forEach(row => Object.assign(row, values));
            else if (action === 'delete') tables[table] = tables[table].filter(row => !rows.includes(row));
            return { data: single ? rows[0] ?? null : rows, error: null };
          }).then(resolve, reject);
        },
      };
      return query;
    },
  };
}

function fixture(options = {}) {
  const payload = {
    automationId: 'automation', instagramAccountId: 'account', igAccountIgsid: 'business',
    triggerType: 'comment', triggerUserId: 'audience', triggerUsername: 'alice',
    triggerEventId: 'comment', triggerTimestamp: Date.now(), postId: 'post',
    commentText: 'link', messageText: null,
    ...(options.follow ? { sessionId: 'session', sessionStep: 1, triggerType: 'dm_reply_followup' } : {}),
    ...options.payload,
  };
  const automation = {
    id: 'automation', keywords: ['link'], type: 'comment_dm', is_active: true, instagram_account_id: 'account',
    comment_reply_options: [], dm_opening_message_enabled: true,
    dm_opening_message: 'Hey {{username}}!', dm_opening_message_button_title: 'Send me the link',
    dm_opening_message_button_link: null, ask_to_follow_enabled: false,
    dm_responses: [{ id: 'response', type: 'text', content: 'Your link', buttonLink: 'https://example.com' }],
    ...options.automation,
  };
  const session = {
    id: 'session', automation_id: 'automation', instagram_account_id: 'account',
    audience_ig_user_id: 'audience', current_step: 1, completed: false,
    expires_at: new Date(Date.now() + 86400000).toISOString(), ...options.session,
  };
  const db = memoryDb({
    automations: [automation],
    instagram_accounts: [{ id: 'account', instagram_user_id: 'business', is_active: true, delivery_since: '2026-01-01' }],
    automation_sessions: options.follow ? [session] : [],
  }, options.failure);
  const sends = [], events = [];
  let load;
  const api = {};
  for (const name of ['sendInstagramDm', 'sendInstagramLinkButtonDm', 'sendInstagramCardDm', 'sendAskToFollowDm']) {
    api[name] = async (...args) => {
      if (options.beforeSend) options.beforeSend(load);
      sends.push({ name, args });
      const code = options.sendError?.(name, sends.length);
      if (code) throw new (load('@/lib/instagram/delivery').DeliveryStop)('Meta ' + code);
      return 'message';
    };
  }
  api.replyToComment = async () => { assert.fail('No public replies allowed'); };
  api.getAudienceProfile = async () => ({ username: 'alice', followsBusiness: options.follows ?? true });
  load = sourceLoader({
    '@/lib/supabase/service': { createServiceClient: () => db },
    '@/lib/env': { getEnv: () => ({}) },
    '@/lib/crypto': { decrypt: () => '' },
    '@/lib/logger': { createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
    '@/lib/debugLog': { debugLog: (...args) => events.push(args), accountDebugLog: () => (...args) => events.push(args) },
    '@/lib/automation/contacts': { updateContactProfile() {}, recordContactInteraction() {} },
    '@/lib/instagram/api': api,
  });
  return { payload, db, sends, events, load, session };
}

test('all username spellings, repeated calls, missing handles and ordinary whitespace', () => {
  const { renderTemplate } = sourceLoader()('@/lib/automation/personalize');
  for (const placeholder of ['{username}', '{{username}}', '{@username}', '{{@username}}', '{{ @ USERNAME }}']) {
    assert.equal(renderTemplate(`Hey ${placeholder}!`, ' @alice '), 'Hey @alice!');
    assert.equal(renderTemplate(`Hey ${placeholder}!`, null), 'Hey!');
  }
  assert.equal(renderTemplate('  Keep  spacing  ', null), '  Keep  spacing  ');
});

for (const code of [1, 2, 190]) {
  test('opening rejected or unconfirmed ' + code + ' preserves button without recording delivery', async () => {
    const f = fixture({ sendError: () => code });
    await assert.rejects(f.load('@/lib/automation/processJob').processAutoDmJob(f.payload, 1), /Meta/);
    assert.equal(f.sends.length, 1);
    assert.equal(f.db.tables.automation_sessions.length, 1);
    assert.equal(f.db.tables.dm_sent_log.length, 0);
  });
  for (const ask of [true,false]) test('unconfirmed ' + code + ' does not advance follow-up, ask=' + ask, async () => {
    const f = fixture({ follow: true, follows: false, automation: { ask_to_follow_enabled: ask }, sendError: () => code });
    await assert.rejects(f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload), /Meta/);
    assert.equal(f.sends.length, 1);
    assert.equal(f.session.completed, false);
    assert.equal(f.session.current_step, 1);
  });
}

test('session creation error never degrades into an opening DM without a working button', async () => {
  const f = fixture({ failure: (table, action) => table === 'automation_sessions' && action === 'insert' ? { code: 'XX000', message: 'unavailable' } : null });
  await assert.rejects(f.load('@/lib/automation/processJob').processAutoDmJob(f.payload, 1), /Session creation failed/);
  assert.equal(f.sends.length, 0);
});

for (const follow of [false, true]) {
  test(`link-only response is delivered (${follow ? 'button tap' : 'opening disabled'})`, async () => {
    const f = fixture({ follow, automation: { dm_opening_message_enabled: false, dm_responses: [{ id: 'link', type: 'text', content: '', buttonLink: 'https://example.com/guide' }] } });
    const worker = f.load('@/lib/automation/processJob');
    if (follow) await worker.processFollowUpDmJob(f.payload);
    else await worker.processAutoDmJob(f.payload, 1);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0].name, 'sendInstagramLinkButtonDm');
    assert.equal(f.sends[0].args[4], 'https://example.com/guide');
    assert.equal(f.sends[0].args[2], 'Open link');
  });
}

test('legacy opening link is delivered when no follow-up responses exist', async () => {
  const f = fixture({ follow: true, automation: { dm_responses: [], dm_opening_message_button_link: 'https://example.com/legacy' } });
  await f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].args[2], 'https://example.com/legacy');
});

for (const code of [4, 17, 32, 613, 190, 10, 200, 368]) {
  test(`Meta ${code} never triggers inline fallback`, async () => {
    const f = fixture({ follow: true, sendError: () => code });
    await assert.rejects(f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload));
    assert.equal(f.sends.length, 1);
    assert.equal(f.session.completed, false);
  });
}

test('code 100 is held for review without a second HTTP request', async () => {
  const f = fixture({ follow: true, sendError: () => 100 });
  await assert.rejects(f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload), /Meta/);
  assert.equal(f.sends.length, 1);
});

for (const session of [{ audience_ig_user_id: 'other' }, { instagram_account_id: 'other' }, { automation_id: 'other' }]) {
  test(`session ownership mismatch is rejected: ${Object.keys(session)[0]}`, async () => {
    const f = fixture({ follow: true, session });
    await f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload);
    assert.equal(f.sends.length, 0);
  });
}

test('session read error is retried rather than marked done as a missing session', async () => {
  const f = fixture({ follow: true, failure: (table, action) => table === 'automation_sessions' && action === 'select' ? { message: 'unavailable' } : null });
  await assert.rejects(f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload), /Session lookup failed/);
  assert.equal(f.sends.length, 0);
});

test('temporary automation read error preserves the session and retries the requested link', async () => {
  const f = fixture({ follow: true, failure: (table, action) => table === 'automations' && action === 'select' ? { message: 'temporary database error' } : null });
  await assert.rejects(f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload), /Follow-up automation lookup failed/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.session.completed, false);
});

test('null comment fields do not crash the webhook batch', async () => {
  const f = fixture();
  const base = { id: 'comment', from: { id: 'audience' }, media: { id: 'post' }, text: null };
  await f.load('@/lib/automation/processWebhook').processWebhookPayload({ object: 'instagram', entry: [{
    id: 'business', time: Math.floor(Date.now() / 1000), changes: [
      { field: 'comments', value: base },
      { field: 'comments', value: { ...base, from: null } },
      { field: 'comments', value: { ...base, media: null } },
    ],
  }] });
  assert.equal(f.events.filter(event => event[2] === 'comment_event' && event[3] === 'skipped').length, 2);
});

test('webhook will not enqueue another audience member\'s session button', async () => {
  const f = fixture({ follow: true });
  f.session.id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const count = await f.load('@/lib/automation/processWebhook').processWebhookPayload({ object: 'instagram', entry: [{
    id: 'business', time: Math.floor(Date.now() / 1000), messaging: [{
      sender: { id: 'other' }, recipient: { id: 'business' }, timestamp: Date.now(),
      postback: { payload: 'SESSION_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_STEP_1', title: 'Send me link' },
    }],
  }] });
  assert.equal(count, 0);
  assert.equal(f.db.tables.job_queue?.length ?? 0, 0);
});

test('comment -> private opening -> button tap -> link-only follow-up routes end to end', async () => {
  const f = fixture({
    automation: { dm_responses: [{ id: 'link', type: 'text', content: '', buttonLink: 'https://example.com/guide' }] },

  });
  const webhook = f.load('@/lib/automation/processWebhook');
  const worker = f.load('@/lib/automation/processJob');
  const count = await webhook.processWebhookPayload({ object: 'instagram', entry: [{
    id: 'business', time: Math.floor(Date.now() / 1000), changes: [{ field: 'comments', value: {
      id: 'comment', from: { id: 'audience', username: 'alice' }, media: { id: 'post' }, text: 'link',
    } }],
  }] });
  assert.equal(count, 1);
  await worker.processAutoDmJob(f.db.tables.job_queue[0].payload, 1);
  const session = f.db.tables.automation_sessions[0];
  assert.ok(session);
  const taps = await webhook.processWebhookPayload({ object: 'instagram', entry: [{
    id: 'business', time: Math.floor(Date.now() / 1000), messaging: [{
      sender: { id: 'audience' }, recipient: { id: 'business' }, timestamp: Date.now(),
      postback: { payload: f.sends[0].args[4].payload, title: 'Send me the link' },
    }],
  }] });
  assert.equal(taps, 1);
  await worker.processFollowUpDmJob(f.db.tables.job_queue[1].payload);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].args[4], 'https://example.com/guide');
  assert.equal(session.completed, true);
});

test('queue drains claim one at a time and leave remaining jobs unclaimed at the time budget', async () => {
  let now = 0, claimed = 0;
  const load = sourceLoader({
    '@/lib/logger': { createLogger: () => ({ info() {} }) },
    '@/lib/debugLog': { debugLog() {} },
    '@/lib/automation/queue': {
      claimDueJobs: async limit => { assert.equal(limit, 1); claimed++; return [{ id: String(claimed), job_type: 'auto_dm', payload: {triggerTimestamp:0}, attempts: 0 }]; },
      markJobDone: async () => {},
    },
    '@/lib/automation/processJob': { processAutoDmJob: async () => { now += 21000; } },
  }, { Date: { now: () => now } });
  const result = await load('@/lib/automation/engine').processDueJobs(25);
  assert.equal(result.claimed, 2);
  assert.equal(result.done, 2);
});

const pair = [{ id: 'a', type: 'text', content: 'First' }, { id: 'b', type: 'text', content: 'Second' }];

test('follow-up resumes at the unsent response after reaching the hourly limit', async () => {
  let calls = 0;
  const f = fixture({ follow: true, automation: { dm_responses: pair }, beforeSend(load) {
    if (++calls === 2) throw new (load('@/lib/instagram/delivery').DeliveryWait)(60000);
  } });
  const run = () => f.load('@/lib/automation/processJob').processFollowUpDmJob(f.payload);
  await assert.rejects(run(), { name: 'RateLimitDelay' });
  assert.equal(f.session.response_cursor, 1);
  f.db.tables.automations[0].dm_responses = [...pair].reverse();
  await run();
  assert.deepEqual(f.sends.map(s => s.args[2]), ['First', 'Second']);
  assert.equal(f.session.completed, true);
});

function leased(f, attempts = 0) {
  const job = { id: 'j', job_type: 'auto_dm', payload: f.payload, attempts, max_attempts: 3,
    status: 'processing', locked_at: 'lease' };
  f.db.tables.job_queue = [job];
  return job;
}

test('one-step delivery resumes after a limit without repeating the opening or first response', async () => {
  let calls = 0;
  const f = fixture({ payload: { triggerType: 'dm' }, automation: { dm_opening_message_button_title: '', dm_responses: pair },
    beforeSend(load) { if (++calls === 3) throw new (load('@/lib/instagram/delivery').DeliveryWait)(60000); } });
  const job = leased(f);
  const run = () => f.load('@/lib/automation/processJob').processAutoDmJob(job.payload, 1, job);
  await assert.rejects(run(), { name: 'RateLimitDelay' });
  assert.equal(job.payload.remainingResponses.length, 1);
  await run();
  assert.equal(f.sends.length, 3);
  assert.deepEqual(f.sends.slice(1).map(s => s.args[2]), ['First', 'Second']);
});

test('stale lease cannot finish a reclaimed job', async () => {
  const f = fixture(), job = leased(f);
  await assert.rejects(f.load('@/lib/automation/queue').markJobDone({ ...job, locked_at: 'old' }), /lease/);
  assert.equal(job.status, 'processing');
});

test('failed claim surfaces as an error instead of an empty queue', async () => {
  const f = fixture();
  f.db.rpc = async () => ({ error: { message: 'offline' } });
  await assert.rejects(f.load('@/lib/automation/queue').claimDueJobs(1), /claim failed/);
});

test('exhausted jobs count as failed', async () => {
  const f = fixture(), job = leased(f, 2);
  f.db.rpc = async () => ({ data: [job] });
  const from = memoryDb(f.db.tables).from;
  f.db.from = table => { if (table !== 'job_queue') throw Error('offline'); return from(table); };
  const result = await f.load('@/lib/automation/engine').processDueJobs(1);
  assert.equal(result.failed, 1);
  assert.equal(result.rescheduled, 0);
  assert.equal(job.attempts, 3);
  assert.equal(job.status, 'failed');
});

test('storage failure does not acknowledge a signed webhook', async () => {
  const load = sourceLoader({
    'next/server': { after() { assert.fail('must not schedule'); } },
    '@/lib/settings': { getMetaSettings: async () => ({ metaAppSecret: 'test' }) },
    '@/lib/crypto': { safeCompare: () => true, hmacSha256Hex: () => 'test' },
    '@/lib/automation/inbox': { persistWebhook: async () => { throw Error('offline'); } },
    '@/lib/automation/engine': {}, '@/lib/logger': { createLogger: () => ({ error() {} }) },
    '@/lib/debugLog': { debugLog() {} },
  }, { Response, Buffer });
  const response = await load('@/app/api/webhook/route').POST(new Request('http://localhost/', {
    method: 'POST', headers: { 'x-hub-signature-256': 'test' }, body: '{"object":"instagram","entry":[]}',
  }));
  assert.equal(response.status, 503);
});

test('inbox retains receipt after queue write failure, deletes on successful retry', async () => {
  let offline = true;
  const f = fixture({ failure: table => offline && table === 'job_queue' ? { message: 'offline' } : null });
  const body = { object: 'instagram', entry: [{ id: 'business', time: Math.floor(Date.now()/1000),
    changes: [{ field: 'comments', value: { id: 'comment', from: { id: 'audience' }, media: { id: 'post' }, text: 'link' } }] }] };
  const inbox = f.load('@/lib/automation/inbox');
  const id = await inbox.persistWebhook(body);
  f.db.rpc = async () => ({ data: f.db.tables.webhook_inbox });
  await inbox.drainInbox(id);
  assert.equal(f.db.tables.webhook_inbox.length, 1);
  offline = false;
  await inbox.drainInbox(id);
  assert.equal(f.db.tables.webhook_inbox.length, 0);
  assert.equal(f.db.tables.job_queue.length, 1);
});

for (const owner of ['owner', 'other']) {
  test('queue summary checks ownership for ' + owner, async () => {
    const db = memoryDb({ instagram_accounts: [{ id: 'test', user_id: 'owner' }] });
    let calls = 0;
    db.rpc = async (name, args) => {
      assert.equal(name, ['queue_summary','queue_review','queue_activity'][calls]);
      if (name !== 'queue_summary') assert.equal(args.p_owner, owner);
      assert.equal(args.p_account, 'test');
      calls++;
      return { data: { ready: 1 } };
    };
    const load = sourceLoader({
      '@/lib/auth': { getAuthenticatedUser: async () => ({ id: owner }) },
      '@/lib/supabase/service': { createServiceClient: () => db },
    }, { URL, Response });
    const res = await load('@/app/api/queue-summary/route').GET(new Request('http://localhost/?accountId=test'));
    assert.equal(res.status, owner === 'owner' ? 200 : 404);
    assert.equal(calls, owner === 'owner' ? 3 : 0);
  });
}

function transport({ invalidJson=false, comment=false, reservation = { data: { ticket: 'ticket' } }, status = 200, response = {message_id:'id'}, offline, ack = true, allow='account' } = {}) {
  const calls = [], requests = [];
  const load = sourceLoader({
    '@/lib/supabase/service': { createServiceClient: () => ({
      rpc: async (name, args) => {
        calls.push({name,args});
        return name === 'reserve_delivery' ? reservation : {data:ack};
      },
    }) },
    '@/lib/logger': {createLogger: () => ({})}, '@/lib/debugLog': {debugLog(){}},
  }, { process:{env:{OUTBOUND_ACCOUNT_IDS:allow}}, fetch: async (url, options) => {
    requests.push({url,options});
    if (offline) throw Error('timed out');
    return {ok:status===200,status,json:async()=>{if(invalidJson) throw Error('private');return response}};
  } });
  const guard=load('@/lib/instagram/delivery');
  const send=()=>load('@/lib/instagram/api').sendInstagramDm('creator',{id:'user'},'test','test-token');
  const run=()=>guard.withDeliveryLease({id:'job',locked_at:'lease',attempts:0,job_type:'auto_dm',payload:{triggerType:comment?'comment':'dm',instagramAccountId:'account',igAccountIgsid:'creator'}},send);
  return {run,send,requests,calls};
}

for(const [label,options] of Object.entries({
  disabled:{allow:''}, wrongAccount:{allow:'other'}, unavailable:{reservation:{error:{}}}, invalid:{reservation:{data:[]}},
  locked:{reservation:{data:{blocked:'hold'}}}, delayed:{reservation:{data:{wait:60}}},
})) test('transport blocks before network: '+label, async()=>{
  const f=transport(options);
  await assert.rejects(f.run());
  assert.equal(f.requests.length,0);
});
test('transport cannot send outside a worker',async()=>{
  const f=transport();
  await assert.rejects(f.send());
  assert.equal(f.requests.length,0);
});
for(const [label,options] of Object.entries({
  timeout:{offline:true}, malformed:{response:{}}, rejected:{status:400,response:{error:{code:368}}},
  throttled:{status:429,response:{error:{code:613}}}, server:{status:500,response:{error:{code:1}}},
})) test('unconfirmed delivery closes account without retry: '+label,async()=>{
  const f=transport(options);
  await assert.rejects(f.run());
  assert.equal(f.requests.length,1);
  assert.equal(f.calls[1].name,'finish_delivery');
  assert.equal(f.calls[1].args.p_accepted,false);
});
test('acknowledgement failure requires manual review',async()=>{
  const f=transport({ack:false});
  await assert.rejects(f.run(),/review/);
  assert.equal(f.requests.length,1);
});
test('successful request requires approval and explicit Meta message id',async()=>{
  const f=transport();
  assert.equal(await f.run(),'id');
  assert.equal(f.requests.length,1);
  assert.equal(f.calls[0].args.p_recipient.id,'user');
  assert.equal(f.calls[1].args.p_accepted,true);
  assert.equal(f.requests[0].url.includes('test-token'),false);
});
test('explicit link mode handles emoji and nested replies, excludes own comments',async()=>{
  const f=fixture({automation:{keywords:['*ANY_LINK*']}});
  const run=f.load('@/lib/automation/processWebhook').processWebhookPayload;
  const event=commentEvent('🔥');
  assert.equal(await run(event),1);
  const value=event.entry[0].changes[0].value;
  value.media.id='different-post';
  Object.assign(value,{id:'second',parent_id:'parent',text:null});
  assert.equal(await run(event),1);
  value.from.id='business';
  assert.equal(await run(event),0);
});
test('comment without explicit keyword is ignored',async()=>{
  const f=fixture({automation:{keywords:['*ANY*']}});
  const n=await f.load('@/lib/automation/processWebhook').processWebhookPayload(commentEvent('anything'));
  assert.equal(n,0);
});
function commentEvent(text) {
  return {object:'instagram',entry:[{id:'business',time:Math.floor(Date.now()/1000),
    changes:[{field:'comments',value:{id:'comment',from:{id:'audience'},media:{id:'post'},text}}]}]};
}
test('Armenian keyword, post priority, one job and no partial word match',async()=>{
  const f=fixture({automation:{keywords:['գին']}});
  f.db.tables.automations.push({...f.db.tables.automations[0],id:'target',post_id:'post'});
  const run=f.load('@/lib/automation/processWebhook').processWebhookPayload;
  assert.equal(await run(commentEvent('անգին')),0);
  assert.equal(await run(commentEvent('ԳԻՆ՞')),1);
  assert.equal(f.db.tables.job_queue[0].payload.automationId,'target');
});
test('comment link sends the URL directly for a new comment and ignores a replay',async()=>{
  const link='https://example.org/path?a=1&b=2';
  const f=fixture({automation:{keywords:['*ANY_LINK*'],dm_opening_message:link,
    dm_opening_message_button_title:null,dm_responses:[]}});
  f.db.tables.dm_sent_log=[{automation_id:f.payload.automationId,trigger_user_id:f.payload.triggerUserId,
    trigger_event_id:'earlier',sent_at:new Date().toISOString()}];
  const run=f.load('@/lib/automation/processJob').processAutoDmJob;
  await run(f.payload,1);
  await run(f.payload,1);
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0].args[1].commentId,'comment');
  assert.equal(f.sends[0].args[2],link);
});
test('production origin fallback ignores the request host and rejects invalid configuration',()=>{
  const env={VERCEL_ENV:'production',VERCEL_PROJECT_PRODUCTION_URL:'example.vercel.app'};
  const {getAppUrl}=sourceLoader({zod:require('zod')},{process:{env},URL})('@/lib/env');
  assert.equal(getAppUrl({url:'https://untrusted.example/path'}),'https://example.vercel.app');
  env.NEXT_PUBLIC_APP_URL='http://example.org/path';
  assert.throws(()=>getAppUrl());
  env.NEXT_PUBLIC_APP_URL='https://custom.example/';
  assert.equal(getAppUrl(),'https://custom.example');
});
test('no public reply or unsolicited second DM after comment',async()=>{
  const f=fixture({automation:{dm_opening_message_button_title:'',comment_reply_options:['hello'],dm_responses:pair}});
  await f.load('@/lib/automation/processJob').processAutoDmJob(f.payload,1);
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0].args[1].commentId,'comment');
});
test('direct DM with opening off sends the complete sequence',async()=>{
  const f=fixture({payload:{triggerType:'dm'},automation:{dm_opening_message_enabled:false,dm_responses:pair}});
  await f.load('@/lib/automation/processJob').processAutoDmJob(f.payload,1);
  assert.deepEqual(f.sends.map(x=>x.args[2]),['First','Second']);
});
for (const owner of ['owner','other']) test('emergency stop scoped to '+owner,async()=>{
  const db=memoryDb({instagram_accounts:[{id:'test',user_id:'owner',delivery_since:'enabled'}]});
  const load=sourceLoader({
    '@/lib/auth': { getAuthenticatedUser: async()=>({id:owner}) },
    '@/lib/supabase/service': { createServiceClient:()=>db },
  },{URL,Response});
  const res=await load('@/app/api/queue-summary/route').POST(new Request('http://localhost/',{
    method:'POST',headers:{Authorization:'Bearer test'},body:JSON.stringify({accountId:'test',action:'stop'}),
  }));
  assert.equal(res.status,owner==='owner'?200:404);
  assert.equal(db.tables.instagram_accounts[0].delivery_since,owner==='owner'?null:'enabled');
});

for (const [name, triggerType, eventId, reason] of [
  ['replayed DM', 'dm', 'original', 'Duplicate event'],
  ['new DM from same user', 'dm', 'second', 'User already received this automation'],
  ['second comment under same post', 'comment', 'second', 'User already received this automation'],
]) test('legacy once-per-user rule: ' + name, async () => {
  const f = fixture({
    payload: {triggerType, triggerEventId:eventId, messageText:'link'},
    automation: {type:triggerType === 'dm' ? 'dm_reply' : 'comment_dm'},
  });
  f.db.tables.dm_sent_log = [{
    automation_id:f.payload.automationId, trigger_user_id:f.payload.triggerUserId,
    trigger_event_id:'original', sent_at:new Date(Date.now()-48*3600000).toISOString(),
  }];
  await f.load('@/lib/automation/processJob').processAutoDmJob(f.payload, 1);
  assert.equal(f.sends.length, 0);
  assert.equal(f.db.tables.dm_sent_log.length, 1);
  assert.equal(f.db.tables.dm_jobs.at(-1).error_message, reason);
});

test('debug GET and DELETE stay scoped to each owner and exclude legacy rows', async () => {
  const rows = ['a','b',null].map(id => ({instagram_account_id:id}));
  let owner = 'a';
  const db = {from(table) {
    if (table === 'instagram_accounts') return {select:()=>({eq:(key,value)=>{
      assert.equal(key,'user_id');
      return {data:value ? [{id:value}] : []};
    }})};
    assert.equal(table,'debug_events');
    const scoped = (key,ids) => {
      assert.equal(key,'instagram_account_id');
      return rows.filter(row=>ids.includes(row[key]));
    };
    return {
      select:()=>({in:(...args)=>({order:()=>({limit:()=>({data:scoped(...args)})})})}),
      delete:()=>({in:(...args)=>{
        for (const row of scoped(...args)) rows.splice(rows.indexOf(row),1);
        return {error:null};
      }}),
    };
  }};
  const env = {NEXT_PUBLIC_DEBUG:'true'};
  const api = sourceLoader({
    '@/lib/auth':{getAuthenticatedUser:async()=>({id:owner})},
    '@/lib/supabase/service':{createServiceClient:()=>db},
  },{Response,process:{env}})('@/app/api/debug/events/route');
  for (owner of ['a','b']) {
    assert.deepEqual((await (await api.GET()).json()).events,[{instagram_account_id:owner}]);
    assert.equal((await api.DELETE()).status,200);
    assert.equal((await (await api.GET()).json()).events.length,0);
  }
  assert.deepEqual(rows,[{instagram_account_id:null}]);
  env.NEXT_PUBLIC_DEBUG='false';
  assert.equal((await api.GET()).status,404);
  assert.equal((await api.DELETE()).status,404);
});

test('debug logger stores numeric diagnostics without free text or personal metadata', () => {
  const rows=[];
  const logs=sourceLoader({
    '@/lib/supabase/service':{createServiceClient:()=>({from:()=>({insert:row=>{rows.push(row);return {};}})})},
  },{process:{env:{NEXT_PUBLIC_DEBUG:'true'}}})('@/lib/debugLog');
  for (const log of [logs.debugLog, logs.accountDebugLog('a')]) {
    log('worker','info','job_started','ok','private text',{attempt:2,username:'private',ageSeconds:'private'});
  }
  assert.equal(rows.length,1);
  assert.equal(rows[0].instagram_account_id,'a');
  assert.equal(rows[0].metadata.attempt,2);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('webhook checks the original signed bytes before persistence', async () => {
  const {createHmac}=require('node:crypto');
  const body=JSON.stringify({object:'instagram',entry:[],text:'Բարև'});
  const signature='sha256='+createHmac('sha256','fixture').update(body).digest('hex');
  let stored=0;
  const api=sourceLoader({
    'next/server':{after(){}},
    '@/lib/settings':{getMetaSettings:async()=>({metaAppSecret:'fixture',webhookVerifyToken:'verify'})},
    '@/lib/automation/inbox':{persistWebhook:async()=>{stored++;return 'receipt'}},
    '@/lib/automation/engine':{},'@/lib/logger':{createLogger:()=>({warn(){}})},
    '@/lib/debugLog':{debugLog(){}},
  },{Response,Buffer,URL})('@/app/api/webhook/route');
  const post=(text,sig)=>api.POST(new Request('http://localhost/',{
    method:'POST',body:text,headers:sig?{'x-hub-signature-256':sig}:{},
  }));
  assert.equal((await post(body)).status,403);
  assert.equal((await post(body+' ',signature)).status,403);
  assert.equal(stored,0);
  assert.equal((await post(body,signature)).status,200);
  assert.equal(stored,1);
  const verify=token=>api.GET(new Request('http://localhost/?hub.mode=subscribe&hub.challenge=123&hub.verify_token='+token));
  assert.equal((await verify('other')).status,403);
  assert.equal(await (await verify('verify')).text(),'123');
});

test('cron ignores credentials in URLs',async()=>{
  const api=sourceLoader({
    '@/lib/automation/inbox':{},'@/lib/automation/engine':{},
    '@/lib/supabase/service':{},'@/lib/instagram/oauth':{},
    '@/lib/env':{getEnv:()=>({CRON_SECRET:'fixture'})},
    '@/lib/logger':{createLogger:()=>({})},'@/lib/debugLog':{},
  },{Response,Buffer})('@/app/api/cron/process-jobs/route');
  assert.equal((await api.GET(new Request('http://localhost/?secret=fixture'))).status,401);
});

test('setup returns no verification secret to a non-admin',async()=>{
  const api=sourceLoader({
    zod:require('zod'),
    '@/lib/auth':{getAuthenticatedUser:async()=>({id:'user'})},
    '@/lib/supabase/service':{createServiceClient:()=>memoryDb({app_settings:[{id:1,webhook_verify_token:'private'}]})},
    '@/lib/settings':{getMetaSettings:async()=>({metaAppId:'123'})},
    '@/lib/env':{getAppUrl:()=> 'https://example.org'},
  },{Response,Buffer})('@/app/api/setup/route');
  const result=await (await api.GET()).json();
  assert.equal(result.configured,true);
  assert.equal(result.webhookVerifyToken,null);
  assert.equal((await api.POST()).status,403);
});

for (const [label, offset, snapshot, expected] of [
  ['1ms before deadline even if processed later',-1,60,0],
  ['exact boundary',0,60,1],
  ['after deadline',1,60,1],
  ['legacy queued request',1,undefined,0],
  ['rule changed since enqueue',1,15,0],
]) test('DM cooldown: '+label, async()=>{
  const previous=Date.now()-7200000;
  const f=fixture({
    automation:{type:'dm_reply',dm_cooldown_minutes:60,dm_opening_message_enabled:false},
    payload:{triggerType:'dm',triggerEventId:'fresh',triggerTimestamp:previous+3600000+offset,dmCooldownMinutes:snapshot},
  });
  f.db.tables.dm_sent_log=[previous-86400000,previous].map((ms,i)=>({
    automation_id:'automation',trigger_user_id:'audience',trigger_event_id:'old'+i,sent_at:new Date(ms).toISOString(),
  }));
  await f.load('@/lib/automation/processJob').processAutoDmJob(f.payload,1);
  assert.equal(f.sends.length,expected);
  assert.equal(f.db.tables.dm_sent_log.length,2+expected);
});

for (const [label,age,attempts,status,reason] of [
  ['temporary lookup',0,0,'pending','Temporary preflight failure'],
  ['budget exhausted',0,2,'failed','Preflight retries exhausted'],
  ['delay crosses deadline',86400000-4000,0,'failed','Window expired'],
  ['exact 24 hour boundary',86400000,0,'failed','Window expired'],
]) test('retry policy: '+label,async()=>{
  const f=fixture({payload:{triggerTimestamp:Date.now()-age},
    failure:table=>table==='dm_sent_log'?{message:'sensitive error'}:null});
  const job=leased(f,attempts);
  f.db.rpc=async()=>({data:[job]});
  const start=Date.now();
  const stats=await f.load('@/lib/automation/engine').processDueJobs(1);
  assert.equal(job.status,status);
  assert.equal(job.last_error,reason);
  assert.equal(f.sends.length,0);
  assert.equal(stats.rescheduled,status==='pending'?1:0);
  if(status==='pending') assert.ok(Date.parse(job.run_after)>=start+15000);
});

test('unexpected failure stops immediately without storing private details',async()=>{
  const f=fixture({failure:table=>{if(table==='dm_sent_log')throw Error('sensitive');}});
  const job=leased(f);
  f.db.rpc=async()=>({data:[job]});
  await f.load('@/lib/automation/engine').processDueJobs(1);
  assert.equal(job.status,'failed');
  assert.equal(job.last_error,'Unexpected worker failure');
});

for(const [status,code,reason] of [
  [400,368,'Policy restriction'],[403,10,'Permission denied'],[400,190,'Credential rejected'],
  [429,613,'Provider rate limit'],[400,100,'Invalid message parameters'],[500,100,'Unknown delivery outcome'],
]) test('outbound review classification: '+reason,async()=>{
  const f=transport({status,response:{error:{code,message:'sensitive'}}});
  await assert.rejects(f.run(),new RegExp(reason));
  assert.equal(f.requests.length,1);
  assert.ok(f.calls[1].args.p_reason.startsWith(reason));
  assert.ok(!f.calls[1].args.p_reason.includes('sensitive'));
});

test('manual recovery uses the authenticated owner and respects rejected recovery',async()=>{
  const accountId='11111111-1111-4111-8111-111111111111',jobId='22222222-2222-4222-8222-222222222222';
  let calls=0;
  const api=sourceLoader({
    '@/lib/auth':{getAuthenticatedUser:async()=>({id:'actual-owner'})},
    '@/lib/supabase/service':{createServiceClient:()=>({rpc:async(name,args)=>{
      calls++; assert.equal(name,'recover_queue_job');assert.equal(args.p_owner,'actual-owner');
      assert.equal(args.p_job,jobId);assert.equal(args.p_account,accountId);
      return {data:calls===1};
    }})},
  },{Response,URL,process:{env:{OUTBOUND_ACCOUNT_IDS:accountId}}})('@/app/api/queue-summary/route');
  const recover=id=>api.POST(new Request('https://example.org/api/queue-summary',{method:'POST',
    headers:{authorization:'Bearer test'},body:JSON.stringify({accountId:id,action:'recover',jobId,owner:'other'})}));
  assert.equal((await recover(jobId)).status,409);
  assert.equal((await recover(accountId)).status,200);
  assert.equal((await recover(accountId)).status,409);
  assert.equal(calls,2);
});

test('a follow-up cannot wait beyond its shorter session window',async()=>{
  const f=fixture({follow:true,payload:{sessionExpiresAtMs:Date.now()+3000},
    failure:table=>table==='automation_sessions'?{message:'offline'}:null});
  const job=leased(f);job.job_type='follow_up';
  f.db.rpc=async()=>({data:[job]});
  await f.load('@/lib/automation/engine').processDueJobs(1);
  assert.equal(job.status,'failed');
  assert.equal(job.last_error,'Window expired');
  assert.equal(f.sends.length,0);
});

test('review panel renders a recovery button only for eligible jobs on an enabled account',()=>{
  const {renderToStaticMarkup}=require('react-dom/server');
  const react=require('react');
  const code=ts.transpileModule(fs.readFileSync('src/components/dashboard/QueueStatus.tsx','utf8'),{
    compilerOptions:{jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
  }).outputText;
  const item={id:'test-job',at:new Date().toISOString(),reason:'Preflight retries exhausted',eligible:true};
  const data={hold:null,review:{expired:2,items:[item]}};
  const out={};
  const mocks={'react/jsx-runtime':require('react/jsx-runtime'),'@/lib/api/client':{},
    '@tanstack/react-query':{useQuery:()=>({data}),useMutation:()=>({})}};
  new Function('exports','require',code)(out,k=>mocks[k]);
  const render=()=>renderToStaticMarkup(react.createElement(out.QueueStatus,{accountId:'test'}));
  assert.match(render(),/Retry checks/);
  data.hold='Manual review required';
  assert.doesNotMatch(render(),/Retry checks/);
  data.hold=null;item.eligible=false;item.reason='Unknown delivery outcome';
  assert.doesNotMatch(render(),/Retry checks/);
  assert.match(render(),/Unknown delivery outcome/);
});

test('inbox commands match complete phrases in Armenian, Russian and English',()=>{
  const {inboxCommand}=fixture().load('@/lib/automation/processWebhook');
  for (const text of [' STOP! ','ԴԱԴԱՐ','Այլևս մի գրեք։','այլեւս մի գրեք','СТОП','unsubscribe'])
    assert.equal(inboxCommand(text),'stop',text);
  for (const text of ['Օպերատոր','Оператор','Human']) assert.equal(inboxCommand(text),'human');
  assert.equal(inboxCommand('nonstop service'),'message');
});

test('a held account records STOP without queueing anything',async()=>{
  const f=fixture();
  f.db.tables.instagram_accounts[0].delivery_hold='manual';
  let calls=0;
  f.db.rpc=async(n,args)=>{
    calls++;assert.equal(n,'inbox_record');assert.equal(args.p_command,'stop');
    assert.equal(args.p_account,'account');return {data:false};
  };
  const result=await f.load('@/lib/automation/processWebhook').processWebhookPayload({
    object:'instagram',entry:[{id:'business',messaging:[{timestamp:Date.now(),sender:{id:'visitor'},
      recipient:{id:'business'},message:{text:'Դադար',mid:'mid1'}}]}]});
  assert.equal(calls,1);assert.equal(result,0);
});

test('inbox separates echoes, operator requests and allowed matching DMs',async()=>{
  const f=fixture({automation:{type:'dm_reply'}});
  const rows=[];
  f.db.rpc=async(n,args)=>{
    if(n==='inbox_record'){rows.push(args);return {data:args.p_command==='message'&&args.p_direction==='incoming'};}
    return {data:true};
  };
  const msg=(id,text,echo=false)=>({timestamp:Date.now(),sender:{id:echo?'business':id},
    recipient:{id:echo?id:'business'},message:{mid:id,text,is_echo:echo}});
  const count=await f.load('@/lib/automation/processWebhook').processWebhookPayload({
    object:'instagram',entry:[{id:'business',messaging:[msg('one','link',true),msg('two','օպերատոր'),msg('three','link')]}]});
  assert.equal(count,1);
  assert.equal(rows[0].p_direction,'outgoing');assert.equal(rows[0].p_audience,'one');
  assert.equal(rows[1].p_command,'human');
  assert.equal(f.db.tables.job_queue[0].payload.triggerUserId,'three');
});

test('inbox API refuses disabled replies and never trusts a supplied owner',async()=>{
  const id='11111111-1111-4111-8111-111111111111', thread='22222222-2222-4222-8222-222222222222';
  let count=0;
  const api=sourceLoader({
    zod:require('zod'),'@/lib/auth':{getAuthenticatedUser:async()=>({id:'actual'})},
    '@/lib/supabase/service':{createServiceClient:()=>({rpc:async(name,args)=>{
      assert.equal(name,'inbox_action');assert.equal(args.p_owner,'actual');count++;return {data:true};
    }})},
  },{Response,URL,process:{env:{OUTBOUND_ACCOUNT_IDS:id}}})('@/app/api/inbox/route');
  const send=accountId=>api.POST(new Request('https://example.org/api/inbox',{method:'POST',
    headers:{authorization:'Bearer test'},body:JSON.stringify({accountId,owner:'other',threadId:thread,requestId:id,action:'reply',text:'hello'})}));
  assert.equal((await send(thread)).status,409);
  assert.equal((await send(id)).status,200);assert.equal(count,1);
});

test('operator job uses the controlled DM transport with the correct visitor',async()=>{
  const f=fixture({payload:{triggerType:'operator',messageText:'Hello',triggerUserId:'visitor'}});
  const job=leased(f);job.job_type='operator';
  f.db.rpc=async()=>({data:[job]});
  const result=await f.load('@/lib/automation/engine').processDueJobs(1);
  assert.equal(result.done,1);assert.equal(f.sends.length,1);
  assert.equal(f.sends[0].args[1].id,'visitor');assert.equal(f.sends[0].args[2],'Hello');
});

test('Inbox renders contact tags, filtered state and unavailable sending account',()=>{
  const {renderToStaticMarkup}=require('react-dom/server');
  const react=require('react');
  const code=ts.transpileModule(fs.readFileSync('src/app/(main)/inbox/page.tsx','utf8'),{
    compilerOptions:{jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
  }).outputText;
  const t={id:'thread',audience:'visitor',last_at:new Date().toISOString(),last_inbound:new Date().toISOString(),
    human:false,stopped:false,pause_until:null,tags:['Lead'],profile:{username:'fixture',total_triggers:1}};
  const list={enabled:false,since:'2020-01-01',threads:[t]};
  const mocks={'react/jsx-runtime':require('react/jsx-runtime'),react:{...react,useState:value=>react.useState(value===''?'':value)},
    'lucide-react':require('lucide-react'),'@/lib/api/client':{},
    '@/hooks/useActiveAccount':{useActiveAccount:()=>({accountId:'account',accounts:[]})},
    '@tanstack/react-query':{useQuery:()=>({data:list}),useMutation:()=>({})}};
  const out={};
  new Function('exports','require',code+'\nexports.ThreadView=Conversation;')(out,k=>mocks[k]);
  const html=renderToStaticMarkup(react.createElement(out.default));
  assert.match(html,/@fixture/);assert.match(html,/Lead/);
  mocks['@tanstack/react-query'].useQuery=()=>({data:{messages:[]},isSuccess:true});
  const render=()=>renderToStaticMarkup(react.createElement(out.ThreadView,{accountId:'account',t,enabled:list.enabled,since:list.since}));
  assert.match(render(),/Account sending disabled/);
  list.enabled=true;t.stopped=true;
  assert.match(render(),/Contact opted out/);
  assert.doesNotMatch(render(),/Resume bot/);
  assert.match(render(),/<textarea[^>]*disabled/);
  t.stopped=false;t.human=true;
  assert.match(render(),/Resume bot/);
  assert.doesNotMatch(render(),/<textarea[^>]*disabled/);
});

test('inbox rejects an unowned account before loading any history',async()=>{
  const db=memoryDb({instagram_accounts:[{id:'11111111-1111-4111-8111-111111111111',user_id:'owner'}]});
  const api=sourceLoader({
    zod:require('zod'),'@/lib/auth':{getAuthenticatedUser:async()=>({id:'other'})},
    '@/lib/supabase/service':{createServiceClient:()=>db},
  },{Response,URL})('@/app/api/inbox/route');
  const response=await api.GET(new Request('https://example.org/api/inbox?accountId=11111111-1111-4111-8111-111111111111&threadId=22222222-2222-4222-8222-222222222222'));
  assert.equal(response.status,404);
  assert.deepEqual(db.operations.map(x=>x.table),['instagram_accounts']);
});

const flow=sourceLoader({zod:require('zod')},{URL})('@/lib/automation/flow');
const practice=()=>flow.starter('dm_reply',['Գին'],'Hi {username}!');
const scenario={input:'ԳԻՆ',username:'alex',follows:'yes',age:0,clicked:[],reply:false};
test('flow preview matches Armenian, personalizes and takes distinct follower branches',()=>{
  assert.equal(flow.simulate(practice(),scenario)[2].body,'Hi @alex!');
  assert.equal(flow.simulate(practice(),{...scenario,follows:'no'}).at(-1).body,'Transfer to operator');
  assert.match(flow.simulate(practice(),{...scenario,follows:'unknown'}).at(-1).body,/unavailable/);
  assert.match(flow.simulate(practice(),{...scenario,input:'անգին'})[0].body,/No matching/);
  assert.match(flow.simulate(practice(),{...scenario,input:'STOP'})[0].body,/Stopped/);
});
for(const [label,modify] of [
  ['loop',g=>g.nodes[2].next='check'],
  ['orphan',g=>g.nodes.push(flow.makeBlock('end','extra',1,1))],
  ['duplicate',g=>g.nodes.push(g.nodes[1])],
  ['unconnected branch',g=>delete g.nodes[1].no],
  ['wildcard',g=>g.nodes[0].text='*ANY*'],
  ['invalid link',g=>g.nodes[1].kind='link'],
  ['unknown edge',g=>g.nodes[1].yes='missing'],
])test('draft validation rejects '+label,()=>{
  const g=practice();modify(g);assert.equal(flow.graphSchema.safeParse(g).success,false);
});
test('simulated click takes the yes branch without extending the response window',()=>{
  const g=practice();
  Object.assign(g.nodes[1],{kind:'link',url:'https://example.org',minutes:30});
  assert.equal(flow.simulate(g,scenario).at(-1).body,'Transfer to operator');
  assert.equal(flow.simulate(g,{...scenario,clicked:['check'],age:1410}).at(-1).body,'Window closed. No send.');
  assert.equal(flow.simulate(g,{...scenario,clicked:['check'],age:1409}).at(-1).body,'End');
});
test('a second private message requires interaction and respects smart delay',()=>{
  const g=practice();g.channel='comment_dm';g.nodes[2].next='wait';
  g.nodes.push({...flow.makeBlock('delay','wait',1,1),minutes:1440,next:'second'},
    {...flow.makeBlock('message','second',2,2),text:'Next',next:'end'});
  assert.match(flow.simulate(g,scenario).at(-1).body,/Waiting for/);
  assert.match(flow.simulate(g,{...scenario,reply:true}).at(-1).body,/Window closed/);
});
test('draft save rejects invalid graphs before DB and preserves optimistic version conflicts',async()=>{
  let calls=0;
  const api=sourceLoader({
    zod:require('zod'),'@/lib/auth':{getAuthenticatedUser:async()=>({id:'actual'})},
    '@/lib/supabase/service':{createServiceClient:()=>({rpc:async(name,args)=>{
      assert.equal(name,'save_flow_version');assert.equal(args.p_owner,'actual');calls++;return {data:0};
    }})},
  },{Response,URL})('@/app/api/flows/route');
  const id='11111111-1111-4111-8111-111111111111';
  const post=graph=>api.POST(new Request('https://example.org/api/flows',{method:'POST',headers:{authorization:'Bearer test'},
    body:JSON.stringify({accountId:id,ruleId:id,base:0,graph,owner:'other'})}));
  assert.equal((await post({})).status,400);
  assert.equal((await post(practice())).status,409);
  assert.equal(calls,1);
});

const trackingEnv={LINK_TRACKING_HOSTS:'example.org',NEXT_PUBLIC_APP_URL:'https://inbox.example.org'};
test('button tracking is opt-in, preserves the target and excludes unapproved hosts',()=>{
  const globals={URL,process:{env:trackingEnv}};
  const tracker=sourceLoader({},globals)('@/lib/automation/tracking');
  const body=JSON.stringify({message:{attachment:{payload:{elements:[{buttons:[
    {type:'web_url',url:'https://example.org/story?x=1#here'},
    {type:'web_url',url:'https://www.instagram.com/profile'},
    {type:'postback',payload:'reply'},
  ]}]}}}});
  assert.equal(sourceLoader()('@/lib/automation/tracking').prepareButtons(body).body,body);
  const prepared=tracker.prepareButtons(body);
  assert.equal(prepared.links.length,1);
  assert.equal(prepared.links[0].destination,'https://example.org/story?x=1#here');
  assert.ok(prepared.body.includes('https://inbox.example.org/api/l/'+prepared.links[0].token));
  assert.ok(prepared.body.includes('instagram.com/profile'));
  for(const url of ['https://example.org.bad.net','http://example.org','https://example.org:8888','https://user@example.org','https://example.org/api/l/x'])
    assert.equal(tracker.destination(url),null);
});
test('redirect ignores supplied targets, skips previews and does not leak referrer',async()=>{
  let opens=0;
  const token='11111111-1111-4111-8111-111111111111';
  const db=memoryDb({message_links:[{token,destination:'https://example.org/story'}]});
  db.rpc=async(name,args)=>{assert.equal(name,'record_link_open');assert.equal(args.p_token,token);opens++;return {};};
  const api=sourceLoader({'@/lib/supabase/service':{createServiceClient:()=>db}},
    {URL,Response,process:{env:trackingEnv}})('@/app/api/l/[token]/route');
  for(const [method,agent,purpose] of [['HEAD','Chrome',''],['GET','facebookexternalhit',''],['GET','Chrome','prefetch'],['GET','Chrome','']]){
    const res=await api[method](new Request('https://inbox.example.org/api/l/'+token+'?url=https://other.example',{
      method,headers:{'user-agent':agent,purpose}}),{params:Promise.resolve({token})});
    assert.equal(res.status,302);assert.equal(res.headers.get('location'),'https://example.org/story');
    assert.equal(res.headers.get('referrer-policy'),'no-referrer');
  }
  assert.equal(opens,1);
});

test('tracking uses one delivery reservation and sends only the opaque button URL',async()=>{
  const calls=[],requests=[];
  const env={...trackingEnv,OUTBOUND_ACCOUNT_IDS:'account'};
  const load=sourceLoader({
    '@/lib/supabase/service':{createServiceClient:()=>({rpc:async(name,args)=>{
      calls.push({name,args});return {data:name==='reserve_link_delivery'?{ticket:'ticket'}:true};
    }})},
  },{URL,process:{env},fetch:async(url,opts)=>{requests.push(JSON.parse(opts.body));return {ok:true,json:async()=>({message_id:'m'})};}});
  const guard=load('@/lib/instagram/delivery');
  await guard.withDeliveryLease({id:'job',job_type:'auto_dm',locked_at:'time',payload:{instagramAccountId:'account',igAccountIgsid:'creator',triggerUserId:'user'}},
    ()=>guard.guardedMessage('creator','fixture','https://example.invalid/messages',JSON.stringify({
      recipient:{id:'user'},message:{attachment:{payload:{buttons:[{type:'web_url',url:'https://example.org/story'}]}}}
    })));
  assert.equal(calls[0].name,'reserve_link_delivery');
  assert.equal(calls[0].args.p_links[0].destination,'https://example.org/story');
  assert.equal(requests.length,1);
  assert.equal(requests[0].message.attachment.payload.buttons[0].url,trackingEnv.NEXT_PUBLIC_APP_URL+'/api/l/'+calls[0].args.p_links[0].token);
  assert.equal(calls[1].name,'finish_delivery');
});

test('reminder uses the guarded text transport and never repeats an uncertain POST',async()=>{
  const calls=[], requests=[];
  const account={select(){return this},eq(){return this},async maybeSingle(){return {data:{access_token_encrypted:'fixture'}}}};
  const load=sourceLoader({
    '@/lib/env':{getEnv:()=>({})}, '@/lib/crypto':{decrypt:()=> 'fake'},
    '@/lib/logger':{createLogger:()=>({})}, '@/lib/debugLog':{debugLog(){}},
    '@/lib/supabase/service':{createServiceClient:()=>({from:()=>account,rpc:async(name,args)=>{
      calls.push({name,args});
      return {data:name==='reserve_delivery'?{ticket:'ticket'}:true};
    }})},
  },{process:{env:{OUTBOUND_ACCOUNT_IDS:'account'}},fetch:async(url,opts)=>{
    requests.push(JSON.parse(opts.body));throw Error('timeout');
  }});
  const job={id:'job',job_type:'link_reminder',locked_at:'lease',payload:{
    instagramAccountId:'account',igAccountIgsid:'creator',triggerUserId:'user',messageText:'fixture'}};
  const guard=load('@/lib/instagram/delivery');
  await assert.rejects(guard.withDeliveryLease(job,()=>load('@/lib/automation/operator').sendQueuedText(job)),/Unknown delivery outcome/);
  assert.equal(requests.length,1);
  assert.equal(requests[0].message.text,'fixture');
  assert.deepEqual(calls.map(x=>x.name),['reserve_delivery','finish_delivery']);
  assert.equal(calls[1].args.p_accepted,false);
});

for (const [rule, attachment, text, expected] of [
  ['story_mention','story_mention',undefined,1],
  ['story_mention','story_mention','link',1],
  ['dm_reply','story_mention','link',0],
  ['story_reply','story_mention','link',0],
  ['story_mention','share','link',0],
  ['share_to_story','ig_post','link',0],
  ['follow','image','link',0],
]) test('Instagram event isolation '+[rule,attachment,text??'no text'].join(' '),async()=>{
  const f=fixture({automation:{type:rule,keywords:rule==='story_mention'?null:['link']}});
  const count=await f.load('@/lib/automation/processWebhook').processWebhookPayload({
    object:'instagram',entry:[{id:'business',messaging:[{timestamp:Date.now(),sender:{id:'audience'},
      recipient:{id:'business'},message:{mid:'event',text,attachments:[{type:attachment,payload:{url:'https://example.invalid/media'}}]}}]}]});
  assert.equal(count,expected);
  if(expected){
    const p=f.db.tables.job_queue[0].payload;
    assert.equal(p.triggerEventId,'event');
    assert.equal(p.triggerType,'dm');
    assert.ok(!JSON.stringify(p).includes('example.invalid'));
    await f.load('@/lib/automation/processJob').processAutoDmJob(p,1);
    assert.equal(f.sends.length,1);
  }
});

test('subscription status never attributes the first of several apps to this account',async()=>{
  const load=sourceLoader({
    '@/lib/logger':{createLogger:()=>({})}, '@/lib/debugLog':{debugLog(){}},
    '@/lib/instagram/delivery':{},
  },{fetch:async()=>({ok:true,text:async()=>JSON.stringify({data:[
    {subscribed_fields:['follow','share_to_story']},{subscribed_fields:['messages']}]})})});
  const status=await load('@/lib/instagram/api').getSubscribedFields('test','fixture');
  assert.equal(status.ok,false);
  assert.equal(status.fields.length,0);
});

test('public reply never includes the private link or comment text',async()=>{
  const sent=[];
  const guard=sourceLoader({'@/lib/supabase/service':{createServiceClient:()=>({rpc:async()=>({data:true})})}},
    {fetch:async(url,init)=>{sent.push(JSON.parse(init.body));return {ok:true,json:async()=>({id:'1'})}}})('@/lib/instagram/delivery');
  const job={id:'job',job_type:'auto_dm',locked_at:'lease',payload:{instagramAccountId:'account',triggerEventId:'123',commentText:'https://example.org'}};
  for(const value of ['https://example.org','www.example.org','example․org','❤️','Ուղարկեցի անձնական նամակով 📩']){
    await guard.withDeliveryLease(job,()=>guard.replyAfterDm('123','fixture',value));
  }
  assert.deepEqual(sent,[{message:'❤️'},{message:'Ուղարկեցի անձնական նամակով 📩'}]);
});

test('Any comment creates separate reveal sessions on different reels',async()=>{
  const f=fixture({automation:{keywords:['*ANY_LINK*'],ask_to_follow_enabled:true}});
  const run=f.load('@/lib/automation/processJob').processAutoDmJob;
  for(const id of ['a','b']) await run({...f.payload,postId:id,triggerEventId:id},1);
  assert.equal(f.sends.length,2);
  assert.deepEqual(f.db.tables.automation_sessions.map(s=>s.source_comment_id),['a','b']);
  assert.equal(f.sends[0].args[4].title,'Send me the link');
});
test('Any comment allows cards after a tap and immediate text without a tap',()=>{
  const {commentFlowError:validate}=sourceLoader()('@/lib/automation/commentLink');
  const cards=[{type:'card',cardTitle:'Next',content:'',cardButtons:[{title:'Open',link:'https://example.org'}]}];
  assert.equal(validate(true,'Hi','Show',true,cards),null);
  assert.ok(validate(false,'',null,false,cards));
  assert.ok(validate(true,'Hi','',true,cards));
  assert.equal(validate(false,'',null,false,[{type:'text',content:'Hi'}]),null);
  assert.equal(validate(true,'Hello',null,false,[]),null);
});

test('English public reply presets and contractions pass without allowing URLs',()=>{
  const {PUBLIC_REPLIES,validPublicReply}=sourceLoader()('@/lib/automation/commentLink');
  for(const text of [...PUBLIC_REPLIES,"I've sent you a DM!"]) assert.ok(validPublicReply(text),text);
  for(const text of ['Check https://example.org','example.com','@account']) assert.equal(validPublicReply(text),false);
});

test('only explicit comment rate-limit rejections release a ticket for a bounded retry',async()=>{
  const f=transport({comment:true,status:429,response:{error:{code:613}}});
  await assert.rejects(f.run(),e=>e.rejected && e.retryAfterMs>=120000);
  assert.equal(f.calls[1].name,'defer_rejected_comment');
  assert.equal(f.requests.length,1);
  for(const options of [{offline:true},{status:429,response:{error:{code:368}}},{status:500,response:{error:{code:613}}}]){
    const blocked=transport({comment:true,...options});
    await assert.rejects(blocked.run());
    assert.equal(blocked.calls[1].name,'finish_delivery');
    assert.equal(blocked.calls[1].args.p_accepted,false);
  }
});

test('same user and post share a queue key across distinct comments, old events do not claim it',async()=>{
  const f=fixture({automation:{keywords:['*ANY_LINK*']}});
  const run=f.load('@/lib/automation/processWebhook').processWebhookPayload;
  const e=commentEvent('🔥'),v=e.entry[0].changes[0].value;
  f.db.tables.instagram_accounts[0].delivery_since=new Date(Date.now()-60000).toISOString();
  v.timestamp=e.entry[0].time-3600;
  assert.equal(await run(e),0);
  delete v.timestamp;
  await run(e); v.id='second'; await run(e);
  const [first,second]=f.db.tables.job_queue;
  assert.equal(first.dedupe_key,second.dedupe_key);
  assert.notEqual(first.payload.triggerEventId,second.payload.triggerEventId);
});
test('reply pools trim duplicates and never issue two posts after a rejected candidate',async()=>{
  let claims=0,posts=0;
  const load=sourceLoader({'@/lib/supabase/service':{createServiceClient:()=>({rpc:async()=>({data:++claims===2})})}},
    {fetch:async()=>{posts++;return {ok:true,json:async()=>({id:'1'})}}});
  const {replyOptions,PUBLIC_REPLIES}=load('@/lib/automation/commentLink');
  assert.equal(replyOptions(' OK\nOK\n  ').length,1);
  const guard=load('@/lib/instagram/delivery');
  await guard.withDeliveryLease({id:'job',job_type:'auto_dm',locked_at:'time',payload:{instagramAccountId:'account',triggerEventId:'123'}},
    ()=>guard.replyAfterDm('123','fixture',PUBLIC_REPLIES));
  assert.equal(posts,1);assert.equal(claims,2);
});

test('lost acknowledgement never replays A or strands B', async()=>{
  const done=[], jobs=['a','b'].map(id=>({id,job_type:'auto_dm',payload:{triggerTimestamp:Date.now()}}));
  const load=sourceLoader({
    '@/lib/logger':{createLogger:()=>({info(){},error(){}})},
    '@/lib/automation/queue':{claimDueJobs:async()=>jobs.splice(0,1),markJobDone:async job=>{
      if(job.id==='a')throw Error('stale');done.push(job.id);
    }},
    '@/lib/automation/processJob':{processAutoDmJob:async()=>{}}
  });
  const stats=await load('@/lib/automation/engine').processDueJobs(5);
  assert.deepEqual(done,['b']);assert.equal(stats.interrupted,1);assert.equal(stats.done,1);
});

test('failed comment retains receipt while later comment is queued',async()=>{
  let writes=0;
  const f=fixture({failure:table=>table==='job_queue' && ++writes===1?{message:'offline'}:null});
  const changes=['a','b'].map(id=>({field:'comments',value:{id,from:{id},media:{id:'post'},text:'link'}}));
  const inbox=f.load('@/lib/automation/inbox');
  const id=await inbox.persistWebhook({object:'instagram',entry:[{id:'business',time:Math.floor(Date.now()/1000),changes:[null,...changes]}]});
  f.db.rpc=async()=>({data:f.db.tables.webhook_inbox});
  const result=await inbox.drainInbox(id);
  assert.equal(result.failed,1);assert.equal(result.processed,0);
  assert.equal(f.db.tables.job_queue[0].payload.triggerEventId,'b');
});

test('missing diagnostics is not reported as healthy; channels default off',()=>{
  const ops=sourceLoader()('@/lib/ops');
  assert.equal(ops.channels().ai,false);assert.equal(ops.channels().telegram,false);
  const s={health:null,heartbeat:181,totals:{latest:null}};
  assert.equal(ops.problems(s).length,3);
});

test('global diagnostics require setup administrator',async()=>{
  const api=sourceLoader({'@/lib/auth':{getAuthenticatedUser:async()=>({id:'other'})}},{Response})('@/app/api/ops/route');
  assert.equal((await api.GET(new Request('http://localhost/api/ops'))).status,403);
});

test('simultaneous alerts reserve one slot per provider and send only aggregate data',async()=>{
  const slots=new Set(),sent=[],saved=[];
  const db={rpc:async()=>({data:{health:{sampled_at:new Date().toISOString(),review:1},heartbeat:30,
    totals:{latest:new Date().toISOString(),failed:1,review:1},advice:'private previous advice'}}),
    from:()=>({insert:async row=>{
      if(slots.has(row.kind))return {error:{code:'23505'}};
      slots.add(row.kind);return {};
    },update:row=>({eq:()=>({eq:async()=>saved.push(row)})})})};
  const ops=sourceLoader({'@/lib/supabase/service':{createServiceClient:()=>db}},{
    process:{env:{AUTODM_TELEGRAM_ENABLED:'true',AUTODM_NVIDIA_ENABLED:'true',TELEGRAM_CHAT_ID:'42',TELEGRAM_BOT_TOKEN:'dummy',NVIDIA_API_KEY:'dummy'}},
    fetch:async(url,options)=>{sent.push(options.body);return {ok:true,json:async()=>({ok:true,choices:[{message:{content:'advice'}}]})}}
  })('@/lib/ops');
  await Promise.all([ops.monitor(false),ops.monitor(false)]);
  assert.equal(sent.length,2);assert.equal(saved.filter(x=>x.state==='sent').length,2);
  assert.ok(sent.every(body=>!body.includes('private previous advice')&&!body.includes('dummy')));
});

test('monitor receives heartbeat and maintenance failures after all tasks settle',async()=>{
  let recorded;
  const db={
    rpc:async name=>({error:name==='cleanup_old_rows'?{}:null}),
    from:()=>({
      upsert:async()=>({error:{}}),
      select(){return this},eq(){return this},not(){return this},lt:async()=>({data:[]}),
      delete(){return this}
    })
  };
  const api=sourceLoader({
    '@/lib/ops':{reserve:async()=>new Date().toISOString(),monitor:async(b,faults)=>{recorded=[b,...faults]}},
    '@/lib/automation/inbox':{drainInbox:async()=>{await Promise.resolve(); db.routed=true; return {failed:0}}},
    '@/lib/automation/engine':{processDueJobs:async()=>{assert.equal(db.routed,true); return {}}},
    '@/lib/supabase/service':{createServiceClient:()=>db},'@/lib/instagram/oauth':{},
    '@/lib/env':{getEnv:()=>({CRON_SECRET:'fixture'})},'@/lib/crypto':{safeCompare:()=>true},
    '@/lib/logger':{createLogger:()=>({warn(){}})},'@/lib/debugLog':{}
  },{Response,Buffer,Date:class extends Date{getUTCMinutes(){return 5}}})('@/app/api/cron/process-jobs/route');
  const r=await api.GET(new Request('http://localhost/',{headers:{authorization:'Bearer fixture'}}));
  assert.equal((await r.json()).ok,false);
  assert.equal(recorded[0],true); assert.deepEqual(recorded.slice(1).sort(),['database cleanup','heartbeat']);
});

test('non-JSON gateway failure preserves HTTP status without resending or retaining the body',async()=>{
  const f=transport({status:502,invalidJson:true});
  await assert.rejects(f.run(),/Unknown delivery outcome · HTTP 502/);
  assert.equal(f.requests.length,1);
  assert.equal(f.calls[1].args.p_reason,'Unknown delivery outcome · HTTP 502');
});

test('chunk recovery reloads once and respects offline, edited forms, auth and storage failures',()=>{
  const {chunkRecovery}=sourceLoader()('@/lib/chunkRecovery');
  let reloads=0, last;
  const storage={getItem:()=>last,setItem:(k,v)=>{last=v}};
  function page(pathname='/dashboard',online=true,sessionStorage=storage){
    const listeners={};
    vm.runInNewContext(chunkRecovery,{
      window:{addEventListener:(name,fn)=>listeners[name]=fn},
      navigator:{onLine:online},sessionStorage,
      location:{origin:'https://example.test',pathname,reload:()=>reloads++}
    });
    return listeners;
  }
  const error={error:{name:'ChunkLoadError'}};
  const edited=page();edited.input();edited.error(error);
  page('/auth/callback').error(error);
  page('/settings',false).error(error);
  page('/dashboard',true,{}).error(error);
  page().error({target:{tagName:'SCRIPT',src:'https://other.test/_next/static/chunks/file.js'}});
  assert.equal(reloads,0);
  const current=page();
  current.error({target:{tagName:'SCRIPT',src:'https://example.test/_next/static/chunks/page.js'}});
  current.error(error);
  page().unhandledrejection({reason:error.error});
  assert.equal(reloads,1);
});

test('webhook persists a failed background result even after returning 200',async()=>{
  let callback,incident;
  const api=sourceLoader({
    'next/server':{after(fn){callback=fn}},
    '@/lib/settings':{getMetaSettings:async()=>({metaAppSecret:'fixture'})},
    '@/lib/crypto':{safeCompare:()=>true,hmacSha256Hex:()=> 'test'},
    '@/lib/automation/inbox':{persistWebhook:async()=> 'receipt',drainInbox:async()=>({failed:1})},
    '@/lib/automation/engine':{processDueJobs:async()=>({failed:1,interrupted:1})},
    '@/lib/ops':{recordFaults:async faults=>{incident=[...faults]}},
    '@/lib/logger':{createLogger:()=>({error(){}})},'@/lib/debugLog':{debugLog(){}},
  },{Response,Buffer})('@/app/api/webhook/route');
  const r=await api.POST(new Request('http://localhost/',{method:'POST',headers:{'x-hub-signature-256':'test'},body:'{"object":"instagram","entry":[]}'}));
  assert.equal(r.status,200);await callback();
  assert.deepEqual(incident,['webhook routing','queue transition','delivery job failed']);
});

test('a lost receipt lease cannot count as successfully acknowledged',async()=>{
  const db={rpc:async()=>({data:[{id:'receipt',attempts:1,body:{}}]}),
    from:()=>({delete(options){assert.equal(options.count,'exact');return this},eq(field){return field==='attempts'?{count:0}:this}})};
  const inbox=sourceLoader({
    '@/lib/supabase/service':{createServiceClient:()=>db},
    '@/lib/automation/processWebhook':{processWebhookPayload:async()=>0},
    '@/lib/logger':{createLogger:()=>({error(){}})}
  })('@/lib/automation/inbox');
  const stats=await inbox.drainInbox('receipt');
  assert.equal(stats.processed,0);assert.equal(stats.failed,1);
});

test('provider reads keep credentials out of URLs and cannot wait indefinitely',async()=>{
  const calls=[];
  const api=sourceLoader({'@/lib/logger':{createLogger:()=>({warn(){}})},'@/lib/debugLog':{debugLog(){}}},
    {URLSearchParams,fetch:async(url,init)=>{calls.push({url,init});return new Response(JSON.stringify({username:'fixture',data:[]}),{status:200})}})('@/lib/instagram/api');
  await api.getAudienceProfile('user','fixture-private');
  await api.getSubscribedFields('user','fixture-private');
  await api.subscribeToWebhookFields('user','fixture-private');
  assert.equal(calls.length,3);
  for(const {url,init} of calls){
    assert.ok(!url.includes('fixture-private'));
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect,'error');
    assert.ok(init.headers.Authorization==='Bearer fixture-private' || String(init.body).includes('fixture-private'));
  }
});

test('application logs exclude provider responses, nested secrets and free-form errors',()=>{
  const lines=[];
  const logger=sourceLoader({}, {console:{warn:line=>lines.push(line)}})('@/lib/logger').createLogger('probe');
  logger.warn({status:502,body:'PRIVATE',info:{Authorization:'PRIVATE'},err:new Error('PRIVATE'),dedupeKey:'PRIVATE'},'test');
  assert.equal(JSON.parse(lines[0]).status,502);
  assert.ok(!lines[0].includes('PRIVATE'));
});

test('two unrelated incidents at the same instant both survive',async()=>{
  const rows=new Map();
  const save=async row=>{rows.set(row.kind+row.slot,row.state);return {}};
  const ops=sourceLoader({'@/lib/supabase/service':{createServiceClient:()=>({from:()=>({insert:save,upsert:save})})}},
    {Date:class extends Date{static now(){return 180000}}})('@/lib/ops');
  await Promise.all([ops.recordFaults(['heartbeat']),ops.recordFaults(['delivery job failed'])]);
  assert.equal(rows.size,2);
});

test('a 24h30m old DM cannot enter the outbound queue even with a matching rule',async()=>{
  const f=fixture({automation:{type:'dm_reply',keywords:['link']}});
  const body={object:'instagram',entry:[{id:'business',messaging:[{sender:{id:'u'},recipient:{id:'business'},
    timestamp:Date.now()-88200000,message:{mid:'late',text:'link'}}]}]};
  const route=f.load('@/lib/automation/processWebhook').processWebhookPayload;
  assert.equal(await route(body),0);
  body.entry[0].messaging[0].timestamp=Date.now()-5000;
  body.entry[0].messaging[0].message.mid='recent';
  assert.equal(await route(body),1);
});

test('worker does not start a job after the caller budget is exhausted',async()=>{
  let calls=0;
  const load=sourceLoader({'@/lib/automation/queue':{claimDueJobs:async()=>{calls++;return []}},
    '@/lib/automation/processJob':{},'@/lib/logger':{createLogger:()=>({})}});
  await load('@/lib/automation/engine').processDueJobs(5,Date.now()-1000);
  assert.equal(calls,0);
});

test('auth switch removes prior query data even without a full page navigation',async()=>{
  const real=require('@tanstack/react-query');
  let change,client;
  const calls=[];
  const auth={getSession:async()=>({data:{session:{user:{id:'A'}}}}),onAuthStateChange:fn=>{
    change=fn;return {data:{subscription:{unsubscribe(){}}}};
  }};
  const stubs={'@tanstack/react-query':{...real,QueryClient:class extends real.QueryClient{constructor(opts){super(opts);client=this}}},
    'react':{useEffect:fn=>fn()},'react/jsx-runtime':require('react/jsx-runtime'),'./ThemeProvider':{},
    '@/lib/supabase':{createBrowserClient:()=>({auth})},'@/lib/store':{useAccountStore:{getState:()=>({setActiveAccount(){}})},
    useAuthStore:()=>({setAuth:u=>calls.push(u.id),clearAuth(){}})}};
  const text=fs.readFileSync(path.join(__dirname,'../src/components/providers/Providers.tsx'),'utf8');
  const compiled=ts.transpileModule(text+'\nAuthListener();',{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInNewContext(compiled,{exports:{},require:k=>stubs[k]});
  await new Promise(r=>setImmediate(r));
  change('SIGNED_IN',{user:{id:'A'}});
  client.setQueryData(['setup-status'],{private:'A'});
  change('TOKEN_REFRESHED',{user:{id:'A'}});
  assert.ok(client.getQueryData(['setup-status']));
  change('SIGNED_IN',{user:{id:'B'}});
  assert.equal(client.getQueryData(['setup-status']),undefined);
});

test('follow-up transport checkpoints a confirmed button or answer only on acceptance',async()=>{
  for(const prompt of [true,false]) for(const accepted of [false,true]){
    const calls=[];
    const load=sourceLoader({'@/lib/supabase/service':{createServiceClient:()=>({
      rpc:async(name,args)=>{calls.push({name,args});return {data:name==='reserve_delivery'?{ticket:'ticket'}:true}}
    })}},{fetch:async()=>new Response(JSON.stringify(accepted?{message_id:'sent'}:{}),{status:accepted?200:500})});
    const guard=load('@/lib/instagram/delivery');
    const run=()=>guard.withDeliveryLease({id:'job',locked_at:'lease',job_type:'follow_up',payload:{instagramAccountId:'account',igAccountIgsid:'creator'}},
      ()=>guard.sendSessionStep(prompt,()=>guard.guardedMessage('creator','test','https://example.invalid',JSON.stringify({recipient:{id:'reader'},message:{text:'one'}}))));
    if(accepted) {
      await run();
      assert.equal(calls[1].name,'finish_session_delivery');
      assert.equal(calls[1].args.p_prompt,prompt);
      assert.equal(calls[1].args.p_ticket,'ticket');
    } else {
      await assert.rejects(run());
      assert.equal(calls[1].name,'finish_delivery');
      assert.equal(calls[1].args.p_accepted,false);
    }
  }
});

test('unreadable subscription response or outage does not report success',async()=>{
  for (const mode of ['invalid','offline']){
    const api=sourceLoader({'@/lib/logger':{createLogger:()=>({warn(){}})},'@/lib/debugLog':{debugLog(){}}},
      {URLSearchParams,fetch:async()=>{if(mode==='offline')throw Error('private');return new Response('<html>gateway error</html>')}})('@/lib/instagram/api');
    assert.equal((await api.getSubscribedFields('creator','dummy')).ok,false);
    assert.equal((await api.subscribeToWebhookFields('creator','dummy')).ok,false);
  }
});

test('slow account does not block another account in the same cron tick',async()=>{
  const jobs=['a','b','c','d'].map(id=>({id,job_type:'auto_dm',payload:{instagramAccountId:id,triggerTimestamp:Date.now()}}));
  let active=0, peak=0;
  const load=sourceLoader({
    '@/lib/logger':{createLogger:()=>({info(){},error(){}})},
    '@/lib/automation/queue':{claimDueJobs:async n=>jobs.splice(0,n),markJobDone:async()=>{}},
    '@/lib/automation/processJob':{processAutoDmJob:async()=>{
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setTimeout(resolve,15));
      active--;
    }}
  });
  const stats=await load('@/lib/automation/engine').processDueJobs(3,Infinity,3);
  assert.equal(stats.done,3);assert.equal(jobs.length,1);assert.equal(peak,3);
});

test('confirmation allows two delayed reads but never repeats the follow card',async()=>{
  const f=fixture({follow:true,follows:false,automation:{ask_to_follow_enabled:true},session:{current_step:2},payload:{sessionStep:2}});
  const run=f.load('@/lib/automation/processJob').processFollowUpDmJob;
  await assert.rejects(run(f.payload,0),e=>e.retryAfterMs===20000);
  await assert.rejects(run(f.payload,1),e=>e.retryAfterMs===40000);
  await run(f.payload,2);
  assert.equal(f.sends.length,0);
});

test('public reply timeout requires review and never hits the DM endpoint',async()=>{
  const urls=[], states=[];
  const db={rpc:async()=>({data:{account:'account',id:'attempt',comment:'123',message:'❤️',token:'encrypted'}}),
    from:()=>({update(v){states.push(v.reply_state);return this},eq(){return this},select(){return this},single:async()=>({data:{id:'attempt'}})})};
  const load=sourceLoader({'@/lib/supabase/service':{createServiceClient:()=>db},'@/lib/env':{getEnv:()=>({})},
    '@/lib/crypto':{decrypt:()=> 'fixture'}},{fetch:async url=>{urls.push(url);throw Error('timeout')}});
  await assert.rejects(load('@/lib/automation/publicReply').runPublicReply());
  assert.deepEqual(states,['review']);
  assert.deepEqual(urls,['https://graph.instagram.com/v23.0/123/replies']);
});

test('comment audit ignores own, recent, old, malformed and already queued audiences',()=>{
  const audit=sourceLoader()('@/lib/automation/commentAudit').auditCounts;
  const now=Date.now();
  const comment=(id,age)=>({from:{id},timestamp:new Date(now-age).toISOString()});
  const r=audit([comment('1',200000),comment('2',100),comment('3',600000),{},comment('4',190000),
    comment('5',190000),comment('5',180000)],'1',now-500000,now,['4']);
  assert.equal(r.checked,2);
  assert.equal(r.missing,1);
});

test('confirmed Graph throttling on HTTP 400 defers only a rejected comment',async()=>{
  for(const [code,retry] of [[4,true],[613,true],[190,false],[368,false],[100,false]]){
    const f=transport({comment:true,status:400,response:{error:{code}}});
    await assert.rejects(f.run());
    assert.equal(f.calls[1].name,retry?'defer_rejected_comment':'finish_delivery');
  }
});
test('public reply honors Retry-After and never retries ambiguous responses',async()=>{
  for(const [status,body,retry] of [[429,{error:{code:4}},true],[500,{error:{code:4}},false],[429,{id:'1',error:{code:4}},false]]){
    const mod=sourceLoader({}, {fetch:async()=>({status,ok:false,headers:{get:()=> '370'},json:async()=>body})})('@/lib/instagram/delivery');
    await assert.rejects(mod.postPublicReply('123','token','❤️',1),e=>retry?e.retryAfterMs>=370000:!e.retryAfterMs);
  }
});
test('forecast respects conversation order, priority, and rolling limits',()=>{
  const forecast=sourceLoader()('@/lib/automation/forecast').forecast;
  const now=Date.now(), jobs=[{id:'first',thread:1,due:now,boost:0},{id:'second',thread:1,due:now,boost:6},{id:'other',thread:2,due:now,boost:5}];
  const r=forecast(jobs,Array.from({length:10},(_,i)=>now-600000+i*60000),now);
  assert.equal(r.other.rank,1);assert.equal(r.first.rank,2);assert.equal(r.second.rank,3);
  assert.equal(r.other.eta,now+3000000);
  assert.equal(r.second.eta,now+3120000);
  assert.equal(forecast(jobs,Array(30).fill(now-7200000),now).other.eta,now+79200000);
});
test('scan paginates using only cursor, stops cycles, never follows provider URLs',async()=>{
  const urls=[];
  const read=async url=>{urls.push(url);return {data:Array(50).fill({id:'1'}),paging:{next:'https://other.invalid/',cursors:{after:'a&b'}}}};
  const rows=await sourceLoader()('@/lib/automation/commentAudit').readComments('123',read);
  assert.equal(rows.length,100);assert.equal(urls.length,2);
  assert.ok(urls[1].startsWith('123/comments?'));assert.ok(urls[1].includes('after=a%26b'));
});
