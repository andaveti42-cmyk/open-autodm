/**
 * Background maintenance endpoint. Secured by CRON_SECRET.
 *
 * Called by:
 *  - Supabase pg_cron every minute (primary - the Setup Wizard generates the
 *    exact SQL snippet), and/or
 *  - Vercel daily cron (vercel.json) as a safety net.
 *
 * Does three things:
 *  1. Drains due queue jobs (rate-limit overflow, retries, stuck jobs).
 *  2. Silently refreshes Instagram tokens expiring within 10 days.
 *  3. Housekeeping: prunes old debug events / rate events / finished jobs.
 */

import { monitor, reserve } from '@/lib/ops';
import { drainInbox } from '@/lib/automation/inbox';
import { processDueJobs } from '@/lib/automation/engine';
import { scanComments } from '@/lib/automation/scanComments';
import { runPublicReply } from '@/lib/automation/publicReply';
import { createServiceClient } from '@/lib/supabase/service';
import { refreshLongLivedToken } from '@/lib/instagram/oauth';
import { decrypt, encrypt, safeCompare } from '@/lib/crypto';
import { getEnv } from '@/lib/env';
import { createLogger } from '@/lib/logger';
import { debugLog } from '@/lib/debugLog';
import type { InstagramAccountRow } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const logger = createLogger('cron');

async function isAuthorized(request: Request): Promise<boolean> {
  const env = getEnv();
  const header = request.headers.get('authorization') ?? '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (provided && safeCompare(provided, env.CRON_SECRET)) return true;
  if (request.method !== 'POST' || process.env.VERCEL_ENV !== 'production' || !/^tick-[0-9a-f-]{36}$/.test(provided)) return false;
  const {data,error} = await createServiceClient().from('queue_ticks').delete()
    .eq('token',provided.slice(5)).gt('expires_at',new Date().toISOString()).select('token').maybeSingle();
  return !error && !!data;

}

async function refreshExpiringTokens(stopAt:number): Promise<{refreshed:number; failed:number; deferred:boolean}> {
  const env = getEnv();
  const db = createServiceClient();
  const threshold = new Date(Date.now() + 10 * 24 * 3600_000).toISOString();

  const { data: accounts, error: lookupError } = await db
    .from('instagram_accounts')
    .select('*')
    .eq('is_active', true)
    .not('token_expires_at', 'is', null)
    .lt('token_expires_at', threshold);

  if (lookupError) throw Error('Token scan unavailable');
  let refreshed = 0, failed = 0;
  for (const account of (accounts ?? []) as InstagramAccountRow[]) {
    if (Date.now() >= stopAt) return {refreshed,failed,deferred:true};
    // Skip already-expired tokens - Meta cannot refresh those; user must reconnect.
    if (account.token_expires_at && new Date(account.token_expires_at) < new Date()) continue;

    try {
      const current = decrypt(account.access_token_encrypted, env.TOKEN_ENCRYPTION_KEY);
      const result = await refreshLongLivedToken(current);
      if ('error' in result) {
        failed++;
        debugLog('cron', 'warn', 'token_refresh', 'error',
          `Token refresh failed for @${account.username ?? account.id} (${result.error}, HTTP ${result.status})`,
          { accountId: account.id });
        continue;
      }
      const saved = await db
        .from('instagram_accounts')
        .update({
          access_token_encrypted: encrypt(result.access_token, env.TOKEN_ENCRYPTION_KEY),
          token_expires_at: new Date(Date.now() + result.expires_in * 1000).toISOString(),
        })
        .eq('id', account.id).eq('is_active', true).eq('updated_at', account.updated_at)
        .select('id').maybeSingle();
      if (saved.error || !saved.data) { failed++; continue; }
      refreshed += 1;
      debugLog('cron', 'info', 'token_refresh', 'ok', `Token auto-refreshed for @${account.username ?? account.id}`, {
        accountId: account.id,
        daysRemaining: Math.floor(result.expires_in / 86400),
      });
    } catch (err) {
      failed++;
      logger.warn({ err, accountId: account.id }, 'Token refresh attempt errored');
    }
  }
  return {refreshed,failed,deferred:false};
}

async function runMaintenance(periodic:boolean, faults:string[], stopAt:number) {
  const db=createServiceClient();
  let tokensRefreshed = 0;
  if (periodic) {
    try {
      const slot = await reserve('maintenance', 3600000);
      if (slot) {
        const tasks = await Promise.allSettled([
          refreshExpiringTokens(stopAt),
          db.from('inbox_messages').delete().lt('occurred_at',new Date(Date.now()-30*86400000).toISOString()),
          db.from('oauth_used_states').delete().lt('used_at',new Date(Date.now()-86400000).toISOString()),
          db.rpc('cleanup_old_rows')
        ]);
        const names = ['token refresh','inbox cleanup','OAuth cleanup','database cleanup'];
        let retry = false;
        tasks.forEach((r,i)=>{
          if (r.status === 'rejected' || ('error' in r.value && r.value.error)) {
            faults.push(names[i]!);
            retry = true;
          }
        });
        if (tasks[0].status === 'fulfilled') {
          tokensRefreshed = tasks[0].value.refreshed;
          if (tasks[0].value.deferred) retry = true;
          if (tasks[0].value.failed) faults.push('token refresh');
        }
        if (retry) {
          const release=await db.from('ops_events').delete().eq('kind','maintenance').eq('slot',slot);
          if(release.error) faults.push('maintenance release');
        }
      }
    } catch { faults.push('maintenance'); }
  }
  return tokensRefreshed;
}

async function handle(request: Request): Promise<Response> {
  const start=Date.now();
  if (!(await isAuthorized(request))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();
  let expired = null;
  const faults:string[] = [];
  try {
    const check = await db.rpc('expire_queue_windows');
    if (check.error) faults.push('queue expiry');
    else expired = check.data;
  } catch { faults.push('queue expiry'); }
  const periodic = new Date(start).getUTCMinutes() % 5 === 0;
  const maintenance = periodic ? runMaintenance(true,faults,start+30000).catch(()=>{
    faults.push('maintenance'); return 0;
  }) : Promise.resolve(0);
  const audit = periodic ? scanComments().then(() => true, () => false) : true;
  const reply = runPublicReply().then(() => true, () => false);
  // Cron can claim a receipt before the webhook callback. Route it before claiming jobs.
  const [receipts] = await Promise.allSettled([drainInbox()]);
  const [jobs] = await Promise.allSettled([processDueJobs(25, start + 23000, 3)]);
  const inbox = receipts.status === 'fulfilled' ? receipts.value : null;
  const drain = jobs.status === 'fulfilled' ? jobs.value : null;
  if (!inbox || inbox.failed) faults.push('webhook inbox');
  if (!drain || drain.interrupted) faults.push('job queue');
  if (drain?.failed) faults.push('delivery job failed');
  if (inbox && drain) {
    try {
      const beat = await db.from('queue_heartbeat').upsert({id:1, checked_at:new Date().toISOString()});
      if (beat.error) faults.push('heartbeat');
    } catch { faults.push('heartbeat'); }
  }
  const tokensRefreshed = await maintenance;
  if (!await audit) faults.push('comment audit');
  if (!await reply) faults.push('public reply');
  // Include late failures, even on a tick when notifications are disabled.
  if (periodic || faults.length) {
    try { await monitor(faults.length>0, faults); }
    catch { faults.push('monitor'); }
  }
  const degraded = faults.length>0;
  if (degraded) logger.warn({faults}, 'Partial worker failure');
  return Response.json({
    ok: !degraded, faults,
    inbox, jobs: drain, expired,
    tokensRefreshed,
    at: new Date().toISOString(),
  });
}

export async function GET(request: Request): Promise<Response> {
  return handle(request);
}

export async function POST(request: Request): Promise<Response> {
  return handle(request);
}
