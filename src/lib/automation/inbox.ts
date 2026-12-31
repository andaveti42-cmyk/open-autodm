import { createServiceClient } from '@/lib/supabase/service';
import { createLogger } from '@/lib/logger';
import { processWebhookPayload } from '@/lib/automation/processWebhook';
import type { MetaWebhookBody } from '@/lib/types';

const logger = createLogger('inbox');

export async function persistWebhook(body: MetaWebhookBody): Promise<string> {
  const { data, error } = await createServiceClient().from('webhook_inbox')
    .insert({ body }).select('id').single();
  if (error || !data?.id) throw new Error('Webhook persistence failed');
  return data.id;
}

// Fast path takes a specific receipt. Cron recovers unclaimed or expired receipts.
// Replaying a partial batch is safe because downstream jobs have stable dedupe keys.
export async function drainInbox(id?: string): Promise<{claimed:number; processed:number; failed:number}> {
  const db = createServiceClient();
  const until = Date.now() + 8000;
  let processed = 0, claimed = 0;
  while (claimed < 20 && Date.now() < until) {
    const { data, error } = await db.rpc('take_webhook', { p_id: id ?? null });
    if (error) throw new Error('Inbox claim failed');
    const receipt = data?.[0];
    if (!receipt) break;
    claimed++;
    try {
      await processWebhookPayload(receipt.body);
      const { error: ackError, count } = await db.from('webhook_inbox').delete({count:'exact'})
        .eq('id', receipt.id).eq('attempts', receipt.attempts);
      if (ackError || count === 0) throw new Error('Inbox acknowledgement failed');
      processed++;
    } catch {
      logger.error({ receiptId: receipt.id, attempt: receipt.attempts }, 'Webhook routing failed');
    }
    if (id) break;
  }
  return {claimed, processed, failed: claimed - processed};
}
