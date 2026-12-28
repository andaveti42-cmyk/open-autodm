import { z } from 'zod';
import { getAuthenticatedUser, unauthorized } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/service';
import { allowedAccount } from '@/lib/instagram/delivery';

export const dynamic = 'force-dynamic';
const uuid = z.string().uuid();
const unavailable = () => Response.json({error:'Inbox unavailable'}, {status:503});
const missing = () => Response.json({error:'Conversation unavailable'}, {status:404});
const json = (body: unknown) => Response.json(body, {headers:{'Cache-Control':'private, no-store'}});

export async function GET(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  const params = new URL(request.url).searchParams;
  const id = params.get('accountId'), thread = params.get('threadId');
  if (!id || !uuid.safeParse(id).success || (thread && !uuid.safeParse(thread).success)) return missing();
  const db = createServiceClient();
  const {data:account,error} = await db.from('instagram_accounts')
    .select('id,is_active,delivery_since,delivery_hold,paused_until')
    .eq('user_id',user.id).eq('id',id).maybeSingle();
  if (error) return unavailable();
  if (!account) return missing();
  if (thread) {
    const lookup = await db.from('inbox_threads').select('id').eq('account_id',id).eq('id',thread).maybeSingle();
    if (lookup.error) return unavailable();
    if (!lookup.data) return missing();
    const history = await db.from('inbox_messages').select('id,body,direction,occurred_at')
      .eq('thread_id',thread).order('occurred_at',{ascending:false}).limit(100);
    const jobs = await db.from('job_queue').select('id,status,last_error,created_at')
      .eq('job_type','operator').eq('payload->>threadId',thread).eq('payload->>instagramAccountId',id)
      .order('created_at',{ascending:false}).limit(1);
    if (history.error || jobs.error) return unavailable();
    const latest = jobs.data?.[0];
    return json({messages:(history.data ?? []).reverse(), latest:latest ?
      {at:latest.created_at,status:latest.last_error==='Conversation stopped'?'cancelled':latest.status} : null});
  }
  const threads = await db.from('inbox_threads').select('id,audience,last_at,last_inbound,human,stopped,pause_until,tags')
    .eq('account_id',id).order('last_at',{ascending:false}).limit(200);
  if (threads.error) return unavailable();
  const list = threads.data ?? [];
  const profiles = list.length ? await db.from('contacts').select('audience_ig_user_id,username,follows_business,total_triggers')
    .eq('instagram_account_id',id).in('audience_ig_user_id',list.map(t=>t.audience)) : {data:[],error:null};
  if (profiles.error) return unavailable();
  const enabled = allowedAccount(id) && account.is_active && !!account.delivery_since && !account.delivery_hold &&
    !(account.paused_until && Date.parse(account.paused_until)>Date.now());
  return json({enabled, since:account.delivery_since, threads:list.map(t=>({
    ...t, profile:profiles.data?.find(p=>p.audience_ig_user_id===t.audience) ?? null,
  }))});
}

const schema = z.object({
  accountId:uuid, threadId:uuid, action:z.enum(['take','resume','pause','tags','reply']),
  text:z.string().trim().min(1).max(1000).optional(), requestId:uuid.optional(),
  tags:z.array(z.string().trim().min(1).max(30)).max(12).optional(),
});
export async function POST(request: Request) {
  if (!request.headers.get('authorization')?.startsWith('Bearer ')) return unauthorized();
  const user=await getAuthenticatedUser(request);
  if (!user) return unauthorized();
  const parsed=schema.safeParse(await request.json().catch(()=>null));
  if (!parsed.success) return Response.json({error:'Invalid inbox request'}, {status:400});
  const p=parsed.data;
  if ((p.action==='reply' && (!p.text || !p.requestId || !allowedAccount(p.accountId))) ||
      (p.action==='tags' && !p.tags)) return Response.json({error:'Action unavailable'}, {status:409});
  const {data,error}=await createServiceClient().rpc('inbox_action',{
    p_owner:user.id,p_account:p.accountId,p_thread:p.threadId,p_action:p.action,
    p_tags:[...new Set(p.tags)],p_text:p.text ?? null,p_request:p.requestId ?? null,
  });
  if (error) return unavailable();
  if (data!==true) return Response.json({error:'Action not applied. Refresh and check account and conversation status.'},{status:409});
  return json({ok:true,queued:p.action==='reply'});
}
