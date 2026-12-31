type Comment = {id?:string;parent_id?:string;from?:{id?:string}; timestamp?:string};

export function auditCounts(rows:Comment[], owner:string, since:number, now:number, receipts:string[]) {
  const ids = new Set<string>();
  for (const row of rows) {
    const id = row?.from?.id;
    const at = Date.parse(row?.timestamp ?? '');
    if (id && /^\d+$/.test(id) && id !== owner && at >= since && at <= now - 120000) ids.add(id);
  }
  const known = new Set(receipts);
  return {checked:ids.size, missing:[...ids].filter(id=>!known.has(id)).length};
}

type Page = {data:Comment[]; paging?:{next?:string;cursors?:{after?:string}}};

export async function readComments(post:string,read:(path:string)=>Promise<Page>) {
  if (!/^\d+$/.test(post)) throw new Error('Invalid post');
  const rows:Comment[]=[];
  const seen=new Set<string>();
  let cursor='';
  for(let page=0; page<3; page++) {
    const result=await read(post+'/comments?fields=id,from,timestamp,parent_id&limit=50'+
      (cursor?'&after='+encodeURIComponent(cursor):''));
    rows.push(...result.data.slice(0,50));
    const next=result.paging?.cursors?.after;
    if(!result.paging?.next || typeof next!=='string' || !next || next.length>2048 || seen.has(next)) break;
    seen.add(next);
    cursor=next;
  }
  return rows;
}
