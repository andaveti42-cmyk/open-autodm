import { createServiceClient } from '@/lib/supabase/service';
import { approvedAccounts } from '@/lib/instagram/delivery';
import { graphRead, META_API_VERSION } from '@/lib/instagram/api';
import { decrypt } from '@/lib/crypto';
import { getEnv } from '@/lib/env';
import { auditCounts, readComments } from '@/lib/automation/commentAudit';

export async function scanComments() {
  const accounts = approvedAccounts();
  if (!accounts.length) return;
  const db = createServiceClient();
  const {data:task,error} = await db.rpc('take_comment_audit',{p_accounts:accounts});
  if (error) throw new Error('Audit unavailable');
  if (!task) return;
  if (!accounts.includes(task.account) || !/^\d+$/.test(task.owner)) throw new Error('Audit account unavailable');
  const token = decrypt(task.token,getEnv().TOKEN_ENCRYPTION_KEY);
  async function read(path:string) {
    const response = await fetch('https://graph.instagram.com/'+META_API_VERSION+'/'+path,graphRead(token));
    if (!response.ok) throw new Error('Comment audit unavailable');
    const body = await response.json();
    if (!Array.isArray(body?.data)) throw new Error('Invalid audit data');
    return body;
  }
  const post = task.post ?? (await read(task.owner+'/media?fields=id&limit=1')).data[0]?.id;
  if (!post) return;
  if (!/^\d+$/.test(post)) throw new Error('Invalid audit post');
  const rows = await readComments(post,read);
  const ids = [...new Set<string>(rows.map((row:{from?:{id?:string}})=>row?.from?.id)
    .filter((id:unknown):id is string=>typeof id==='string' && /^\d+$/.test(id)))];
  const receipts = ids.length ? await db.from('comment_receipts').select('audience')
    .eq('account_id',task.account).eq('post_id',post).in('audience',ids) : {data:[],error:null};
  if (receipts.error) throw new Error('Receipt lookup failed');
  const counts = auditCounts(rows,task.owner,Date.parse(task.since),Date.now(),
    (receipts.data ?? []).map(r=>r.audience));
  const known = new Set((receipts.data ?? []).map(r=>r.audience));
  let attempted=0;
  for(const row of rows) {
    const author=row?.from?.id;
    const at=Date.parse(row?.timestamp ?? '');
    if(!author || !/^\d+$/.test(author) || author===task.owner || known.has(author) ||
       row.parent_id || !row.id || !/^\d+$/.test(row.id) || !Number.isFinite(at) ||
       at<Math.max(Date.parse(task.since),Date.now()-1800000) || at>Date.now()-120000) continue;
    if(attempted++>=2) break;
    const r=await db.rpc('recover_comment_gap',{p_account:task.account,p_rule:task.rule,
      p_author:author,p_post:post,p_comment:row.id,p_time:new Date(at).toISOString()});
    if(r.error) throw new Error('Comment recovery unavailable');
    known.add(author);
  }
  const saved = await db.from('comment_audits').update({...counts,post_id:post})
    .eq('rule_id',task.rule).eq('account_id',task.account);
  if (saved.error) throw new Error('Audit summary unavailable');
}
