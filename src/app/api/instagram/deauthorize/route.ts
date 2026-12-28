import { createHmac, timingSafeEqual } from 'node:crypto';
import { getMetaSettings } from '@/lib/settings';
import { createServiceClient } from '@/lib/supabase/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// A deauthorization revokes access. It is not a request to erase user data.
export async function POST(request: Request): Promise<Response> {
  const reject = () => Response.json({ error: 'Invalid signed request' }, { status: 403 });
  const signed = await request.formData().then(f => f.get('signed_request')).catch(() => null);
  if (typeof signed !== 'string' || signed.length > 16384) return reject();
  const match = /^([A-Za-z0-9_-]{43}=?)\.([A-Za-z0-9_-]+={0,2})$/.exec(signed);
  if (!match) return reject();
  const signature = Buffer.from(match[1]!, 'base64url');
  const encoded = match[2]!;
  const settings = await getMetaSettings();
  if (!settings) return Response.json({ error: 'Not configured' }, { status: 503 });
  const valid = [settings.metaAppSecret, settings.metaFbAppSecret].some(secret => {
    if (!secret) return false;
    const expected = createHmac('sha256', secret).update(encoded).digest();
    return signature.length === expected.length && timingSafeEqual(signature, expected);
  });
  if (!valid) return reject();

  let userId: string;
  let issued: number;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (payload.algorithm !== 'HMAC-SHA256' || !Number.isSafeInteger(payload.issued_at)) return reject();
    issued = payload.issued_at;
    if (issued <= 0 || issued > Date.now() / 1000 + 300) return reject();
    if (typeof payload.user_id !== 'string' && !Number.isSafeInteger(payload.user_id)) return reject();
    userId = String(payload.user_id);
    if (!/^\d{1,32}$/.test(userId)) return reject();
  } catch {
    return reject();
  }
  const db = createServiceClient();
  const { error } = await db.from('instagram_accounts')
    .update({ is_active: false, access_token_encrypted: '', token_expires_at: null })
    .eq('instagram_user_id', userId).eq('is_active', true)
    .lt('created_at', new Date((issued + 1) * 1000).toISOString());
  if (error) return Response.json({ error: 'Could not revoke access' }, { status: 503 });
  return Response.json({ success: true });
}
