import { approvedAccounts, postPublicReply } from '@/lib/instagram/delivery';
import { createServiceClient } from '@/lib/supabase/service';
import { decrypt } from '@/lib/crypto';
import { getEnv } from '@/lib/env';
import { validPublicReply } from '@/lib/automation/commentLink';

// One irreversible reservation per accepted DM. No retries after a lost response.
export async function runPublicReply() {
  const accounts = approvedAccounts();
  if (!accounts.length) return;
  const db = createServiceClient();
  const {data: task, error} = await db.rpc('take_comment_reply', {p_accounts: accounts});
  if (error) throw new Error('Public reply claim failed');
  if (!task) return;
  if (!accounts.includes(task.account)) throw new Error('Public reply account mismatch');
  let state = 'failed';
  try {
    if (/^\d+$/.test(task.comment) && validPublicReply(task.message)) {
      const token = decrypt(task.token, getEnv().TOKEN_ENCRYPTION_KEY);
      state = 'review';
      await postPublicReply(task.comment, token, task.message);
      state = 'accepted';
    }
  } catch { /* Never log credentials, message content or the provider response. */ }
  const saved = await db.from('delivery_attempts').update({reply_state:state})
    .eq('id',task.id).eq('account_id',task.account).eq('reply_state','sending').select('id').single();
  if (saved.error || !saved.data || state !== 'accepted') throw new Error('Public reply not confirmed');
}
