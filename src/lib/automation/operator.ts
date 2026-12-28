import { createServiceClient } from '@/lib/supabase/service';
import { getEnv } from '@/lib/env';
import { decrypt } from '@/lib/crypto';
import { sendInstagramDm } from '@/lib/instagram/api';
import { DeliveryStop } from '@/lib/instagram/delivery';
import type { JobQueueRow } from '@/lib/types';

export async function sendQueuedText(job: JobQueueRow) {
  const p = job.payload;
  if (!p.messageText?.trim() || !p.triggerUserId) throw new DeliveryStop('Invalid reply');
  const {data, error} = await createServiceClient().from('instagram_accounts')
    .select('access_token_encrypted').eq('id', p.instagramAccountId)
    .eq('instagram_user_id', p.igAccountIgsid).eq('is_active',true).maybeSingle();
  if (error || !data) throw new DeliveryStop('Account unavailable');
  const token = decrypt(data.access_token_encrypted, getEnv().TOKEN_ENCRYPTION_KEY);
  await sendInstagramDm(p.igAccountIgsid, {id:p.triggerUserId}, p.messageText, token);
}
