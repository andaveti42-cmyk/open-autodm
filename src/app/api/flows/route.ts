import {z} from 'zod';
import {getAuthenticatedUser,unauthorized} from '@/lib/auth';
import {createServiceClient} from '@/lib/supabase/service';
import {graphSchema} from '@/lib/automation/flow';

export const dynamic='force-dynamic';
const keys=z.object({accountId:z.string().uuid(),ruleId:z.string().uuid()});
const fail=(error:string,status:number)=>Response.json({error},{status});
const missing=()=>fail('Automation unavailable',404);
const offline=()=>fail('Version storage unavailable',503);

export async function GET(request:Request){
  const user=await getAuthenticatedUser(request);
  if(!user)return unauthorized();
  const args=keys.extend({version:z.coerce.number().int().positive().optional()})
    .safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if(!args.success)return missing();
  const {accountId,ruleId,version}=args.data;
  const db=createServiceClient();
  const owner=await db.from('automations').select('id').eq('user_id',user.id)
    .eq('instagram_account_id',accountId).eq('id',ruleId).maybeSingle();
  if(owner.error)return offline();
  if(!owner.data)return missing();
  const list=await db.from('flow_versions').select('version,created_at')
    .eq('automation_id',ruleId).order('version',{ascending:false}).limit(50);
  if(list.error)return offline();
  const head=list.data?.[0]?.version??0;
  let graph=null;
  if(head||version){
    const result=await db.from('flow_versions').select('graph').eq('automation_id',ruleId)
      .eq('version',version??head).maybeSingle();
    if(result.error)return offline();
    if(!result.data)return missing();
    const parsed=graphSchema.safeParse(result.data.graph);
    if(!parsed.success)return fail('Stored version failed validation',422);
    graph=parsed.data;
  }
  return Response.json({head,versions:list.data,graph},{headers:{'Cache-Control':'private, no-store'}});
}

export async function POST(request:Request){
  if(!request.headers.get('authorization')?.startsWith('Bearer '))return unauthorized();
  const user=await getAuthenticatedUser(request);
  if(!user)return unauthorized();
  const args=keys.extend({base:z.number().int().nonnegative(),graph:graphSchema})
    .safeParse(await request.json().catch(()=>null));
  if(!args.success)return fail(args.error.issues[0]?.message??'Invalid flow',400);
  const {accountId,ruleId,base,graph}=args.data;
  const {data,error}=await createServiceClient().rpc('save_flow_version',{
    p_owner:user.id,p_account:accountId,p_rule:ruleId,p_base:base,p_graph:graph,
  });
  if(error)return offline();
  if(data===-1)return missing();
  if(data===0)return fail('A newer version exists. Download your draft before loading the latest version.',409);
  if(data!==base+1)return offline();
  return Response.json({version:data});
}
