/**
 * Queue engine - claims due jobs and runs them with full error classification.
 *
 * Called from two places:
 *  1. The webhook route (via `after()`) right after enqueuing new jobs - this
 *     is the fast path for eligible jobs.
 *  2. The cron endpoint - drains delayed jobs (rate-limit overflow, retries)
 *     and acts as the safety net if a webhook invocation died mid-flight.
 */

import { DeliveryWait, DeliveryStop, withDeliveryLease } from '@/lib/instagram/delivery';
import { createLogger } from '@/lib/logger';
import { claimDueJobs, markJobDone, markJobFailed, rescheduleJob, retryBackoffMs } from '@/lib/automation/queue';
import {
  processAutoDmJob,
  processFollowUpDmJob,
  DeliveryUnconfirmed, RetryableCheck, FollowRecheck,
  AccountOnPause,
} from '@/lib/automation/processJob';
import type { JobQueueRow } from '@/lib/types';

const logger = createLogger('engine');

export interface DrainResult {
  interrupted?: number;
  claimed: number;
  done: number;
  rescheduled: number;
  failed: number;
}

export async function processDueJobs(limit: number, claimUntil = Infinity, parallelism = 1): Promise<DrainResult> {
  const result: DrainResult = { claimed: 0, done: 0, rescheduled: 0, failed: 0 };
  const deadline = Math.min(claimUntil, Date.now() + 40_000);

  // Only lease work we can start within this invocation.
  while (result.claimed < limit && Date.now() < deadline) {
    const width = Math.min(3, Math.max(1, Math.floor(parallelism)), limit - result.claimed);
    const batch = await claimDueJobs(width);
    if (!batch.length) break;
    result.claimed += batch.length;
    await Promise.all(batch.map(async job => {
      try {
        await withDeliveryLease(job, () => runJob(job, result));
      } catch {
        // Never replay an uncertain send or overwrite a lost lease.
        result.interrupted = (result.interrupted ?? 0) + 1;
        logger.error({}, 'Queue transition interrupted');
      }
    }));
    if ((result.interrupted ?? 0) >= 3) break;
  }

  if (result.claimed > 0) {
    logger.info({ ...result }, 'Queue drain finished');
  }
  return result;
}

async function runJob(job: JobQueueRow, result: DrainResult): Promise<void> {
  let reason: string | null = null;
  const expiry = Math.min(job.payload.triggerTimestamp + 86400000,
    job.payload.sessionExpiresAtMs ?? Number.POSITIVE_INFINITY);
  async function fail(reason: string) {
    await markJobFailed(job, reason);
    result.failed++;
  }
  async function defer(delay: number, reason: string | null, count: boolean) {
    if (!Number.isFinite(delay) || Date.now() + delay >= expiry) return fail('Window expired');
    await rescheduleJob(job, delay, reason, count);
    result.rescheduled++;
  }
  if (!Number.isSafeInteger(job.payload.triggerTimestamp) || !Number.isFinite(expiry)) return fail('Invalid event timestamp');
  if (Date.now() >= expiry) return fail('Window expired');
  try {
    if (job.job_type === 'operator' || job.job_type === 'link_reminder') {
      const {sendQueuedText} = await import('@/lib/automation/operator');
      await sendQueuedText(job);
    } else if (job.job_type === 'follow_up') {
      reason = (await processFollowUpDmJob(job.payload, job.attempts)) || null;
    } else {
      await processAutoDmJob(job.payload, job.attempts + 1, job);
    }
  } catch (err) {
    if (err instanceof DeliveryStop) return fail(err.message);
    if (err instanceof DeliveryWait) {
      if (err instanceof FollowRecheck) {
        if (job.attempts + 1 >= job.max_attempts) return fail('Follow check limit reached');
        return defer(err.retryAfterMs, 'Follow recheck', true);
      }
      if (err.rejected && job.attempts + 1 >= job.max_attempts) return fail('Rate limit retries exhausted');
      return defer(err.retryAfterMs, err.rejected ? 'Provider rate limit' : null, err.rejected);
    }
    if (err instanceof AccountOnPause) {
      return defer(Math.max(60000, err.resumeAtMs - Date.now() + 60000), 'Account paused', false);
    }
    if (err instanceof DeliveryUnconfirmed) return fail('Delivery progress unconfirmed');
    if (!(err instanceof RetryableCheck)) return fail('Unexpected worker failure');
    if (job.attempts + 1 >= job.max_attempts) return fail('Preflight retries exhausted');
    return defer(retryBackoffMs(job.attempts + 1), 'Temporary preflight failure', true);
  }
  // A failed acknowledgement is not a failed send.
  await markJobDone(job, reason);
  result.done += 1;
}
