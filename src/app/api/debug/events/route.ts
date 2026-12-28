import { getAuthenticatedUser, unauthorized } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function scopedEvents(request: Request, clear: boolean): Promise<Response> {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  if (process.env.NEXT_PUBLIC_DEBUG !== 'true') {
    return Response.json({ error: 'Disabled' }, { status: 404 });
  }

  const db = createServiceClient();
  const accounts = await db.from('instagram_accounts').select('id').eq('user_id', user.id);
  const failed = () => Response.json({ error: 'Debug events unavailable' }, { status: 500 });
  if (accounts.error || !accounts.data) return failed();
  const ids = accounts.data.map(a => a.id as string);
  if (!ids.length) return Response.json(clear ? { success: true } : { events: [] });
  if (clear) {
    const result = await db.from('debug_events').delete().in('instagram_account_id', ids);
    return result.error ? failed() : Response.json({ success: true });
  }
  const result = await db.from('debug_events')
    .select('id, created_at, service, level, event_type, status, message, metadata')
    .in('instagram_account_id', ids)
    .order('created_at', { ascending: false }).limit(200);
  return result.error ? failed() : Response.json({ events: result.data ?? [] });
}

export const GET = (request: Request) => scopedEvents(request, false);
export const DELETE = (request: Request) => scopedEvents(request, true);
