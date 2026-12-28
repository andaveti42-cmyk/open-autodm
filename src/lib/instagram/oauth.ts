/**
 * Instagram Business Login OAuth helpers.
 *
 * Uses instagram.com/oauth/authorize - NOT Facebook's dialog/oauth. This
 * yields an Instagram User Access Token, which is what the Instagram API
 * with Instagram Login requires for DMs and comment management.
 *
 * Hard-won facts preserved from the original build:
 *  - The code→token exchange MUST be multipart/form-data (FormData). Meta's
 *    docs use curl -F; x-www-form-urlencoded fails silently.
 *  - Short-lived token (1h) → long-lived (60d) via graph.instagram.com.
 *  - page_id does not exist under Instagram Business Login - never expect it.
 *  - A wrong client_secret surfaces as a misleading "redirect_uri not
 *    identical" error from Meta.
 */

import { SignJWT, jwtVerify } from 'jose';
import { getEnv } from '@/lib/env';
import { randomToken } from '@/lib/crypto';
import type { IgShortLivedTokenResponse, IgLongLivedTokenResponse, IgUserProfile } from '@/lib/types';

const IG_OAUTH_URL = 'https://www.instagram.com/oauth/authorize';
const IG_TOKEN_URL = 'https://api.instagram.com/oauth/access_token';
const IG_LONG_LIVED_URL = 'https://graph.instagram.com/access_token';
const IG_GRAPH_BASE = 'https://graph.instagram.com';

/** Scopes required for AutoDM (Instagram Business Login permission names). */
export const REQUIRED_SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
].join(',');

// ── CSRF state JWT ──────────────────────────────────────────────────────────

function stateSecret(): Uint8Array {
  // HMAC key derived from the deployment's encryption key - one less env var
  // for self-hosters, and the state JWT is short-lived (10 minutes) anyway.
  return new TextEncoder().encode(`state:${getEnv().TOKEN_ENCRYPTION_KEY}`);
}

export function instagramRedirectUri(origin: string): string {
  const base = new URL(origin.trim());
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) {
    throw new Error('Instagram requires a secure callback origin');
  }
  return new URL('/api/instagram/callback', base.origin).href;
}

export async function signOAuthState(userId: string, redirectUri: string, appId: string): Promise<string> {
  return new SignJWT({ userId, redirectUri, appId, nonce: randomToken(24) })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(stateSecret());
}

export async function verifyOAuthState(token: string): Promise<{ userId: string; redirectUri: string; appId: string; nonce: string }> {
  const { payload } = await jwtVerify(token, stateSecret(), { algorithms: ['HS256'], requiredClaims: ['iat','exp'], maxTokenAge: '10m' });
  if (typeof payload['userId'] !== 'string') throw new Error('Invalid state payload');
  const { redirectUri, appId, nonce } = payload;
  if (typeof nonce !== 'string' || nonce.length < 32) throw new Error('Missing nonce');
  if (typeof redirectUri !== 'string' || typeof appId !== 'string') throw new Error('Restart Instagram login');
  return { userId: payload['userId'], redirectUri, appId, nonce };
}

// ── OAuth URL + token exchange ──────────────────────────────────────────────

export function buildOAuthUrl(appId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    scope: REQUIRED_SCOPES,
    force_reauth: 'true',
    response_type: 'code',
    state,
  });
  return `${IG_OAUTH_URL}?${params.toString()}`;
}

// Only emit allowlisted categories. Never forward the provider response or login code.
export class InstagramExchangeError extends Error {
  constructor(readonly category: string, status: number) {
    super('Instagram token exchange failed (HTTP ' + status + ')');
  }
}

export function exchangeCategory(body: unknown, status: number): string {
  if (status === 429) return 'login_limited';
  if (status >= 500) return 'login_unavailable';
  if (!body || typeof body !== 'object') return 'code_exchange';
  const reply = body as {error_message?: unknown; error?: {message?: unknown}; error_description?: unknown};
  const message = reply.error_message ?? reply.error?.message ?? reply.error_description;
  if (typeof message !== 'string') return 'code_exchange';
  if (/already (?:been )?used|expired|has been redeemed/i.test(message)) return 'code_expired';
  if (/client.secret|app.secret|invalid client|invalid platform app/i.test(message)) return 'app_credentials';
  if (/redirect.uri|redirect url/i.test(message)) return 'redirect_rejected';
  return 'code_exchange';
}

export async function exchangeCodeForToken(
  code: string,
  appId: string,
  appSecret: string,
  redirectUri: string
): Promise<IgShortLivedTokenResponse> {
  // Meta requires multipart/form-data for this endpoint
  const form = new FormData();
  form.append('client_id', appId);
  form.append('client_secret', appSecret);
  form.append('grant_type', 'authorization_code');
  form.append('redirect_uri', redirectUri);
  form.append('code', code);

  const res = await fetch(IG_TOKEN_URL, { method: 'POST', body: form, signal: AbortSignal.timeout(10000), redirect: 'error', cache: 'no-store' });
  if (!res.ok) {
    const category = exchangeCategory(await res.json().catch(() => null), res.status);
    throw new InstagramExchangeError(category, res.status);
  }
  const data = await res.json();
  if (typeof data?.access_token !== 'string' || !data.access_token.trim()) throw new Error('Invalid token response');
  return data as IgShortLivedTokenResponse;
}

export async function exchangeForLongLivedToken(
  shortLivedToken: string,
  appId: string,
  appSecret: string
): Promise<IgLongLivedTokenResponse> {
  const params = new URLSearchParams({
    grant_type: 'ig_exchange_token',
    client_id: appId,
    client_secret: appSecret,
    access_token: shortLivedToken,
  });
  const res = await fetch(`${IG_LONG_LIVED_URL}?${params.toString()}`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    throw new Error('Instagram long-lived token exchange failed (HTTP ' + res.status + ')');
  }
  const data = await res.json();
  if (typeof data?.access_token !== 'string' || !data.access_token.trim() ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 ||
      !Number.isFinite(new Date(Date.now() + data.expires_in * 1000).getTime())) {
    throw new Error('Invalid long-lived token response');
  }
  return data as IgLongLivedTokenResponse;
}

export async function getInstagramProfile(accessToken: string): Promise<IgUserProfile> {
  const fields = 'user_id,username,name,profile_picture_url';
  const res = await fetch(`${IG_GRAPH_BASE}/me?fields=${fields}`, { headers: { Authorization: 'Bearer ' + accessToken }, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    throw new Error('Instagram profile fetch failed (HTTP ' + res.status + ')');
  }
  return (await res.json()) as IgUserProfile;
}

/** Refreshes a still-valid long-lived token for another 60 days. */
export async function refreshLongLivedToken(
  currentToken: string
): Promise<{ access_token: string; expires_in: number } | { error: 'invalid' | 'failed'; status: number }> {
  try {
    const query = new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: currentToken });
    const res = await fetch(IG_GRAPH_BASE + '/refresh_access_token?' + query, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { error: [400,401].includes(res.status) ? 'invalid' : 'failed', status: res.status };
    const data = await res.json();
    if (typeof data?.access_token !== 'string' || !data.access_token.trim() ||
        !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 ||
        !Number.isFinite(new Date(Date.now() + data.expires_in * 1000).getTime())) {
      return { error: 'failed', status: res.status };
    }
    return { access_token: data.access_token, expires_in: data.expires_in };
  } catch {
    return { error: 'failed', status: 0 };
  }
}
