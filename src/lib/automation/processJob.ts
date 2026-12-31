import { isCommentLink, commentFlowError } from '@/lib/automation/commentLink';
import { sendSessionStep, committedSteps, continuations, DeliveryStop, DeliveryWait, replyAfterDm } from '@/lib/instagram/delivery';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/service';
import { createLogger } from '@/lib/logger';
import { debugLog, accountDebugLog } from '@/lib/debugLog';
import { decrypt } from '@/lib/crypto';
import { getEnv } from '@/lib/env';
import type { AutoDmJobPayload, AutomationRow, InstagramAccountRow, DMResponse, JobQueueRow } from '@/lib/types';
import {
  sendInstagramDm,
  sendInstagramLinkButtonDm,
  sendInstagramCardDm,
  sendAskToFollowDm,
  getAudienceProfile,
  type DmRecipient,
} from '@/lib/instagram/api';
import { updateContactProfile } from '@/lib/automation/contacts';
import { getFollowUpResponses, hasResponseContent } from '@/lib/automation/responses';
import { renderTemplate } from '@/lib/automation/personalize';

/** Sends a single configured response (text w/ optional link button, or card). */
async function sendOneResponse(
  igAccountIgsid: string,
  recipient: DmRecipient,
  audienceId: string,
  response: DMResponse,
  username: string | null | undefined,
  accessToken: string
): Promise<void> {
  if (response.type === 'card') {
    const cardImageUrl = response.cardImage?.startsWith('http') ? response.cardImage : undefined;
    await sendInstagramCardDm(igAccountIgsid, audienceId, accessToken, {
      title: response.cardTitle ?? response.content,
      ...(cardImageUrl !== undefined ? { imageUrl: cardImageUrl } : {}),
      ...(response.cardSubtitle !== undefined ? { subtitle: response.cardSubtitle } : {}),
      ...(response.cardButtons !== undefined
        ? { buttons: response.cardButtons.map((b) => ({ title: b.title, url: b.link })) }
        : {}),
    });
    return;
  }

  const messageText = renderTemplate(response.content?.trim() ?? '', username)
    || response.buttonTitle?.trim() || 'Open link';
  const link = response.buttonLink?.trim();
  if (link) {
    const buttonTitle = response.buttonTitle?.trim() || 'Open link';
    await sendInstagramLinkButtonDm(igAccountIgsid, recipient, messageText, buttonTitle, link, accessToken);
  } else {
    await sendInstagramDm(igAccountIgsid, recipient, messageText, accessToken);
  }
}

// Save the unsent suffix on the leased job so a retry skips the opening DM.
async function deliverRemaining(
  db: SupabaseClient, payload: AutoDmJobPayload, responses: DMResponse[],
  accessToken: string, job?: JobQueueRow
): Promise<void> {
  const remaining = responses.filter(hasResponseContent);
  async function checkpoint() {
    if (!job || committedSteps.delete(job)) return;
    const { data, error } = await db.from('job_queue')
      .update({ payload: { ...payload, remainingResponses: [...remaining] } })
      .eq('id', job.id).eq('status', 'processing').eq('locked_at', job.locked_at)
      .select('id').single();
    if (error || !data) throw new DeliveryUnconfirmed('Could not save delivery progress');
  }
  if (!payload.remainingResponses) await checkpoint();
  while (remaining.length) {
    if (job) continuations.set(job, remaining.slice(1));
    await sendOneResponse(payload.igAccountIgsid,
      { id: payload.triggerUserId }, payload.triggerUserId, remaining[0]!, payload.triggerUsername, accessToken);
    remaining.shift();
    await checkpoint();
  }
}

const logger = createLogger('worker');

/** Meta's DM window: only message users who engaged within the last 24h. */
const MAX_EVENT_AGE_MS = 24 * 60 * 60 * 1000;

export class DeliveryUnconfirmed extends Error {}

/** Thrown when the account's circuit breaker is open - engine delays the job. */
// Only failures at known pre-send checks can request automatic retry.
export class RetryableCheck extends Error {}

export class AccountOnPause extends Error {
  constructor(public readonly resumeAtMs: number) {
    super('Account is paused by the safety circuit breaker');
    this.name = 'AccountOnPause';
  }
}

/** Circuit breaker: skip sends while the account is paused. */
function assertAccountNotPaused(account: InstagramAccountRow): void {
  if (account.paused_until && new Date(account.paused_until).getTime() > Date.now()) {
    debugLog('worker', 'warn', 'circuit_breaker', 'skipped',
      `Account @${account.username ?? account.id} is paused until ${account.paused_until} (${account.pause_reason ?? 'policy block'})`,
      { accountId: account.id, pausedUntil: account.paused_until });
    throw new AccountOnPause(new Date(account.paused_until).getTime());
  }
}

export async function processAutoDmJob(payload: AutoDmJobPayload, attempt: number, job?: JobQueueRow): Promise<void> {
  const debugLog = accountDebugLog(payload.instagramAccountId);
  const db = createServiceClient();
  const env = getEnv();

  debugLog('worker', 'info', 'job_started', 'processing', `AutoDM job started - ${payload.triggerType} trigger`, {
    automationId: payload.automationId,
    triggerType: payload.triggerType,
    triggerUserId: payload.triggerUserId,
    triggerEventId: payload.triggerEventId,
    attempt,
  });

  // ── 1: 24-hour window ────────────────────────────────────────────────────
  const eventAge = Date.now() - payload.triggerTimestamp;
  if (!Number.isFinite(eventAge)) throw new DeliveryStop('Invalid event timestamp');
  if (eventAge >= MAX_EVENT_AGE_MS) {
    debugLog('worker', 'warn', 'window_check', 'skipped', `Event ${Math.round(eventAge / 3600000)}h old - outside 24h DM window`, {
      ageHours: Math.round(eventAge / 3600000),
    });
    await markJobStatus(db, payload, 'skipped', 'Event outside 24-hour DM window');
    return;
  }

  if (!payload.remainingResponses) {
    // ── 2: Dedup (application-level; DB unique constraints are the backstop) ─
    const { data: existingLog, error: eventError } = await db
      .from('dm_sent_log')
      .select('id')
      .eq('automation_id', payload.automationId)
      .eq('trigger_event_id', payload.triggerEventId)
      .maybeSingle();
    if (eventError) throw new RetryableCheck('Event dedup lookup failed');
    if (existingLog) {
      debugLog('worker', 'info', 'dedup_check', 'skipped', `Event ${payload.triggerEventId} already processed`, {});
      await markJobStatus(db, payload, 'skipped', 'Duplicate event', undefined, true);
      return;
    }

  }

  // ── 3: Load automation + account, verify circuit breaker ─────────────────
  const { data: automation, error: lookupError } = await db
    .from('automations')
    .select('*')
    .eq('id', payload.automationId)
    .eq('instagram_account_id', payload.instagramAccountId)
    .eq('is_active', true)
    .maybeSingle<AutomationRow>();
  if (lookupError) throw new RetryableCheck('Automation lookup failed');
  if (!automation) {
    debugLog('worker', 'warn', 'automation_fetch', 'skipped', `Automation ${payload.automationId} not found or inactive`, {});
    await markJobStatus(db, payload, 'skipped', 'Automation not found or inactive');
    return;
  }

  const commentLink = payload.triggerType === 'comment' && automation.type === 'comment_dm' &&
    isCommentLink(automation.keywords);
  if (commentLink && (automation.dm_opening_message_button_link || commentFlowError(
      automation.dm_opening_message_enabled, automation.dm_opening_message, automation.dm_opening_message_button_title,
      automation.ask_to_follow_enabled, automation.dm_responses))) {
    throw new DeliveryStop('Invalid comment flow');
  }
  if (!payload.remainingResponses && !commentLink) {
    const { data: previous, error } = await db.from('dm_sent_log')
      .select('sent_at').eq('automation_id', payload.automationId)
      .eq('trigger_user_id', payload.triggerUserId)
      .order('sent_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw new RetryableCheck('Audience dedup lookup failed');
    if (previous) {
      const minutes = automation.dm_cooldown_minutes;
      if (payload.triggerType !== 'dm' || automation.type !== 'dm_reply' || !minutes ||
          minutes !== payload.dmCooldownMinutes) {
        await markJobStatus(db, payload, 'skipped', 'User already received this automation');
        return;
      }
      // Compare the incoming event time, never the worker's delayed execution time.
      if (!(payload.triggerTimestamp >= Date.parse(previous.sent_at) + minutes * 60000)) {
        await markJobStatus(db, payload, 'skipped', 'DM received during cooldown');
        return;
      }
    }
  }

  const { data: igAccount, error: accountError } = await db
    .from('instagram_accounts')
    .select('*')
    .eq('id', payload.instagramAccountId)
    .eq('is_active', true)
    .maybeSingle<InstagramAccountRow>();
  if (accountError) throw new RetryableCheck('Account lookup failed');
  if (!igAccount) {
    debugLog('worker', 'error', 'ig_account_fetch', 'error', `IG account ${payload.instagramAccountId} not found`, {});
    throw new Error('Instagram account not found or inactive');
  }

  assertAccountNotPaused(igAccount);

  if (payload.remainingResponses) {
    if (payload.triggerType === 'comment') throw new DeliveryStop('Interaction required');
    const token = decrypt(igAccount.access_token_encrypted, env.TOKEN_ENCRYPTION_KEY);
    return deliverRemaining(db, payload, payload.remainingResponses, token, job);
  }

  // Decrypt token ─────────────────────────────────────────────────────
  let accessToken: string;
  try {
    accessToken = decrypt(igAccount.access_token_encrypted, env.TOKEN_ENCRYPTION_KEY);
  } catch {
    debugLog('worker', 'error', 'token_decrypt', 'error', 'Token decryption failed - TOKEN_ENCRYPTION_KEY mismatch?', {});
    throw new Error('Token decryption failed');
  }

  await markJobStatus(db, payload, 'processing', null);

  const acknowledgeComment = async () => {
    if (commentLink && automation.comment_reply_options?.length) {
      try {
        await replyAfterDm(payload.triggerEventId, accessToken, automation.comment_reply_options);
      } catch {
        logger.warn({ jobId: payload.triggerEventId }, 'Optional public reply failed after DM');
      }
    }
  };
  // Compose + send the opening DM ─────────────────────────────────────
  if (!automation.dm_opening_message_enabled || !automation.dm_opening_message.trim()) {
    // Opening message is off - the FIRST response becomes the initial DM.
    const responses = automation.dm_responses ?? [];
    const firstResponse = responses.find(hasResponseContent);
    if (!firstResponse) {
      debugLog('worker', 'info', 'opening_dm', 'skipped', 'Opening DM disabled and no responses configured - nothing to send', {});
      await markJobStatus(db, payload, 'skipped', 'DM disabled');
      return;
    }

    // Comment triggers deliver the initial contact via private reply.
    if (payload.triggerType === 'comment' && firstResponse.type === 'card') {
      throw new DeliveryStop('Use a text private reply before sending a card');
    }
    const directRecipient: DmRecipient =
      payload.triggerType === 'comment' && payload.triggerEventId && firstResponse.type !== 'card'
        ? { commentId: payload.triggerEventId }
        : { id: payload.triggerUserId };

    debugLog('worker', 'info', 'opening_dm', 'processing', 'Opening message off - sending first response directly', {
      recipientId: payload.triggerUserId,
      viaPrivateReply: 'commentId' in directRecipient,
    });

    const tail = responses.filter(hasResponseContent).slice(1);
    if (job && payload.triggerType !== 'comment' && tail.length) continuations.set(job, tail);
    try {
      await sendOneResponse(
        payload.igAccountIgsid,
        directRecipient,
        payload.triggerUserId,
        firstResponse,
        payload.triggerUsername,
        accessToken
      );
    } catch (err) {
      await markJobStatus(db, payload, err instanceof DeliveryWait ? 'queued' : 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }

    const { error: directLogError } = await db.from('dm_sent_log').upsert({
      instagram_account_id: payload.instagramAccountId,
      automation_id: payload.automationId,
      trigger_user_id: payload.triggerUserId,
      trigger_event_id: payload.triggerEventId,
    }, { onConflict: 'automation_id,trigger_event_id', ignoreDuplicates: true });
    if (directLogError && directLogError.code !== '23505') {
      logger.error({ err: directLogError }, 'Failed to insert dm_sent_log entry (direct response)');
    }
    await markJobStatus(db, payload, 'sent', null, new Date());
    await acknowledgeComment();
    await db.rpc('increment_automation_dms_sent', { automation_id: payload.automationId });
    if (payload.triggerType !== 'comment') {
      await deliverRemaining(db, payload, responses.filter(hasResponseContent).slice(1), accessToken, job);
    }
    debugLog('worker', 'info', 'job_completed', 'ok', `Direct response delivered to ${payload.triggerUserId}`, {
      automationId: payload.automationId,
    });
    return;
  }

  const hasQuickReply = !!automation.dm_opening_message_button_title?.trim();
  let sessionId: string | null = null;
  let quickReplyPayload: string | undefined;

  if (hasQuickReply) {
    if (payload.triggerType === 'dm' && automation.dm_cooldown_minutes) {
      const { error } = await db.from('automation_sessions').update({ completed: true })
        .eq('automation_id', payload.automationId).eq('instagram_account_id', payload.instagramAccountId)
        .eq('audience_ig_user_id', payload.triggerUserId).eq('completed', false)
        .lte('expires_at', new Date().toISOString());
      if (error) throw new RetryableCheck('Could not expire previous button session');
    }
    // Session row FIRST - its ID is the routing key embedded in the button payload.
    const expiresAt = new Date(Date.now() + MAX_EVENT_AGE_MS);
    const { data: session, error: sessionError } = await db
      .from('automation_sessions')
      .insert({
        automation_id: payload.automationId,
        instagram_account_id: payload.instagramAccountId,
        audience_ig_user_id: payload.triggerUserId,
        ...(commentLink ? {source_comment_id: payload.triggerEventId} : {}),
        source_post_id: payload.postId ?? null,
        current_step: 1,
        response_snapshot: getFollowUpResponses(automation),
        completed: false,
        expires_at: expiresAt.toISOString(),
      })
      .select('id')
      .single();

    if (sessionError) {
      if (sessionError.code === '23505') {
        debugLog('worker', 'info', 'session_create', 'skipped', `Active session already exists for ${payload.triggerUserId}`, {});
        await markJobStatus(db, payload, 'skipped', 'Session already active');
        return;
      }
      debugLog('worker', 'error', 'session_create', 'error', 'Session insert failed - delaying DM until its button can be routed', {
        error: sessionError.message,
      });
      throw new Error(`Session creation failed: ${sessionError.message}`);
    } else {
      sessionId = session.id as string;
      quickReplyPayload = `SESSION_${sessionId}_STEP_1`;
      debugLog('worker', 'info', 'session_create', 'ok', `Session created - id=${sessionId}`, { sessionId });
    }
  }

  const messageText = renderTemplate(automation.dm_opening_message.trim(), payload.triggerUsername);
  const openingLink = automation.dm_opening_message_button_link?.trim();

  const recipient: DmRecipient =
    payload.triggerType === 'comment' && payload.triggerEventId
      ? { commentId: payload.triggerEventId }
      : { id: payload.triggerUserId };

  debugLog('worker', 'info', 'opening_dm', 'processing', `Sending opening DM to ${payload.triggerUserId}`, {
    recipientId: payload.triggerUserId,
    viaPrivateReply: 'commentId' in recipient,
    hasQuickReply,
    sessionId,
  });

  let messageId: string;
  if (job && payload.triggerType !== 'comment' && !sessionId && automation.dm_responses?.length) {
    continuations.set(job, automation.dm_responses.filter(hasResponseContent));
  }
  try {
    if (hasQuickReply && quickReplyPayload) {
      // 2-step flow: opening message + postback button ("Send me the link")
      messageId = await sendInstagramDm(payload.igAccountIgsid, recipient, messageText, accessToken, {
        title: automation.dm_opening_message_button_title!.trim(),
        payload: quickReplyPayload,
      });
    } else if (openingLink) {
      messageId = await sendInstagramLinkButtonDm(payload.igAccountIgsid, recipient, messageText,
        automation.dm_opening_message_button_title?.trim() || 'Open link', openingLink, accessToken);
    } else {
      messageId = await sendInstagramDm(payload.igAccountIgsid, recipient, messageText, accessToken);
    }
  } catch (err) {
    // Preserve a possibly delivered button on transport uncertainty.
    if (sessionId && !(err instanceof DeliveryStop)) {
      const { error } = await db.from('automation_sessions').delete().eq('id', sessionId);
      if (error) throw new DeliveryStop('Session cleanup failed');
    }
    await markJobStatus(db, payload, err instanceof DeliveryWait ? 'queued' : 'failed', err instanceof Error ? err.message : String(err));
    throw err;
  }

  // Record the send ───────────────────────────────────────────────────
  const { error: logError } = await db.from('dm_sent_log').upsert({
    instagram_account_id: payload.instagramAccountId,
    automation_id: payload.automationId,
    trigger_user_id: payload.triggerUserId,
    trigger_event_id: payload.triggerEventId,
  }, { onConflict: 'automation_id,trigger_event_id', ignoreDuplicates: true });
  if (logError && logError.code !== '23505') {
    logger.error({ err: logError }, 'Failed to insert dm_sent_log entry');
  }

  await markJobStatus(db, payload, 'sent', null, new Date());

  await acknowledgeComment();

  if (sessionId) {
    await db.from('dm_logs').insert({
      session_id: sessionId,
      direction: 'outbound',
      step: 1,
      message_text: messageText,
    });
  }

  const { error: counterError } = await db.rpc('increment_automation_dms_sent', {
    automation_id: payload.automationId,
  });
  if (counterError) logger.warn({ err: counterError }, 'Failed to increment DM counter');

  // 1-step flow: no reveal button (or session creation degraded) → there is
  // no tap coming, so deliver the configured responses right away.
  if (payload.triggerType !== 'comment' && !sessionId && automation.dm_responses?.length) {
    debugLog('worker', 'info', 'responses_send', 'processing',
      `No reveal button - delivering ${automation.dm_responses.length} response(s) immediately`, {
        responseCount: automation.dm_responses.length,
      });
    await deliverRemaining(db, payload, automation.dm_responses, accessToken, job);
  }

  // Contacts: DM/story webhooks don't carry a username - enrich it (and the
  // follow flag) from the profile API now that they've messaged us.
  if (payload.triggerType !== 'comment') {
    void getAudienceProfile(payload.triggerUserId, accessToken).then((p) => {
      if (p) {
        updateContactProfile({
          instagramAccountId: payload.instagramAccountId,
          audienceIgUserId: payload.triggerUserId,
          username: p.username,
          followsBusiness: p.followsBusiness,
        });
      }
    });
  }

  debugLog('worker', 'info', 'job_completed', 'ok', `Opening DM delivered to ${payload.triggerUserId}`, {
    automationId: payload.automationId,
    messageId,
    sessionId,
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Follow-up processor (quick-reply / postback tap)
// ═══════════════════════════════════════════════════════════════════════════

export async function processFollowUpDmJob(payload: AutoDmJobPayload): Promise<void> {
  const debugLog = accountDebugLog(payload.instagramAccountId);
  const db = createServiceClient();
  const env = getEnv();

  logger.info({ sessionStep: payload.sessionStep ?? null }, 'Follow-up button job started');

  debugLog('worker', 'info', 'followup_started', 'processing', `Follow-up job started - step ${payload.sessionStep}`, {
    sessionId: payload.sessionId ?? null,
    sessionStep: payload.sessionStep ?? null,
    triggerUserId: payload.triggerUserId,
  });

  if (!payload.sessionId) {
    debugLog('worker', 'warn', 'followup_started', 'error', 'Follow-up job has no sessionId - dropping', {});
    return;
  }

  // ── 1: Verify session ────────────────────────────────────────────────────
  const { data: session, error: sessionError } = await db
    .from('automation_sessions')
    .select('id, automation_id, instagram_account_id, audience_ig_user_id, current_step, expires_at, completed, response_cursor, response_snapshot')
    .eq('id', payload.sessionId)
    .maybeSingle();

  if (sessionError) throw new RetryableCheck('Session lookup failed');
  if (!session) {
    debugLog('worker', 'warn', 'session_verify', 'error', `Session ${payload.sessionId} not found`, {});
    return;
  }
  if (session.instagram_account_id !== payload.instagramAccountId
    || session.audience_ig_user_id !== payload.triggerUserId
    || session.automation_id !== payload.automationId) {
    debugLog('worker', 'warn', 'session_verify', 'skipped', 'Session does not belong to this account, audience member or automation', {});
    return;
  }
  if (session.completed as boolean) {
    debugLog('worker', 'info', 'session_verify', 'skipped', `Session ${payload.sessionId} already completed`, {});
    return;
  }
  if (new Date(session.expires_at as string) < new Date()) {
    debugLog('worker', 'warn', 'session_verify', 'skipped', `Session ${payload.sessionId} expired`, {});
    await db.from('automation_sessions').update({ completed: true }).eq('id', payload.sessionId);
    return;
  }

  const expectedStep = session.current_step as number;
  if (payload.sessionStep !== undefined && payload.sessionStep !== expectedStep) {
    debugLog('worker', 'warn', 'session_verify', 'skipped',
      `Step mismatch: tap says ${payload.sessionStep}, session expects ${expectedStep} - stale button tap`, {});
    return;
  }

  // ── 2: Load automation + account, breaker + rate limit ───────────────────
  const { data: automation, error: automationError } = await db
    .from('automations')
    .select('dm_responses, dm_opening_message_button_link, ask_to_follow_enabled, ask_to_follow_message, ask_to_follow_visit_profile_button, ask_to_follow_confirm_button')
    .eq('id', payload.automationId)
    .eq('is_active', true)
    .maybeSingle<AutomationRow>();
  if (automationError) {
    // A temporary database error must not be mistaken for an inactive or
    // missing automation. Returning here would complete the session and lose
    // the link the person explicitly requested with the button tap.
    logger.error({ err: automationError, sessionStep: payload.sessionStep ?? null }, 'Follow-up automation lookup failed; job will retry');
    throw new RetryableCheck('Follow-up automation lookup failed');
  }
  if (!automation) {
    logger.warn({ sessionStep: payload.sessionStep ?? null }, 'Follow-up skipped because automation is missing or inactive');
    debugLog('worker', 'warn', 'automation_fetch', 'skipped', `Automation ${payload.automationId} inactive - completing session`, {});
    await db.from('automation_sessions').update({ completed: true }).eq('id', payload.sessionId);
    return;
  }

  const { data: igAccount, error: accountError } = await db
    .from('instagram_accounts')
    .select('*')
    .eq('id', payload.instagramAccountId)
    .eq('is_active', true)
    .maybeSingle<InstagramAccountRow>();
  if (accountError) throw new RetryableCheck('Account lookup failed');
  if (!igAccount) {
    throw new Error('Instagram account not found');
  }

  assertAccountNotPaused(igAccount);

  let accessToken: string;
  try {
    accessToken = decrypt(igAccount.access_token_encrypted, env.TOKEN_ENCRYPTION_KEY);
  } catch {
    throw new Error('Token decryption failed');
  }

  // ── 3: Ask-to-follow gate (REAL follow check) ────────────────────────────
  // Instagram's User Profile API exposes is_user_follow_business for anyone
  // who has messaged the account - and a button tap IS a message, so we can
  // genuinely verify. Flow:
  //   step 1 tap → check: follower? deliver straight away : send ask card, step 2
  //   step 2 tap ("I'm following") → RE-CHECK: only deliver on confirmation
  if (automation.ask_to_follow_enabled && expectedStep === 1) {
    const audienceProfile = await getAudienceProfile(payload.triggerUserId, accessToken);
    const follows = audienceProfile?.followsBusiness ?? null;
    if (follows === null) throw new RetryableCheck('Follow status unavailable');
    updateContactProfile({
      instagramAccountId: payload.instagramAccountId,
      audienceIgUserId: payload.triggerUserId,
      username: audienceProfile?.username ?? null,
      followsBusiness: follows,
    });

    if (follows === false) {
      const confirmPayload = `SESSION_${payload.sessionId}_STEP_2`;
      const committed = await sendSessionStep(true, () => sendAskToFollowDm(payload.igAccountIgsid, payload.triggerUserId, accessToken, {
        message: automation.ask_to_follow_message,
        creatorUsername: igAccount.username ?? '',
        visitProfileButtonTitle: automation.ask_to_follow_visit_profile_button,
        confirmButtonTitle: automation.ask_to_follow_confirm_button,
        confirmPayload,
      }));

      if (!committed) {
        const { data: advanced, error: advanceError } = await db
          .from('automation_sessions')
          .update({ current_step: 2, last_activity_at: new Date().toISOString() })
          .eq('id', payload.sessionId).select('id').single();
        if (!advanced || advanceError) throw new DeliveryUnconfirmed('Could not confirm session step');
      }

      debugLog('worker', 'info', 'ask_to_follow_dm', 'ok', 'Not a follower - ask-to-follow card sent, session at step 2', {
        sessionId: payload.sessionId,
      });
      return;
    }

    debugLog('worker', 'info', 'follow_check', 'ok',
      'Follow confirmed',
      { sessionId: payload.sessionId, triggerUserId: payload.triggerUserId });
    // Fall through to responses
  }

  if (automation.ask_to_follow_enabled && expectedStep === 2) {
    const audienceProfile = await getAudienceProfile(payload.triggerUserId, accessToken);
    const follows = audienceProfile?.followsBusiness ?? null;
    if (follows === null) throw new RetryableCheck('Follow status unavailable');
    updateContactProfile({
      instagramAccountId: payload.instagramAccountId,
      audienceIgUserId: payload.triggerUserId,
      username: audienceProfile?.username ?? null,
      followsBusiness: follows,
    });

    if (follows === false) {
      // No repeated nudges. A fresh confirmation tap may recheck the profile.
      return;
    }

    debugLog('worker', 'info', 'follow_check', 'ok',
      'Follow confirmed',
      { sessionId: payload.sessionId });
    // Fall through to responses
  }

  // ── 4: Deliver dm_responses sequentially ─────────────────────────────────
  const responses: DMResponse[] = session.response_snapshot ?? getFollowUpResponses(automation);
  if (!session.response_snapshot) {
    const { data, error } = await db.from('automation_sessions').update({ response_snapshot: responses })
      .eq('id', payload.sessionId).select('id').single();
    if (error || !data) throw new DeliveryStop('Could not save response snapshot');
  }
  if (!responses.length) {
    logger.warn({ sessionStep: expectedStep }, 'Button tap found no follow-up response or link to send');
    debugLog('worker', 'warn', 'responses_send', 'skipped', 'Automation has 0 dm_responses - session completed with no content', {
      hint: 'Add at least one response (text or card) in the automation configuration',
    });
    await db.from('automation_sessions').update({ completed: true, last_activity_at: new Date().toISOString() }).eq('id', payload.sessionId);
    return;
  }

  debugLog('worker', 'info', 'responses_send', 'processing', `Sending ${responses.length} response(s) to ${payload.triggerUserId}`, {
    sessionId: payload.sessionId,
    responseCount: responses.length,
  });

  let lastMessageText = '';
  for (const [idx, response] of responses.entries()) {
    if (idx < (session.response_cursor ?? 0)) continue;
    const committed = await sendSessionStep(false, () => sendOneResponse(payload.igAccountIgsid, { id: payload.triggerUserId },
      payload.triggerUserId, response, payload.triggerUsername, accessToken));
    lastMessageText = response.cardTitle ?? response.content ?? 'Message';
    if (!committed) {
      const { error: checkpointError, data: saved } = await db.from('automation_sessions')
        .update({ response_cursor: idx + 1, completed: idx + 1 === responses.length,
          last_activity_at: new Date().toISOString() })
        .eq('id', payload.sessionId).eq('current_step', expectedStep).select('id').single();
      if (checkpointError || !saved) throw new DeliveryUnconfirmed('Sent response but failed to save progress');
    }

    logger.info({
      sessionStep: expectedStep,
      responseIndex: idx + 1,
      responseType: response.type,
      hasLink: response.type !== 'card' && !!response.buttonLink?.trim(),
    }, 'Follow-up response send completed');
    debugLog('worker', 'info', 'responses_send', 'ok', `Response ${idx + 1}/${responses.length} processed`, {
      responseIndex: idx + 1,
      type: response.type,
    });
  }

  // ── 5: Log + complete session ────────────────────────────────────────────
  if (payload.messageText) {
    await db.from('dm_logs').insert({
      session_id: payload.sessionId,
      direction: 'inbound',
      step: expectedStep,
      message_text: payload.messageText,
    });
  }
  if (lastMessageText) {
    await db.from('dm_logs').insert({
      session_id: payload.sessionId,
      direction: 'outbound',
      step: expectedStep,
      message_text: lastMessageText,
    });
  }

  await db
    .from('automation_sessions')
    .update({ completed: true, last_activity_at: new Date().toISOString() })
    .eq('id', payload.sessionId);

  await db.rpc('increment_automation_dms_sent', { automation_id: payload.automationId });

  debugLog('worker', 'info', 'session_completed', 'ok', `All responses delivered to ${payload.triggerUserId}`, {
    sessionId: payload.sessionId,
    step: expectedStep,
  });
}

// ── Helpers ─────────────────────────────────────────────────────────────────

type JobStatus = 'queued' | 'processing' | 'sent' | 'failed' | 'skipped';

export async function markJobStatus(
  db: SupabaseClient,
  payload: AutoDmJobPayload,
  status: JobStatus,
  errorMessage: string | null,
  sentAt?: Date,
  preserveExisting = false
): Promise<void> {
  const { error } = await db.from('dm_jobs').upsert(
    {
      automation_id: payload.automationId,
      instagram_account_id: payload.instagramAccountId,
      trigger_type: payload.triggerType,
      trigger_user_id: payload.triggerUserId,
      trigger_event_id: payload.triggerEventId,
      trigger_timestamp: new Date(payload.triggerTimestamp).toISOString(),
      status,
      error_message: errorMessage,
      sent_at: sentAt?.toISOString() ?? null,
    },
    { onConflict: 'automation_id,trigger_event_id', ignoreDuplicates: preserveExisting }
  );
  if (error) logger.warn({ err: error, status }, 'Failed to upsert dm_job status');
}
