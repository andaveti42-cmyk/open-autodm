const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
module.exports=async(db,create)=>{
  const a=randomUUID(),b=randomUUID();
  for(const id of [a,b]){
    await db.query('insert into auth.users(id) values($1)',[id]);
    await db.query("insert into instagram_accounts(id,user_id,instagram_user_id,username,access_token_encrypted,delivery_since,delivery_hold) values($1,$1,$2,'test','dummy',now()-interval '1 day',null)",[id,id]);
  }
  const insert=async(c,account=a,post='one',user='u')=>{
    const payload={instagramAccountId:account,automationId:randomUUID(),postId:post,triggerUserId:user,
      triggerType:'comment',triggerEventId:randomUUID(),triggerTimestamp:Date.now()};
    try {
      await c.query("insert into job_queue(job_type,payload,dedupe_key) values('auto_dm',$1,$2)",[payload,randomUUID()]);
      return 1;
    }catch(e){if(e.code==='23505' && e.constraint==='comment_receipts_pkey') return 0;throw e;}
  };
  const clients=Array.from({length:10},create);
  try {
    await Promise.all(clients.map(c=>c.connect()));
    const outcomes=(await Promise.all(clients.map(async client=>{
      const batch=[];
      for(let i=0;i<10;i++) batch.push(await insert(client));
      return batch;
    }))).flat();
    assert.equal(outcomes.reduce((x,y)=>x+y),1);
    assert.equal(await insert(db,a,'two'),1);
    assert.equal(await insert(db,b),1);
    assert.equal(await insert(db,a,'one','other'),1);
    await db.query("delete from job_queue where payload->>'instagramAccountId'=any($1::text[])",[[a,b]]);
    assert.equal(await insert(db),0);
    assert.equal((await db.query("select delivery_hold from instagram_accounts where id=$1",[a])).rows[0].delivery_hold,null);
  }finally{await Promise.all(clients.map(c=>c.end()));}
};
