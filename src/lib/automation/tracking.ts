import {randomUUID} from 'node:crypto';

// Exact hosts only. Disallow credentials and avoid rewriting the profile/follow URL.
export function destination(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const u = new URL(value);
    const hosts = (process.env.LINK_TRACKING_HOSTS ?? '').toLowerCase().split(',').map(x=>x.trim()).filter(Boolean);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || !hosts.includes(u.hostname)
      || /(^|\.)instagram\.com$/.test(u.hostname) || u.pathname.startsWith('/api/l/')) return null;
    return u.href.length <= 2048 ? u.href : null;
  } catch {return null;}
}

type Button = {type?:string;url?:string};
export function prepareButtons(body:string){
  const links:{token:string;destination:string}[]=[];
  if (!process.env.LINK_TRACKING_HOSTS?.trim() || !process.env.NEXT_PUBLIC_APP_URL) return {body,links};
  const base = new URL(process.env.NEXT_PUBLIC_APP_URL);
  if(base.protocol!=='https:'||base.username||base.password||base.pathname!=='/'||base.search||base.hash)
    throw new Error('Invalid tracking origin');
  const request=JSON.parse(body);
  const template=request.message?.attachment?.payload;
  const buttons:Button[] = template?.buttons ?? template?.elements?.flatMap((item:{buttons?:Button[]})=>item.buttons??[]) ?? [];
  for(const button of buttons){
    if(button.type!=='web_url')continue;
    const target=destination(button.url);
    if(!target)continue;
    const token=randomUUID();
    links.push({token,destination:target});
    button.url=base.origin+'/api/l/'+token;
  }
  return {body:links.length?JSON.stringify(request):body,links};
}

export function countable(request:Request){
  const agent=request.headers.get('user-agent')??'';
  const intent=['purpose','sec-purpose','x-purpose'].map(h=>request.headers.get(h)).join(' ');
  return request.method==='GET' && !!agent && !/bot|crawler|spider|facebookexternalhit|preview|meta-external|unfurl|scanner/i.test(agent)
    && !/prefetch|preview|prerender/i.test(intent);
}
