import { approvedAccounts, postPublicReply, DeliveryWait } from '@/lib/instagram/delivery';
import { createServiceClient } from '@/lib/supabase/service';
import { decrypt } from '@/lib/crypto';
import { getEnv } from '@/lib/env';
import { validPublicReply } from '@/lib/automation/commentLink';

// A lost response must never release the reservation.
export async function runPublicReply() {
  const accounts = approvedAccounts();
  if (!accounts.length) return;
  const db = createServiceClient();
  const {data: task, error} = await db.rpc('take_comment_reply', {p_accounts: accounts});
  if (error) throw new Error('Public reply claim failed');
  if (!task) return;
  if (!accounts.includes(task.account)) throw new Error('Public reply account mismatch');
  let state = 'failed';
  let due:string|null=null;
  try {
    if (/^\d+$/.test(task.comment) && validPublicReply(task.message)) {
      const token = decrypt(task.token, getEnv().TOKEN_ENCRYPTION_KEY);
      state = 'review';
      await postPublicReply(task.comment, token, task.message, task.attempt);
      state = 'accepted';
    }
  } catch (err) {
    if(err instanceof DeliveryWait && err.rejected) {
      state='failed';
      if(task.attempt<2 && err.retryAfterMs<900000) {
        due=new Date(Date.now()+err.retryAfterMs).toISOString();
        state='pending';
      }
    }
  }
  const saved = await db.from('delivery_attempts').update({reply_state:state,reply_due:due})
    .eq('id',task.id).eq('account_id',task.account).eq('reply_state','sending').eq('reply_attempts',task.attempt+1).select('id').single();
  if (saved.error || !saved.data || (state !== 'accepted' && state !== 'pending')) throw new Error('Public reply not confirmed');
}
