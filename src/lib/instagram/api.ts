/**
 * Meta Graph API client for Instagram messaging.
 *
 * Battle-tested against the live Instagram API. Key facts this
 * module encodes (learned the hard way - do not "simplify" them away):
 *
 *  - Instagram Business Login tokens call graph.instagram.com, NOT graph.facebook.com.
 *  - Button templates (postback buttons) work on graph.instagram.com with
 *    Instagram Login user access tokens - used for the 2-step quick-reply flow.
 *  - Postback payloads carry "SESSION_{uuid}_STEP_{n}" - routing is ALWAYS by
 *    payload, never by visible button text.
 *  - Access tokens are decrypted at call time and never logged.
 */

import { createLogger } from '@/lib/logger';
import { debugLog } from '@/lib/debugLog';
import { guardedMessage } from '@/lib/instagram/delivery';

const logger = createLogger('instagram');

export const META_API_VERSION = 'v23.0';
const META_GRAPH_BASE = `https://graph.instagram.com/${META_API_VERSION}`;

interface MetaErrorResponse {
  error?: {
    message: string;
    type: string;
    code: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
}

export interface QuickReply {
  /** Visible button label - Meta limit: 20 characters */
  title: string;
  /** Hidden payload: "SESSION_{uuid}_STEP_{n}". The routing key. */
  payload: string;
}

/**
 * Who receives the message.
 *
 *  - { id }        → general messaging (requires the 24h engagement window)
 *  - { commentId } → one private reply, without follow-ups until interaction.
 */
export type DmRecipient = { id: string } | { commentId: string };

function recipientJson(recipient: DmRecipient): Record<string, string> {
  return 'commentId' in recipient ? { comment_id: recipient.commentId } : { id: recipient.id };
}

/** Sends a text DM (optionally with a postback button via button template). */
export async function sendInstagramDm(
  igAccountIgsid: string,
  recipient: DmRecipient,
  messageText: string,
  accessToken: string,
  quickReply?: QuickReply
): Promise<string> {
  let messageBody: Record<string, unknown>;
  if (quickReply?.title.trim()) {
    messageBody = {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: messageText.slice(0, 640), // button template text limit
          buttons: [
            {
              type: 'postback',
              title: quickReply.title.trim().slice(0, 20),
              payload: quickReply.payload,
            },
          ],
        },
      },
    };
  } else {
    messageBody = { text: messageText };
  }

  return guardedMessage(igAccountIgsid, accessToken, META_GRAPH_BASE + '/' + igAccountIgsid + '/messages',
    JSON.stringify({ recipient: recipientJson(recipient), message: messageBody }));
}

/** Send one link button. A rejected template requires review. */
export async function sendInstagramLinkButtonDm(
  igAccountIgsid: string,
  recipient: DmRecipient,
  messageText: string,
  buttonTitle: string,
  url: string,
  accessToken: string
): Promise<string> {

  const body = {
    recipient: recipientJson(recipient),
    message: {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: messageText.slice(0, 640),
          buttons: [{ type: 'web_url', url, title: buttonTitle.trim().slice(0, 20) || 'Open link' }],
        },
      },
    },
  };

  return guardedMessage(igAccountIgsid, accessToken, META_GRAPH_BASE + '/' + igAccountIgsid + '/messages',
    JSON.stringify(body));
}

/** Sends the ask-to-follow generic template (Visit Profile + confirm postback). */
export async function sendAskToFollowDm(
  igAccountIgsid: string,
  recipientIgsid: string,
  accessToken: string,
  options: {
    message: string;
    creatorUsername: string;
    visitProfileButtonTitle: string;
    confirmButtonTitle: string;
    confirmPayload: string;
  }
): Promise<string> {
  // Generic template title limit: 80 chars
  const title = options.message.length <= 80 ? options.message : options.message.slice(0, 77) + '…';

  const body = {
    recipient: { id: recipientIgsid },
    message: {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'generic',
          elements: [
            {
              title,
              buttons: [
                {
                  type: 'web_url',
                  url: `https://www.instagram.com/${options.creatorUsername}/`,
                  title: options.visitProfileButtonTitle.slice(0, 20),
                },
                {
                  type: 'postback',
                  payload: options.confirmPayload,
                  title: options.confirmButtonTitle.slice(0, 20),
                },
              ],
            },
          ],
        },
      },
    },
  };

  return guardedMessage(igAccountIgsid, accessToken, META_GRAPH_BASE + '/' + igAccountIgsid + '/messages',
    JSON.stringify(body));
}

/** Sends a card (generic template) DM with image/title/subtitle/URL buttons. */
export async function sendInstagramCardDm(
  igAccountIgsid: string,
  recipientIgsid: string,
  accessToken: string,
  card: { imageUrl?: string; title?: string; subtitle?: string; buttons?: { title: string; url: string }[] }
): Promise<string> {
  const element: Record<string, unknown> = {
    title: (card.title ?? '').slice(0, 80) || ' ',
  };
  if (card.subtitle) element['subtitle'] = card.subtitle.slice(0, 80);
  if (card.imageUrl) element['image_url'] = card.imageUrl;
  if (card.buttons?.length) {
    element['buttons'] = card.buttons.slice(0, 3).map((btn) => ({
      type: 'web_url',
      url: btn.url,
      title: btn.title.slice(0, 20),
    }));
  }

  return guardedMessage(igAccountIgsid, accessToken, META_GRAPH_BASE + '/' + igAccountIgsid + '/messages',
    JSON.stringify({
      recipient: { id: recipientIgsid },
      message: { attachment: { type: 'template', payload: { template_type: 'generic', elements: [element] } } },
    }));
}

/**
 * Instagram User Profile API - available for any user who has messaged the
 * business (always our case: a button tap IS a message). Exposes username and
 * `is_user_follow_business` - the same follow signal commercial tools use for
 * "require follow" gates.
 */
export interface AudienceProfile {
  username: string | null;
  followsBusiness: boolean | null;
}

export async function getAudienceProfile(
  audienceIgsid: string,
  accessToken: string
): Promise<AudienceProfile | null> {
  try {
    const res = await fetch(
      `${META_GRAPH_BASE}/${audienceIgsid}?fields=username,is_user_follow_business&access_token=${accessToken}`
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as MetaErrorResponse;
      debugLog('instagram', 'warn', 'profile_fetch_failed', 'error',
        `Profile fetch for ${audienceIgsid} failed - ${body.error?.code}: ${body.error?.message ?? `HTTP ${res.status}`}`,
        { audienceIgsid, httpStatus: res.status });
      return null;
    }
    const data = (await res.json()) as { username?: string; is_user_follow_business?: boolean };
    return {
      username: data.username ?? null,
      followsBusiness: typeof data.is_user_follow_business === 'boolean' ? data.is_user_follow_business : null,
    };
  } catch (err) {
    logger.warn({ audienceIgsid, err }, 'Profile fetch network error');
    return null;
  }
}

/**
 * Real follow check. Returns: true = follows · false = does not follow ·
 * null = unknown (API error / field unavailable). Callers must FAIL OPEN on
 * null - never block a legitimate person because the check itself hiccuped.
 */
export async function checkUserFollowsBusiness(
  audienceIgsid: string,
  accessToken: string
): Promise<boolean | null> {
  const profile = await getAudienceProfile(audienceIgsid, accessToken);
  const follows = profile?.followsBusiness ?? null;
  if (follows !== null) {
    debugLog('instagram', 'info', 'follow_check', 'ok',
      `Follow check: ${audienceIgsid} ${follows ? 'FOLLOWS' : 'does NOT follow'} the account`,
      { audienceIgsid, follows });
  }
  return follows;
}

/**
 * Subscribes an IG account to webhook fields. Meta requires this per-account
 * call in addition to the app-level webhook URL - without it, NO events fire.
 */
export const WEBHOOK_SUBSCRIBED_FIELDS = 'comments,messages,messaging_postbacks,message_reactions,message_edit';

export async function subscribeToWebhookFields(igUserId: string, accessToken: string): Promise<{ ok: boolean; body: string }> {
  const params = new URLSearchParams({ subscribed_fields: WEBHOOK_SUBSCRIBED_FIELDS, access_token: accessToken });
  const res = await fetch(`https://graph.instagram.com/${META_API_VERSION}/${igUserId}/subscribed_apps`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const body = await res.text();
  if (!res.ok) {
    logger.warn({ igUserId, status: res.status, body }, 'Webhook field subscription failed');
  } else {
    debugLog('oauth', 'info', 'webhook_subscribe', 'ok', `Webhook fields subscribed for ${igUserId}`, {
      fields: WEBHOOK_SUBSCRIBED_FIELDS,
    });
  }
  return { ok: res.ok, body };
}

export async function getSubscribedFields(igUserId: string, accessToken: string): Promise<{ ok: boolean; fields: string[]; raw: string }> {
  const res = await fetch(`https://graph.instagram.com/${META_API_VERSION}/${igUserId}/subscribed_apps?access_token=${accessToken}`);
  const raw = await res.text();
  if (!res.ok) return { ok: false, fields: [], raw };
  type SubscribedAppsResponse = { data?: Array<{ subscribed_fields?: string[] }>; subscribed_fields?: string[] };
  let parsed: SubscribedAppsResponse = {};
  try {
    parsed = JSON.parse(raw) as SubscribedAppsResponse;
  } catch {
    /* ignore */
  }
  // Never attribute a different app's subscriptions to this connection.
  if (Array.isArray(parsed.data) && parsed.data.length > 1) {
    return {ok:false,fields:[],raw:'Multiple subscribed apps returned. Verify fields in Meta App Dashboard.'};
  }
  const fields = parsed.data?.[0]?.subscribed_fields ?? parsed.subscribed_fields ?? [];
  return { ok: true, fields, raw };
}
