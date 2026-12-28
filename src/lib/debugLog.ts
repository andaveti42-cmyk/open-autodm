import { createServiceClient } from '@/lib/supabase/service';

export type DebugLevel = 'info' | 'warn' | 'error';
export type DebugStatus = 'ok' | 'error' | 'skipped' | 'processing';

// Never persist caller-supplied free text, identifiers, tokens or webhook payloads.
export function accountDebugLog(accountId?: string) {
  return function log(
    service: 'webhook' | 'worker' | 'instagram' | 'oauth' | 'cron',
    level: DebugLevel, eventType: string, status: DebugStatus,
    _message: string, metadata: Record<string, unknown> = {}
  ): void {
    if (!accountId || process.env.NEXT_PUBLIC_DEBUG !== 'true') return;
    const safe = Object.fromEntries(['attempt', 'sessionStep', 'ageSeconds', 'ageHours']
      .filter(key => Number.isFinite(metadata[key])).map(key => [key, metadata[key]]));
    void (async () => {
      try {
        const { error } = await createServiceClient().from('debug_events').insert({
          instagram_account_id: accountId, service, level, event_type: eventType,
          status, message: eventType.replace(/_/g, ' '), metadata: safe,
        });
        if (error) console.error('Debug insert failed');
      } catch {
        console.error('Debug insert failed');
      }
    })();
  };
}

// Events without a resolved account must never appear in an owner's panel.
export const debugLog = accountDebugLog();
