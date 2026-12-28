/**
 * GET /api/instagram/callback - Instagram redirects here after consent.
 *
 * Flow (signed single-use state plus authenticated session):
 *   verify state → code → short-lived token → long-lived token (60d)
 *   → fetch profile → AES-256-GCM encrypt token → upsert instagram_accounts
 *   → subscribe account to webhook fields → redirect to /settings
 */

import { getMetaSettings } from '@/lib/settings';
import { getAuthenticatedUser } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/service';
import {
  verifyOAuthState,
  InstagramExchangeError,
  instagramRedirectUri,
  exchangeCodeForToken,
  exchangeForLongLivedToken,
  getInstagramProfile,
} from '@/lib/instagram/oauth';
import { subscribeToWebhookFields } from '@/lib/instagram/api';
import { encrypt } from '@/lib/crypto';
import { getAppUrl, getEnv } from '@/lib/env';
import { createLogger } from '@/lib/logger';
import { debugLog } from '@/lib/debugLog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const logger = createLogger('oauth-callback');

export async function GET(request: Request): Promise<Response> {
  const appUrl = getAppUrl(request);
  const settingsRedirect = (params: string): Response =>
    Response.redirect(`${appUrl}/settings?${params}`, 302);

  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const stateToken = url.searchParams.get('state');
  const igError = url.searchParams.get('error');

  if (igError) {
    logger.warn({ igError }, 'User denied Instagram authorization');
    return settingsRedirect('instagram_error=access_denied');
  }
  if (!code || !stateToken) {
    return settingsRedirect('instagram_error=invalid_callback');
  }

  let nonce: string, userId: string, redirectUri: string, appId: string;
  try {
    ({ nonce, userId, redirectUri, appId } = await verifyOAuthState(stateToken));
    if (redirectUri !== instagramRedirectUri(appUrl) || url.pathname !== '/api/instagram/callback') {
      return settingsRedirect('instagram_error=callback_changed');
    }
  } catch {
    logger.warn({}, 'OAuth state JWT verification failed');
    return settingsRedirect('instagram_error=state_mismatch');
  }

  const settings = await getMetaSettings(true);
  if (!settings) {
    return settingsRedirect('instagram_error=setup_required');
  }

  if (appId !== settings.metaAppId) return settingsRedirect('instagram_error=callback_changed');
  const actor = await getAuthenticatedUser(request);
  if (!actor || actor.id !== userId) return settingsRedirect('instagram_error=state_mismatch');
  let stage = 'consume_state';
  try {
    const claim = await createServiceClient().from('oauth_used_states').insert({ nonce });
    if (claim.error) return settingsRedirect('instagram_error=state_mismatch');
    stage = 'code_exchange';
    debugLog('oauth', 'info', 'oauth_exchange', 'processing', 'Exchanging authorization code for tokens', { userId });
    const shortLived = await exchangeCodeForToken(code, settings.metaAppId, settings.metaAppSecret, redirectUri);
    stage = 'token_extension';
    const longLived = await exchangeForLongLivedToken(shortLived.access_token, settings.metaAppId, settings.metaAppSecret);
    stage = 'profile';
    const profile = await getInstagramProfile(longLived.access_token);

    stage = 'account_save';
    const env = getEnv();
    const db = createServiceClient();
    const encryptedToken = encrypt(longLived.access_token, env.TOKEN_ENCRYPTION_KEY);
    const expiresAt = new Date(Date.now() + longLived.expires_in * 1000);

    // Guarantee the FK target exists. Users created in the Supabase dashboard
    // BEFORE the migrations were applied have no profiles row (the auto-create
    // trigger didn't exist yet) - backfill it here so the account insert can
    // never hit a foreign-key violation.
    const { error: profileError } = await db.from('profiles').upsert({ id: userId }, { onConflict: 'id', ignoreDuplicates: true });

    if (profileError) throw profileError;
    const accounts = db.from('instagram_accounts');
    const { data: existing, error: lookupError } = await accounts.select('user_id')
      .eq('instagram_user_id', profile.user_id).maybeSingle();
    if (lookupError) throw lookupError;
    if (existing && existing.user_id !== userId) return settingsRedirect('instagram_error=account_already_connected');
    const values = {
      user_id: userId,
      instagram_user_id: profile.user_id,
      username: profile.username,
      name: profile.name ?? null,
      profile_picture_url: profile.profile_picture_url ?? null,
      access_token_encrypted: encryptedToken,
      token_expires_at: expiresAt.toISOString(),
      is_active: true,
      // A reconnect must not clear a previous account restriction.
    };
    const { error } = existing
      ? await db.from('instagram_accounts').update(values).eq('user_id', userId)
          .eq('instagram_user_id', profile.user_id).select('id').single()
      : await db.from('instagram_accounts').insert(values);

    if (error) {
      if (error.code === '23505') {
        return settingsRedirect('instagram_error=account_already_connected');
      }
      throw error;
    }

    // Per-account webhook subscription - without this NO events are delivered.
    stage = 'webhook_subscription';
    const subscription = await subscribeToWebhookFields(profile.user_id, longLived.access_token);
    if (!subscription.ok) throw new Error('Subscription rejected');

    debugLog('oauth', 'info', 'oauth_complete', 'ok', `Instagram @${profile.username} connected`, { userId });
    logger.info({ userId, username: profile.username }, 'Instagram account connected');
    return settingsRedirect('instagram_connected=true');
  } catch (err) {
    if (err instanceof InstagramExchangeError) stage = err.category;
    else if (stage === 'code_exchange') stage = 'login_unavailable';
    const status = err instanceof Error ? /HTTP (\d{3})/.exec(err.message)?.[1] : undefined;
    logger.error({ stage, status }, 'Instagram connection failed');
    debugLog('oauth', 'error', 'oauth_failed', 'error',
      'Instagram connection failed at ' + stage + (status ? ' (HTTP ' + status + ')' : ''), { userId });
    return settingsRedirect('instagram_error=' + stage);
  }
}
