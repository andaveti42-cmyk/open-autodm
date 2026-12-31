type Item = {id:string; thread:number; due:number; boost:number};

// Input is in conversation order, including reminders after normal jobs.
export function forecast(items:Item[], history:number[], earliest:number) {
  const result:Record<string,{rank:number;eta:number}> = {};
  if (!items?.length || items.length>200) return result;
  const pending = [...items];
  const sends = [...history].sort((a,b)=>a-b);
  let time = earliest;
  for (let rank=1;pending.length;rank++) {
    time = Math.max(time,(sends.at(-1) ?? -Infinity)+60000,
      (sends.at(-10) ?? -Infinity)+3600000,(sends.at(-30) ?? -Infinity)+86400000);
    const seen = new Set<number>();
    const heads = pending.filter(j=>{
      if (seen.has(j.thread)) return false;
      seen.add(j.thread);
      return true;
    });
    time = Math.max(time,Math.min(...heads.map(j=>j.due)));
    const score = (j:Item)=>j.due-j.boost*60000;
    const next = heads.filter(j=>j.due<=time).sort((a,b)=>score(a)-score(b))[0]!;
    result[next.id]={rank,eta:time};
    sends.push(time);
    pending.splice(pending.indexOf(next),1);
  }
  return result;
}
