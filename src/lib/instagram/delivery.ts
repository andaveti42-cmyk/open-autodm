import { validPublicReply } from '@/lib/automation/commentLink';
import {prepareButtons} from '@/lib/automation/tracking';
import { META_RATE_LIMIT_CODES } from '@/lib/instagram/errors';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServiceClient } from '@/lib/supabase/service';
import type { JobQueueRow } from '@/lib/types';

// Only the leased job can attach a continuation to its next accepted POST.
export const committedSteps = new WeakSet<JobQueueRow>();
export const continuations = new WeakMap<JobQueueRow, unknown[]>();
const followUp = new AsyncLocalStorage<{prompt:boolean; committed:boolean}>();
export async function sendSessionStep(prompt:boolean,send:()=>Promise<unknown>) {
  const step={prompt,committed:false};
  await followUp.run(step,send);
  return step.committed;
}
const leases = new AsyncLocalStorage<JobQueueRow>();
export const withDeliveryLease = (job: JobQueueRow, run: () => Promise<void>) => leases.run(job, run);

// Categories are diagnostic only. No HTTP outcome authorizes a second POST.
export function deliveryCategory(status: number, code?: number): string {
  if (status >= 500 || status === 408 || code === 1 || code === 2) return 'Unknown delivery outcome';
  if (code === 368) return 'Policy restriction';
  if (status === 429 || (code !== undefined && (META_RATE_LIMIT_CODES as readonly number[]).includes(code))) return 'Provider rate limit';
  if (code === 190 || status === 401) return 'Credential rejected';
  if (code === 10 || code === 200 || status === 403) return 'Permission denied';
  if (code === 100) return 'Invalid message parameters';
  return 'Unknown delivery outcome';
}

export class DeliveryStop extends Error {}
export class DeliveryWait extends Error {
  constructor(readonly retryAfterMs: number, readonly rejected = false) {
    super('Delivery must wait');
    this.name = 'RateLimitDelay';
  }
}

export function approvedAccounts(): string[] {
  if (process.env.VERCEL_ENV === 'preview') return [];
  return (process.env.OUTBOUND_ACCOUNT_IDS ?? '').split(',').map(x => x.trim()).filter(Boolean);
}

export function allowedAccount(id: string): boolean {
  return !!id && approvedAccounts().includes(id);
}

// Sole outbound transport. A timeout, invalid response, or failed DB acknowledgement
// must never trigger another HTTP request. An unresolved ticket holds the account.
export async function guardedMessage(igsid: string, token: string, endpoint: string, body: string): Promise<string> {
  const job = leases.getStore();
  if (!job?.locked_at || !allowedAccount(job.payload.instagramAccountId) || job.payload.igAccountIgsid !== igsid) {
    throw new DeliveryStop('No approved account or job lease');
  }
  const db = createServiceClient();
  const prepared=job.job_type==='operator'?{body,links:[]}:prepareButtons(body);
  body=prepared.body;
  const { data, error } = await db.rpc(prepared.links.length?'reserve_link_delivery':'reserve_delivery', {
    ...(prepared.links.length?{p_links:prepared.links}:{}),
    p_job: job.id, p_lease: job.locked_at, p_igsid: igsid, p_recipient: JSON.parse(body).recipient,
  });
  if (error) throw new DeliveryStop('Reservation unconfirmed');
  if (Number.isSafeInteger(data?.wait) && data.wait > 0) throw new DeliveryWait(data.wait * 1000);
  if (!data?.ticket || typeof data.ticket !== 'string' || data.blocked) {
    throw new DeliveryStop(data?.blocked ?? 'Invalid delivery reservation');
  }

  let retrySeconds = 0;
  let messageId: string | null = null;
  let reason = 'Unknown delivery outcome';
  try {
    const response = await fetch(endpoint, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    // Proxies may return HTML or an empty body. Keep the status, never the body.
    reason = 'Unknown delivery outcome · HTTP ' + response.status;
    const result = await response.json();
    if (response.ok && !result?.error && typeof result?.message_id === 'string' && result.message_id.trim()) {
      messageId = result.message_id;
    } else {
      const code = Number.isInteger(result?.error?.code) ? result.error.code : 'unknown';
      if ((response.status === 429 || response.status === 400) && !result?.message_id && !result?.id && !result?.success && !job.payload.remainingResponses &&
          job.job_type === 'auto_dm' && job.payload.triggerType === 'comment' &&
          (META_RATE_LIMIT_CODES as readonly number[]).includes(code)) {
        const header = response.headers?.get('retry-after');
        const seconds = Number(header) || (header ? (Date.parse(header) - Date.now()) / 1000 : 0);
        retrySeconds = Math.ceil(Math.max(120 * 2 ** Math.min(job.attempts, 5),
          Number.isFinite(seconds) ? seconds : 0) + Math.random() * 15);
      }
      reason = deliveryCategory(response.status, code) + ' · HTTP ' + response.status + ' / code ' + code;
    }
  } catch {
    // Do not log fetch errors containing account data.
  }
  if (retrySeconds > 0 && retrySeconds <= 86400) {
    const rejected = await db.rpc('defer_rejected_comment', {
      p_ticket:data.ticket,p_job:job.id,p_lease:job.locked_at,p_seconds:retrySeconds,
    });
    if (!rejected.error && rejected.data === true) throw new DeliveryWait(retrySeconds * 1000, true);
  }
  try {
    const next = messageId && continuations.get(job);
    const step = messageId && job.job_type==='follow_up' ? followUp.getStore() : undefined;
    const ack = step ? await db.rpc('finish_session_delivery',{
      p_ticket:data.ticket,p_job:job.id,p_lease:job.locked_at,p_prompt:step.prompt
    }) : await db.rpc(next ? 'finish_delivery_step' : 'finish_delivery', {
      ...(next ? {p_job:job.id,p_lease:job.locked_at,p_remaining:next} : {}),
      p_ticket: data.ticket, p_accepted: !!messageId, p_reason: messageId ? null : reason,
    });
    if (ack.error || ack.data !== true) throw new Error();
    if (step) step.committed=true;
    if (next) committedSteps.add(job);
  } catch {
    throw new DeliveryStop('Delivery acknowledgement unavailable. Manual review required.');
  }
  if (!messageId) throw new DeliveryStop(reason);
  // History failures must never cause another HTTP send.
  try {
    const message = JSON.parse(body).message;
    const result = await db.rpc('inbox_record', {
      p_account: job.payload.instagramAccountId, p_audience: job.payload.triggerUserId,
      p_mid: messageId, p_at: Date.now(), p_command: 'message',
      p_direction: job.job_type === 'operator' ? 'operator' : 'outgoing',
      p_body: message?.text ?? message?.attachment?.payload?.text ?? '[Media]',
    });
    if (result.error) console.warn('Inbox history unavailable');
  } catch { console.warn('Inbox history unavailable'); }
  return messageId;
}

export async function replyAfterDm(commentId: string, token: string, options: string | string[]) {
  const job = leases.getStore();
  if (!job?.locked_at || !allowedAccount(job.payload.instagramAccountId) ||
      job.job_type !== 'auto_dm' || job.payload.triggerEventId !== commentId ||
      !/^\d+$/.test(commentId)) return;
  const choices = [...new Set(Array.isArray(options) ? options : [options])].filter(validPublicReply);
  if (!choices.length || choices.length > 30) return;
  const db = createServiceClient();
  let text = '';
  // The locked SQL claim rejects the last variant. A second distinct candidate suffices.
  for (let attempt=0; attempt<2 && choices.length; attempt++) {
    const candidate = choices.splice(Math.floor(Math.random()*choices.length),1)[0]!;
    const {data,error} = await db.rpc('claim_public_reply', {
      p_job:job.id, p_lease:job.locked_at, p_text:candidate,
    });
    if (error) throw new Error('Public reply reservation unavailable');
    if (data === true) { text=candidate; break; }
  }
  if (!text) return;
  await postPublicReply(commentId,token,text);
}

export async function postPublicReply(commentId:string,token:string,text:string,attempt = 0) {
  if (!/^\d+$/.test(commentId) || !validPublicReply(text)) throw new Error('Invalid public reply');
  const response = await fetch('https://graph.instagram.com/v23.0/' + commentId + '/replies', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
    headers:{Authorization:'Bearer ' + token,'Content-Type':'application/json'},
    body:JSON.stringify({message:text}),
  });
  const body = await response.json();
  if (response.ok && body?.id && !body.error) return;
  if ([400,429].includes(response.status) && !body?.id && !body?.message_id && !body?.success &&
      (META_RATE_LIMIT_CODES as readonly number[]).includes(body?.error?.code)) {
    const header = response.headers?.get('retry-after');
    const wait = Number(header) || (header ? (Date.parse(header)-Date.now())/1000 : 0);
    const seconds = Math.max(120 * 2 ** Math.min(attempt,5),Number.isFinite(wait) ? wait : 0);
    throw new DeliveryWait(Math.ceil(seconds+Math.random()*15)*1000,true);
  }
  throw new Error('Public reply unavailable');
}
