import {z} from 'zod';
import {getAuthenticatedUser,unauthorized} from '@/lib/auth';
import {createServiceClient} from '@/lib/supabase/service';

export const dynamic='force-dynamic';
export async function GET(request:Request){
  const user=await getAuthenticatedUser(request);
  if(!user)return unauthorized();
  const parsed=z.object({accountId:z.string().uuid(),automationId:z.union([z.literal('all'),z.string().uuid()]),
    from:z.string().datetime(),to:z.string().datetime()}).safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if(!parsed.success)return Response.json({error:'Invalid filter'},{status:400});
  const {accountId,automationId,from,to}=parsed.data;
  const span=Date.parse(to)-Date.parse(from);
  if(!(span>0&&span<=400*86400000))return Response.json({error:'Invalid dates'},{status:400});
  const {data,error}=await createServiceClient().rpc('link_stats',{
    p_owner:user.id,p_account:accountId,p_from:from,p_to:to,p_rule:automationId==='all'?null:automationId,
  });
  if(error||!Array.isArray(data))return Response.json({error:'Link analytics unavailable'},{status:503});
  return Response.json({rows:data.slice(0,200),truncated:data.length>200,
    configured:!!process.env.LINK_TRACKING_HOSTS?.trim()&&!!process.env.NEXT_PUBLIC_APP_URL},
    {headers:{'Cache-Control':'private, no-store'}});
}
