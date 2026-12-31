import {inboxCommand} from '@/lib/automation/inboxCommand';
export {inboxCommand};
/**
 * Webhook payload processing - routes Meta events to queue jobs.
 *
 * Runs AFTER the 200 response has been sent to Meta (via `after()`), so
 * nothing here is latency-critical. Ported 1:1 from the proven receiver:
 *
 *  comment events → keyword/post match → auto_dm job
 *  DM events      → quick-reply/postback session routing → follow_up job
 *                 → story replies (message.reply_to.story) → story_reply keyword match
 *                 → plain DMs → dm_reply keyword match
 */

import { createServiceClient } from '@/lib/supabase/service';
import { createLogger } from '@/lib/logger';
import { debugLog, accountDebugLog } from '@/lib/debugLog';
import { isCommentLink } from '@/lib/automation/commentLink';
import { keywordMatches } from '@/lib/automation/keywordMatch';
import { allowedAccount } from '@/lib/instagram/delivery';
import { enqueueJob } from '@/lib/automation/queue';
import { recordContactInteraction } from '@/lib/automation/contacts';
import type {
  MetaWebhookBody,
  MetaCommentChangeValue,
  MetaWebhookMessaging,
  AutoDmJobPayload,
} from '@/lib/types';

// Prefer a post-specific rule, then a keyword rule. Stable ID breaks ties.
function priority(a: { post_id?: string | null; keywords?: string[] | null }) {
  if (isCommentLink(a.keywords)) return a.post_id ? 5 : 4;
  return (a.post_id ? 2 : 0) + (a.keywords?.length && !a.keywords.includes('*ANY*') ? 1 : 0);
}

const logger = createLogger('webhook');

/** Max event age accepted for processing: 24h window + 1h queue buffer. */
const MAX_EVENT_AGE_MS = 25 * 60 * 60 * 1000;

function isMention(msg: MetaWebhookMessaging): boolean {
  const items = msg.message?.attachments;
  return Array.isArray(items) && items.some(item => item?.type === 'story_mention');
}

export async function processWebhookPayload(body: MetaWebhookBody): Promise<number> {
  if (body.object !== 'instagram') {
    debugLog('webhook', 'info', 'payload_routing', 'skipped', `Webhook object "${body.object}" is not instagram - ignoring`, {});
    return 0;
  }

  debugLog('webhook', 'info', 'payload_routing', 'ok', `Processing instagram webhook - ${body.entry.length} entr${body.entry.length === 1 ? 'y' : 'ies'}`, {
    entryIds: body.entry.map((e) => e?.id),
  });

  const db = createServiceClient();
  let enqueued = 0;

  let failures = 0;
  let firstError: unknown;
  function failed(error: unknown) {
    failures++;
    firstError ??= error;
  }
  for (const entry of body.entry) {
    try {
      debugLog('webhook', 'info', 'entry_processing', 'processing', `Entry for IG account ${entry.id}`, {
        entryId: entry.id,
        changeFields: entry.changes?.map((c) => c?.field) ?? [],
        messagingCount: entry.messaging?.length ?? 0,
      });

      const { data: igAccount, error } = await db
        .from('instagram_accounts')
        .select('id, instagram_user_id, delivery_hold, delivery_since')
        .eq('instagram_user_id', entry.id)
        .eq('is_active', true)
        .maybeSingle();

      if (error) throw new Error('Account lookup failed');
      if (!igAccount) {
        debugLog('webhook', 'warn', 'ig_account_lookup', 'skipped', `No active IG account for entry.id=${entry.id}`, {
          entryId: entry.id,
          hint: 'Meta console "Test" button sends entry.id=0 (fake) - real comments from the connected account are required.',
        });
        continue;
      }

      // Capture user choices even while delivery is disabled. Process the entire batch before routing.
      const eligible: MetaWebhookMessaging[] = [];
      for (const msg of entry.messaging ?? []) {
        const echo = !!msg.message?.is_echo;
        if (msg.read || msg.delivery || !msg.sender?.id || !msg.recipient?.id ||
            msg.sender.id === msg.recipient.id || !Number.isSafeInteger(msg.timestamp) ||
            msg.timestamp > Date.now()+60000 || (echo ? msg.sender.id : msg.recipient.id) !== entry.id) continue;
        const tap = !!(msg.postback || msg.message?.quick_reply);
        const mid = msg.message?.mid ?? (tap ? `postback_${msg.sender.id}_${msg.timestamp}` : undefined);
        if (!mid) continue;
        const hasText = typeof msg.message?.text === 'string' && !!msg.message.text.trim();
        const text = hasText ? msg.message!.text! : tap ? '[Button]' : isMention(msg) ? '[Story mention]' : '[Media]';
        if (echo && !hasText) continue;
        const command = echo ? 'message' : inboxCommand(text);
        const {data, error: inboxError} = await db.rpc('inbox_record', {
          p_account: igAccount.id, p_audience: echo ? msg.recipient.id : msg.sender.id,
          p_mid: mid, p_at: msg.timestamp, p_body: text, p_command: command,
          p_direction: echo ? 'outgoing' : 'incoming',
        });
        if (inboxError) throw new Error('Inbox storage unavailable');
        if (!echo && (hasText || tap || isMention(msg)) && command === 'message' && data === true) eligible.push(msg);
      }
      if (!allowedAccount(igAccount.id) || igAccount.delivery_hold || !igAccount.delivery_since) {
        logger.info({ accountId: igAccount.id }, 'Delivery disabled. No job created.');
        continue;
      }
      if (entry.changes?.length) {
        for (const change of entry.changes) {
          if (!change) continue;
          if (change.field === 'comments') {
            try {
              enqueued += await processCommentEvent(igAccount.id as string, entry.id, change.value, entry.time, Date.parse(igAccount.delivery_since));
            } catch (error) { failed(error); }
          } else {
            debugLog('webhook', 'info', 'change_field_ignored', 'skipped', `Ignoring change field "${change.field}"`, {
              field: change.field,
            });
          }
        }
      } else if (!entry.messaging?.length) {
        debugLog('webhook', 'warn', 'entry_empty', 'skipped', `Entry ${entry.id} has no changes and no messaging`, {
          hint: 'Likely a read-receipt or unsupported event. Check the per-account subscription includes "comments".',
        });
      }

      if (entry.messaging) {
        for (const messaging of eligible) {
          try {
            enqueued += await processDmEvent(igAccount.id as string, entry.id, messaging);
          } catch (error) { failed(error); }
        }
      }
    } catch (error) { failed(error); }
  }
  // Keep the durable receipt for retry. Respect STOP storage failures within an entry.
  if (failures) throw firstError;
  return enqueued;
}

async function processCommentEvent(
  instagramAccountId: string,
  igAccountIgsid: string,
  comment: MetaCommentChangeValue,
  entryTime: number,
  deliverySince: number
): Promise<number> {
  const debugLog = accountDebugLog(instagramAccountId);
  // Meta occasionally sends comment events without text (sticker/GIF/emoji-only)
  // or without from/media. Never let a malformed event crash the whole batch.
  if (!comment?.id || !comment.from?.id || !comment.media?.id) {
    debugLog('webhook', 'warn', 'comment_event', 'skipped', `Comment ${comment?.id} has no author/media - ignored`, {
      commentId: comment?.id,
    });
    return 0;
  }
  const commentText = comment.text ?? '';

  // Never react to the account's own comments (self-trigger loop guard)
  if (comment.from.id === igAccountIgsid) {
    debugLog('webhook', 'info', 'comment_event', 'skipped', 'Comment authored by the connected account itself - ignored', {});
    return 0;
  }

  // Meta may omit comment.timestamp on IG comment webhooks - fall back to entry.time
  const triggerTimestamp = (comment.timestamp ?? entryTime) * 1000;
  const eventAgeMs = Date.now() - triggerTimestamp;

  debugLog('webhook', 'info', 'comment_event', 'processing', `Comment received: "${commentText.slice(0, 80)}"`, {
    commentId: comment.id,
    commenterId: comment.from.id,
    commenterUsername: comment.from.username ?? null,
    postId: comment.media.id,
    ageSeconds: Math.round(eventAgeMs / 1000),
  });

  if (!Number.isSafeInteger(triggerTimestamp) || triggerTimestamp < deliverySince || eventAgeMs < -60000 || eventAgeMs >= 24 * 60 * 60 * 1000) {
    debugLog('webhook', 'warn', 'window_check', 'skipped', `Comment outside enabled delivery window`, {});
    return 0;
  }

  const db = createServiceClient();
  const { data: automations, error } = await db
    .from('automations')
    .select('id, post_id, keywords')
    .eq('instagram_account_id', instagramAccountId)
    .eq('type', 'comment_dm')
    .eq('is_active', true);

  if (error) {
    debugLog('webhook', 'error', 'automations_fetch', 'error', `DB error fetching automations: ${error.message}`, {});
    throw new Error('Automation lookup failed');
  }
  if (!automations?.length) {
    debugLog('webhook', 'info', 'automations_fetch', 'skipped', 'No active comment_dm automations for this account', {});
    return 0;
  }

  debugLog('webhook', 'info', 'automations_fetch', 'ok', `Checking ${automations.length} active automation(s)`, {
    automationIds: automations.map((a) => a.id),
  });

  let enqueued = 0;
  let capturedAutomationId: string | null = null;
  for (const automation of automations.sort((a, b) => priority(b) - priority(a) || a.id.localeCompare(b.id))) {
    if (automation.post_id && automation.post_id !== comment.media.id) {
      debugLog('webhook', 'info', 'post_filter', 'skipped', `Automation ${automation.id}: different post`, {
        automationId: automation.id,
      });
      continue;
    }

    const anyLink = isCommentLink(automation.keywords);
    if (comment.parent_id && !anyLink) continue;
    if (!automation.keywords?.length || automation.keywords.includes('*ANY*')) continue;
    if (!anyLink && !keywordMatches(commentText, automation.keywords as string[] | null)) {
      debugLog('webhook', 'info', 'keyword_match', 'skipped', `Automation ${automation.id}: no keyword match`, {
        automationId: automation.id,
        keywords: automation.keywords ?? null,
      });
      continue;
    }

    debugLog('webhook', 'info', 'keyword_match', 'ok', `Automation ${automation.id}: keyword matched - enqueuing`, {
      automationId: automation.id,
    });

    const payload: AutoDmJobPayload = {
      automationId: automation.id as string,
      instagramAccountId,
      igAccountIgsid,
      triggerType: 'comment',
      triggerUserId: comment.from.id,
      triggerUsername: comment.from.username ?? null,
      triggerEventId: comment.id,
      triggerTimestamp,
      postId: comment.media.id,
      commentText,
      messageText: null,
    };

    const jobId = await enqueueJob('auto_dm', payload, `comment_${instagramAccountId}_${comment.media.id}_${comment.from.id}`);
    if (jobId) {
      enqueued += 1;
      capturedAutomationId = capturedAutomationId ?? (automation.id as string);
      debugLog('webhook', 'info', 'job_enqueued', 'ok', `AutoDM job enqueued - ${jobId}`, { jobId });
    }
    break;
  }

  if (enqueued > 0) {
    recordContactInteraction({
      instagramAccountId,
      audienceIgUserId: comment.from.id,
      username: comment.from.username ?? null,
      triggerType: 'comment',
      automationId: capturedAutomationId,
    });
  }
  return enqueued;
}

async function processDmEvent(
  instagramAccountId: string,
  igAccountIgsid: string,
  messaging: MetaWebhookMessaging
): Promise<number> {
  const debugLog = accountDebugLog(instagramAccountId);
  // Filter echoes (our own sends), read receipts, delivery receipts
  if (messaging.message?.is_echo || messaging.read || messaging.delivery) {
    const kind = messaging.message?.is_echo ? 'echo' : messaging.read ? 'read_receipt' : 'delivery_receipt';
    debugLog('webhook', 'info', 'dm_event_filtered', 'skipped', `DM event filtered - ${kind}`, { kind });
    return 0;
  }
  // Self-messaging loop guard
  if (messaging.sender.id === messaging.recipient.id) return 0;

  const message = messaging.message;
  const triggerTimestamp = messaging.timestamp;
  const eventAgeMs = Date.now() - triggerTimestamp;

  debugLog('webhook', 'info', 'dm_event', 'processing', `DM received from ${messaging.sender.id}`, {
    senderId: messaging.sender.id,
    hasQuickReply: !!message?.quick_reply,
    hasPostback: !!messaging.postback,
  });

  if (!Number.isFinite(eventAgeMs) || eventAgeMs < -60000 || eventAgeMs > MAX_EVENT_AGE_MS) {
    debugLog('webhook', 'warn', 'window_check', 'skipped', `DM event ${Math.round(eventAgeMs / 3600000)}h old - beyond window`, {});
    return 0;
  }

  const db = createServiceClient();

  // ── Priority: session button tap (quick_reply OR postback) ───────────────
  // Both carry "SESSION_{uuid}_STEP_{n}". NEVER route on message.text - the
  // visible label could collide across automations.
  const tapPayload = messaging.message?.quick_reply?.payload ?? messaging.postback?.payload;
  if (tapPayload) {
    const sessionMatch = /^SESSION_([0-9a-f-]+)_STEP_(\d+)$/i.exec(tapPayload);
    if (sessionMatch) {
      const sessionId = sessionMatch[1] as string;
      const sessionStep = parseInt(sessionMatch[2] as string, 10);
      const eventMid = message?.mid ?? `postback_${messaging.sender.id}_${triggerTimestamp}`;
      const eventText = message?.text ?? messaging.postback?.title ?? null;

      debugLog('webhook', 'info', 'quick_reply_tap', 'processing', `Button tap - session ${sessionId} step ${sessionStep}`, {
        sessionId,
        sessionStep,
        senderId: messaging.sender.id,
      });

      const { data: session, error: sessionError } = await db
        .from('automation_sessions')
        .select('id, automation_id, completed, expires_at, source_post_id')
        .eq('id', sessionId)
        .eq('instagram_account_id', instagramAccountId)
        .eq('audience_ig_user_id', messaging.sender.id)
        .maybeSingle();

      if (sessionError) {
        logger.error({ err: sessionError, sessionStep }, 'Button tap session lookup failed');
        debugLog('webhook', 'error', 'session_lookup', 'error', `DB error fetching session: ${sessionError.message}`, {
          sessionId,
        });
        // A session button must never trigger unrelated keyword automations.
        throw new Error(`Session lookup failed: ${sessionError.message}`);
      } else if (!session) {
        logger.warn({ sessionStep }, 'Button tap ignored because its session was not found');
        debugLog('webhook', 'warn', 'session_lookup', 'skipped', `Session ${sessionId} not found - tap ignored`, { sessionId });
        return 0;
      } else if (session.completed || new Date(session.expires_at as string) < new Date()) {
        logger.warn({ sessionStep, completed: !!session.completed }, 'Button tap ignored because its session is completed or expired');
        debugLog('webhook', 'info', 'session_lookup', 'skipped',
          `Session ${sessionId} is ${session.completed ? 'completed' : 'expired'} - tap ignored`, { sessionId });
        return 0;
      } else {
        const followUpPayload: AutoDmJobPayload = {
          automationId: session.automation_id as string,
          instagramAccountId,
          igAccountIgsid,
          triggerType: 'dm_reply_followup',
          triggerUserId: messaging.sender.id,
          triggerEventId: eventMid,
          triggerTimestamp,
          postId: session.source_post_id ?? null,
          commentText: null,
          messageText: eventText,
          isFollowUp: true,
          sessionExpiresAtMs: Date.parse(session.expires_at as string),
          sessionId,
          sessionStep,
        };
        const jobId = await enqueueJob('follow_up', followUpPayload, `followup_${sessionId}_${sessionStep}_${eventMid}`);
        if (jobId) {
          logger.info({ sessionStep, jobId }, 'Button tap queued for follow-up delivery');
        } else {
          logger.warn({ sessionStep }, 'Button tap was not queued (duplicate event)');
        }
        debugLog('webhook', 'info', 'job_enqueued', jobId ? 'ok' : 'skipped', `Follow-up job ${jobId ? `enqueued (${jobId})` : 'duplicate - ignored'}`, {
          sessionId,
          sessionStep,
        });
        if (jobId) {
          recordContactInteraction({
            instagramAccountId,
            audienceIgUserId: messaging.sender.id,
            triggerType: 'button',
            automationId: session.automation_id as string,
          });
        }
        return jobId ? 1 : 0;
      }
    }
  }

  // ── Keyword matching - story replies vs plain DMs ────────────────────────
  // A story reply arrives as a normal messaging event with message.reply_to.story
  // set. It routes ONLY to story_reply automations; plain DMs route ONLY to
  // dm_reply automations - one event never fires both types.
  const mention = isMention(messaging);
  if (!message?.mid || (!mention && !message.text)) {
    debugLog('webhook', 'info', 'dm_event', 'skipped', 'DM has no text - skipping keyword match', {});
    return 0;
  }

  const isStoryReply = !mention && !!message.reply_to?.story;
  const automationType = mention ? 'story_mention' : isStoryReply ? 'story_reply' : 'dm_reply';
  const triggerType = isStoryReply ? 'story_reply' : 'dm';

  if (isStoryReply) {
    debugLog('webhook', 'info', 'story_reply_event', 'processing', `Story reply received: "${message.text?.slice(0, 60)}"`, {
      senderId: messaging.sender.id,
      storyId: message.reply_to?.story?.id ?? null,
    });
  }

  const { data: automations, error } = await db
    .from('automations')
    .select('id, keywords, dm_cooldown_minutes')
    .eq('instagram_account_id', instagramAccountId)
    .eq('type', automationType)
    .eq('is_active', true);

  if (error) {
    debugLog('webhook', 'error', 'automations_fetch', 'error', `DB error fetching ${automationType} automations: ${error.message}`, {});
    throw new Error('Automation lookup failed');
  }
  if (!automations?.length) {
    debugLog('webhook', 'info', 'automations_fetch', 'skipped', `No active ${automationType} automations`, {});
    return 0;
  }

  let enqueued = 0;
  let capturedAutomationId: string | null = null;
  for (const automation of automations.sort((a, b) => priority(b) - priority(a) || a.id.localeCompare(b.id))) {
    if (!mention && (!automation.keywords?.length || automation.keywords.includes('*ANY*'))) continue;
    if (!mention && !keywordMatches(message.text ?? "", automation.keywords as string[] | null)) {
      debugLog('webhook', 'info', 'keyword_match', 'skipped', `${automationType} ${automation.id}: no keyword match`, {
        automationId: automation.id,
      });
      continue;
    }

    debugLog('webhook', 'info', 'keyword_match', 'ok', `${automationType} ${automation.id}: matched - enqueuing`, {
      automationId: automation.id,
    });

    const payload: AutoDmJobPayload = {
      automationId: automation.id as string,
      instagramAccountId,
      igAccountIgsid,
      triggerType,
      triggerUserId: messaging.sender.id,
      triggerUsername: null,
      dmCooldownMinutes: mention || isStoryReply ? null : automation.dm_cooldown_minutes ?? null,
      triggerEventId: message.mid,
      triggerTimestamp,
      postId: null,
      commentText: null,
      messageText: message.text ?? null,
    };
    const jobId = await enqueueJob('auto_dm', payload, `dm_${instagramAccountId}_${message.mid}`);
    if (jobId) {
      enqueued += 1;
      capturedAutomationId = capturedAutomationId ?? (automation.id as string);
    }
    break;
  }

  if (enqueued > 0) {
    recordContactInteraction({
      instagramAccountId,
      audienceIgUserId: messaging.sender.id,
      triggerType: isStoryReply ? 'story_reply' : 'dm',
      automationId: capturedAutomationId,
    });
  }

  if (enqueued === 0 && automations.length > 0) {
    logger.debug({ senderId: messaging.sender.id, automationType }, 'Message matched no automations');
  }
  return enqueued;
}

