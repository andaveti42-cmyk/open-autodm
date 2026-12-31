/**
 * Postgres-native job queue (replaces BullMQ + Redis).
 *
 * Jobs live in the job_queue table. Claiming uses the claim_guarded_jobs RPC
 * (FOR UPDATE SKIP LOCKED) so any number of concurrent serverless invocations
 * can drain the queue without double-processing.
 *
 * Idempotency: dedupe_key is unique - Meta webhook retries for the same event
 * can never create a second job (mirrors BullMQ's jobId dedupe).
 */

import { approvedAccounts } from '@/lib/instagram/delivery';
import { createServiceClient } from '@/lib/supabase/service';
import { createLogger } from '@/lib/logger';
import { debugLog } from '@/lib/debugLog';
import type { AutoDmJobPayload, JobQueueRow } from '@/lib/types';

const logger = createLogger('queue');

/** Small jitter prevents multiple workers from retrying at the same instant. */
export function retryBackoffMs(attempts: number): number {
  const base = Math.min(900000, 15000 * 4 ** Math.max(0, attempts - 1));
  return base + Math.floor(Math.random() * base * 0.1);
}

export async function enqueueJob(
  jobType: 'auto_dm' | 'follow_up',
  payload: AutoDmJobPayload,
  dedupeKey: string
): Promise<string | null> {
  const db = createServiceClient();
  const { data, error } = await db
    .from('job_queue')
    .insert({ job_type: jobType, payload, dedupe_key: dedupeKey })
    .select('id')
    .maybeSingle();

  if (error) {
    if (error.code === '23505') {
      // Duplicate event (Meta webhook retry) - already queued or processed
      logger.info({ dedupeKey }, 'Job already exists - duplicate event ignored');
      return null;
    }
    logger.error({ err: error, dedupeKey }, 'Failed to enqueue job');
    debugLog('webhook', 'error', 'job_enqueue_error', 'error', `job_queue insert failed: ${error.message}`, {
      dedupeKey,
      error: error.message,
    });
    throw new Error('Job insert failed');
  }
  if (!data?.id) throw new Error('Job insert returned no id');
  return data.id;
}

/** Atomically claims up to `limit` due jobs for this invocation. */
export async function claimDueJobs(limit: number): Promise<JobQueueRow[]> {
  const db = createServiceClient();
  const accounts = approvedAccounts();
  if (!accounts.length) return [];
  const { data, error } = await db.rpc('claim_guarded_jobs', { p_limit: limit, p_accounts: accounts });
  if (error) {
    logger.error({ err: error }, 'claim_guarded_jobs RPC failed');
    throw new Error('Queue claim failed');
  }
  return (data ?? []) as JobQueueRow[];
}

// A late worker must never acknowledge a lease that another worker reclaimed.
async function finish(job: JobQueueRow, values: Partial<JobQueueRow>): Promise<void> {
  if (!job.locked_at) throw new Error('Missing job lease');
  const { data, error } = await createServiceClient().from('job_queue')
    .update({ ...values, locked_at: null }).eq('id', job.id)
    .eq('status', 'processing').eq('locked_at', job.locked_at).select('id').single();
  if (error || !data) throw new Error('Queue update failed or lease expired');
}

export function markJobDone(job: JobQueueRow, reason: string | null = null): Promise<void> {
  return finish(job, { status: 'done', last_error: reason });
}

export function markJobFailed(job: JobQueueRow, message: string): Promise<void> {
  return finish(job, { status: 'failed', attempts: job.attempts + 1, last_error: message.slice(0, 2000) });
}

/**
 * Re-schedules a job. `countAttempt=false` is used for rate-limit delays -
 * waiting for the window to free up is not a failure.
 */
export async function rescheduleJob(
  job: JobQueueRow,
  delayMs: number,
  errorMessage: string | null,
  countAttempt: boolean
): Promise<void> {
  const attempts = countAttempt ? job.attempts + 1 : job.attempts;

  if (countAttempt && attempts >= job.max_attempts) {
    await markJobFailed(job, errorMessage ?? 'Max attempts exceeded');
    return;
  }

  await finish(job, {
    status: 'pending', attempts,
    run_after: new Date(Date.now() + delayMs).toISOString(),
    last_error: errorMessage ? errorMessage.slice(0, 2000) : job.last_error,
  });
}
