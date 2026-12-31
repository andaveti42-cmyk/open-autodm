type Comment = {from?:{id?:string}; timestamp?:string};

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
