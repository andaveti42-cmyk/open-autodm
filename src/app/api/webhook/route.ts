/**
 * Meta webhook endpoint.
 *
 * GET  → subscription verification challenge (Meta portal setup)
 * POST → live events (comments, DMs, postbacks)
 *
 * Non-negotiable contract with Meta:
 *  1. HMAC-SHA256 signature verified over the RAW body BEFORE any processing.
 *  2. Persist signed events before acknowledgement. Route them in after().
 */

import { recordFaults } from '@/lib/ops';
import { after } from 'next/server';
import { getMetaSettings } from '@/lib/settings';
import { hmacSha256Hex, safeCompare } from '@/lib/crypto';
import { drainInbox, persistWebhook } from '@/lib/automation/inbox';
import { processDueJobs } from '@/lib/automation/engine';
import { createLogger } from '@/lib/logger';
import { debugLog } from '@/lib/debugLog';
import type { MetaWebhookBody } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const logger = createLogger('webhook-route');

// ── GET /api/webhook - Meta verification challenge ──────────────────────────
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const mode = url.searchParams.get('hub.mode');
  const challenge = url.searchParams.get('hub.challenge');
  const verifyToken = url.searchParams.get('hub.verify_token');

  const settings = await getMetaSettings();

  if (mode === 'subscribe' && settings && verifyToken && challenge && safeCompare(verifyToken, settings.webhookVerifyToken)) {
    debugLog('webhook', 'info', 'webhook_verify', 'ok', 'Meta webhook verification successful', {});
    return new Response(challenge ?? '', { status: 200 });
  }

  debugLog('webhook', 'warn', 'webhook_verify', 'error', 'Webhook verification failed - token mismatch or setup incomplete', {
    mode,
    configured: !!settings,
  });
  return Response.json({ error: 'Forbidden' }, { status: 403 });
}

// ── POST /api/webhook - live events ─────────────────────────────────────────
export async function POST(request: Request): Promise<Response> {
  const claimUntil = Date.now() + 26000;
  const signature = request.headers.get('x-hub-signature-256');
  const rawBody = Buffer.from(await request.arrayBuffer());

  debugLog('webhook', 'info', 'webhook_received', 'processing', 'POST /api/webhook received from Meta', {
    hasSignature: !!signature,
    bytes: rawBody.length,
  });

  if (!signature) {
    debugLog('webhook', 'error', 'signature_check', 'error', 'Missing x-hub-signature-256 header', {});
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  const settings = await getMetaSettings();
  if (!settings) {
    // Setup wizard not completed - we cannot verify anything. Reject.
    debugLog('webhook', 'error', 'signature_check', 'error', 'Meta credentials not configured - complete the Setup Wizard first', {});
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Meta signs with the Instagram app secret for IG-Login apps and the
  // Facebook app secret for FB-Login apps. Accept a match against either
  // configured secret - avoids a config guess that silently kills webhooks.
  const signingSecrets = [settings.metaAppSecret, settings.metaFbAppSecret].filter(
    (s): s is string => Boolean(s)
  );
  const bodyBuffer = rawBody;
  const signatureValid = signingSecrets.some((secret) =>
    safeCompare(signature, `sha256=${hmacSha256Hex(secret, bodyBuffer)}`)
  );
  if (!signatureValid) {
    logger.warn({}, 'Webhook signature verification FAILED - rejecting');
    debugLog('webhook', 'error', 'signature_check', 'error',
      'HMAC-SHA256 signature mismatch - request rejected', {
        hint: 'If this keeps happening on real events, add your Facebook App Secret in the Setup Wizard - some Meta apps sign webhooks with it instead of the Instagram app secret.',
      });
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  debugLog('webhook', 'info', 'signature_check', 'ok', 'HMAC-SHA256 signature verified', {});

  let body: MetaWebhookBody;
  try {
    body = JSON.parse(rawBody.toString('utf8')) as MetaWebhookBody;
  } catch {
    // Signed but unparseable - acknowledge so Meta doesn't retry forever.
    return Response.json({ status: 'ignored' }, { status: 200 });
  }

  if (body?.object !== 'instagram' || !Array.isArray(body.entry)) {
    return Response.json({ status: 'ignored' });
  }
  let receipt: string;
  try {
    receipt = await persistWebhook(body);
  } catch {
    logger.error({}, 'Webhook storage unavailable');
    return Response.json({ status: 'unavailable' }, { status: 503 });
  }
  after(async () => {
    const faults:string[] = [];
    try {
      const inbox = await drainInbox(receipt);
      if (inbox.failed) faults.push('webhook routing');
    } catch { faults.push('webhook claim'); }
    try {
      const jobs = await processDueJobs(5,claimUntil);
      if (jobs.interrupted) faults.push('queue transition');
      if (jobs.failed) faults.push('delivery job failed');
    } catch { faults.push('queue claim'); }
    if (faults.length) {
      logger.error({faults}, 'Webhook background processing incomplete');
      try { await recordFaults(faults); }
      catch { logger.error({}, 'Could not persist webhook incident'); }
    }
  });

  return Response.json({ status: 'ok' }, { status: 200 });
}
