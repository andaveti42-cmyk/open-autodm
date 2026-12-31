const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {Client} = require('pg');
const net = require('node:net');
const {randomBytes} = require('node:crypto');
const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'autodm-pg-'));
const data = path.join(tmp, 'data');
const password = randomBytes(32).toString('hex');
const pw = path.join(tmp, 'pw');
const bin = name => path.join(process.env.PGBIN, name);
const run = (cmd, args) => execFileSync(cmd, args, {windowsHide:true, stdio:'inherit'});
async function main() {
  const server = net.createServer();
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const {port} = server.address();
  await new Promise(resolve=>server.close(resolve));
  const db = new Client({host:'127.0.0.1',port,user:'postgres',database:'postgres',password});
  let started = false;
  try {
    fs.writeFileSync(pw,password+'\n',{mode:0o600});
    run(bin('initdb'),['-D',data,'-U','postgres','-A','scram-sha-256','--pwfile='+pw,'-E','UTF8','--locale=C']);
    fs.unlinkSync(pw);
    run(bin('pg_ctl'),['-D',data,'-l',path.join(tmp,'server.log'),'-o','-h 127.0.0.1 -p '+port,'-w','start']);
    started = true;
    await db.connect();
    // Only the minimal Supabase schema used by this project's migrations.
    await db.query(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users(id uuid primary key,raw_user_meta_data jsonb);
      create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      create schema storage;
      create table storage.buckets(id text primary key,name text, public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create table storage.objects(bucket_id text, name text, owner_id text);
      alter table storage.objects enable row level security;
    `);
    const migrations = path.join(root,'supabase','migrations');
    for (const file of fs.readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) {
      await db.query(fs.readFileSync(path.join(migrations,file),'utf8'));
      console.log('PASS',file);
    }
    await db.query(fs.readFileSync(path.join(__dirname,'recovery.sql'),'utf8'));
    console.log('PASS recovery.sql');
    await db.query(fs.readFileSync(path.join(__dirname,'priority.sql'),'utf8'));
    await db.query(fs.readFileSync(path.join(__dirname,'queue.integration.sql'),'utf8'));
    console.log('PASS queue.integration.sql');
    await db.query(fs.readFileSync(path.join(__dirname,'ownership.sql'),'utf8'));
    console.log('PASS ownership.sql');
    await db.query(fs.readFileSync(path.join(__dirname,'dm-cooldown.sql'),'utf8'));
    console.log('PASS dm-cooldown.sql');
    await db.query(fs.readFileSync(path.join(__dirname,'queue-review.sql'),'utf8'));
    console.log('PASS queue-review.sql');
    await db.query(fs.readFileSync(path.join(__dirname,'inbox.sql'),'utf8'));
    console.log('PASS inbox.sql');
    await db.query(fs.readFileSync(path.join(__dirname,'flows.sql'),'utf8'));
    console.log('PASS flows.sql');
    await db.query(fs.readFileSync(path.join(__dirname,'message-links.sql'),'utf8'));
    console.log('PASS message-links.sql');
    await require('./comment-once.cjs')(db,()=>new Client({host:'127.0.0.1',port,user:'postgres',database:'postgres',password}));
    console.log('PASS 100 competing comments, cross-reel, cross-account and cleanup');
    await require('./reminders.postgres.cjs')(db, new Client({host:'127.0.0.1',port,user:'postgres',database:'postgres',password}));
    console.log('PASS link reminders and concurrent click');
    await require('./restart.cjs')(db,()=>new Client({host:'127.0.0.1',port,user:'postgres',database:'postgres',password}));
    execFileSync(process.execPath,[path.join(__dirname,'delivery.postgres.cjs')],{
      stdio:'inherit',windowsHide:true,env:{...process.env,PGPORT:String(port),PGPASSWORD:password}
    });
  } finally {
    await db.end();
    if (started) run(bin('pg_ctl'),['-D',data,'-m','fast','-w','stop']);
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1});
