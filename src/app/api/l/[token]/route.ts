import {createServiceClient} from '@/lib/supabase/service';
import {destination,countable} from '@/lib/automation/tracking';

export const dynamic='force-dynamic';
const headers={'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow'};
type Context={params:Promise<{token:string}>};
async function redirect(request:Request,context:Context){
  const {token}=await context.params;
  const missing=()=>new Response(null,{status:404,headers});
  if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(token))return missing();
  const db=createServiceClient();
  const {data,error}=await db.from('message_links').select('destination').eq('token',token).maybeSingle();
  if(error)return new Response(null,{status:503,headers});
  const target=destination(data?.destination);
  if(!target)return missing();
  if(countable(request)){
    try{
      const result=await db.rpc('record_link_open',{p_token:token});
      if(result.error)console.warn('Link counter unavailable');
    }catch{console.warn('Link counter unavailable');}
  }
  return new Response(null,{status:302,headers:{...headers,Location:target}});
}
export const GET=redirect;
export const HEAD=redirect;
