import { forecast } from '@/lib/automation/forecast';
import { getAuthenticatedUser, unauthorized } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/service';
import { allowedAccount } from '@/lib/instagram/delivery';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  const id = new URL(request.url).searchParams.get('accountId');
  if (!id) return Response.json({ error: 'Account required' }, { status: 400 });
  const db = createServiceClient();
  const { data: account, error: lookup } = await db.from('instagram_accounts')
    .select('id, is_active, paused_until, delivery_since, delivery_hold, delivery_after')
    .eq('user_id', user.id).eq('id', id).maybeSingle();
  if (lookup) return Response.json({ error: 'Account lookup unavailable' }, { status: 503 });
  if (!account) return Response.json({ error: 'Account not found' }, { status: 404 });
  const { data, error } = await db.rpc('queue_summary', { p_account: account.id });
  if (error || !data) return Response.json({ error: 'Queue unavailable' }, { status: 503 });
  const args = { p_account: account.id, p_owner: user.id };
  const [review,activity] = await Promise.all([db.rpc('queue_review',args),db.rpc('queue_activity',args)]);
  const hold = account.delivery_hold || (!account.is_active || !account.delivery_since
    ? 'Manual review required' : !allowedAccount(id) ? 'Disabled on this deployment' : null);
  let activityView=null;
  if (!activity.error && activity.data) {
    const {forecast:jobs,sends,...view}=activity.data;
    const earliest=Math.max(Date.now(),Date.parse(account.delivery_after)||0,Date.parse(account.paused_until)||0);
    const estimates=hold || data.unresolved ? {} : forecast(jobs,sends ?? [],earliest);
    activityView={...view,estimates};
  }
  return Response.json({ ...data, activity: activityView, review: review.error ? null : review.data, pausedUntil: account.paused_until, hold, nextAllowed: account.delivery_after }, {
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

// Requeueing a preflight failure never clears a restriction.
export async function POST(request: Request): Promise<Response> {
  if (!request.headers.get('authorization')?.startsWith('Bearer ')) return unauthorized();
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  const body = await request.json().catch(() => null);
  if (body?.action === 'recover') {
    const valid = (value: unknown): value is string => typeof value === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
    if (!valid(body.accountId) || !valid(body.jobId)) return Response.json({error:'Invalid identifiers'}, {status:400});
    if (!allowedAccount(body.accountId)) return Response.json({error:'Account disabled'}, {status:409});
    const {data, error} = await createServiceClient().rpc('recover_queue_job', {
      p_owner: user.id, p_account: body.accountId, p_job: body.jobId,
    });
    if (error) return Response.json({error:'Recovery unavailable'}, {status:503});
    if (data !== true) return Response.json({error:'Job no longer eligible'}, {status:409});
    return Response.json({queued:true});
  }
  if (body?.action !== 'stop' || typeof body.accountId !== 'string') {
    return Response.json({ error: 'Invalid request' }, { status: 400 });
  }
  const { data, error } = await createServiceClient().from('instagram_accounts')
    .update({ delivery_since: null, delivery_hold: 'Stopped by account owner' })
    .eq('id', body.accountId).eq('user_id', user.id).select('id').maybeSingle();
  if (error) return Response.json({ error: 'Stop not confirmed' }, { status: 503 });
  if (!data) return Response.json({ error: 'Account not found' }, { status: 404 });
  return Response.json({ stopped: true });
}
