'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore, resolveSslConfig, assertStagingDbSafe } = require('./db');
const { integrationStatus, sendPhoneOtp, sendNotificationMessage, initiateMobileMoneyPayout, verifyMobileMoneyCallback } = require('./integrations');

let child, base, dataDir;
const cookies = new Map();
async function freePort(){
  return await new Promise((resolve,reject)=>{
    const s=net.createServer(); s.once('error',reject); s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});
  });
}
async function request(route,{method='GET',body,cookie,headers={}}={}){
  const res=await fetch(base+route,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(cookie?{cookie}: {}),...headers},body:body?JSON.stringify(body):undefined});
  const data=await res.json().catch(()=>({}));
  const setCookie=res.headers.get('set-cookie');
  const setCookies=typeof res.headers.getSetCookie==='function'?res.headers.getSetCookie():[setCookie].filter(Boolean);
  return {status:res.status,data,setCookie,setCookies,headers:res.headers};
}
async function login(username,password){
  const r=await request('/api/login',{method:'POST',body:{username,password}});
  assert.equal(r.status,200,`login failed for ${username}: ${JSON.stringify(r.data)}`);
  const cookie=r.setCookie.split(';')[0]; cookies.set(username,cookie); return cookie;
}
before(async()=>{
  const port=await freePort(); base=`http://127.0.0.1:${port}`;
  dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'bread-xp-test-'));
  child=spawn(process.execPath,['server.js'],{cwd:__dirname,env:{...process.env,PORT:String(port),BREAD_XP_DATA_DIR:dataDir},stdio:'ignore'});
  let ready=false;
  for(let i=0;i<60;i++){
    try{const r=await fetch(base+'/api/health');if(r.ok){ready=true;break;}}catch{}
    await new Promise(r=>setTimeout(r,100));
  }
  assert.ok(ready,'Bread XP server did not start');
});
after(()=>{if(child)child.kill('SIGTERM');if(dataDir)fs.rmSync(dataDir,{recursive:true,force:true});});

test('public arena and static app are served',async()=>{
  const home=await fetch(base+'/'); assert.equal(home.status,200); assert.match(await home.text(),/Bread XP/);
  const pub=await request('/api/public'); assert.equal(pub.status,200); assert.ok(pub.data.season); assert.ok(pub.data.players>=4);
});

test('role permissions protect referral decisions',async()=>{
  const player=await login('shadowx','Player2027!');
  const r=await request('/api/referrals/R-1003/decision',{method:'POST',body:{decision:'approve'},cookie:player});
  assert.equal(r.status,403);
});

test('verified new referral awards exactly 100 XP and GH₵1 once',async()=>{
  const distributor=await login('distributor','Bread2027!');
  const verification=await login('verify','Verify2027!');
  const before=(await request('/api/state',{cookie:await login('shadowx','Player2027!')})).data.player;
  const submitted=await request('/api/referrals',{method:'POST',cookie:distributor,body:{customerName:'Test Customer',customerPhone:'0209998001',ambassadorId:'BP-0001',purchaseLoaves:4,purchaseAmount:60,purchaseAt:new Date().toISOString(),campus:'Cape Coast Technical University',evidence:'Test till record'}});
  assert.equal(submitted.status,201,JSON.stringify(submitted.data));
  const id=submitted.data.referral.id;
  const approved=await request(`/api/referrals/${id}/decision`,{method:'POST',cookie:verification,body:{decision:'approve',note:'Automated test'}});
  assert.equal(approved.status,200,JSON.stringify(approved.data));
  const afterState=(await request('/api/state',{cookie:await login('shadowx','Player2027!')})).data.player;
  assert.equal(afterState.lifetimeXP,before.lifetimeXP+100);
  assert.equal(afterState.verifiedReferrals,before.verifiedReferrals+1);
  assert.equal(afterState.commissionEarned,before.commissionEarned+1);
  const duplicateApproval=await request(`/api/referrals/${id}/decision`,{method:'POST',cookie:verification,body:{decision:'approve'}});
  assert.equal(duplicateApproval.status,409);
});

test('duplicate customer claims are held for Founder resolution',async()=>{
  const distributor=await login('distributor','Bread2027!');
  const first=await request('/api/referrals',{method:'POST',cookie:distributor,body:{customerName:'Dispute Customer',customerPhone:'0209998002',ambassadorId:'BP-0001',purchaseLoaves:1,purchaseAmount:15,purchaseAt:new Date().toISOString(),evidence:'First test till record'}});
  assert.equal(first.status,201);
  const second=await request('/api/referrals',{method:'POST',cookie:distributor,body:{customerName:'Dispute Customer',customerPhone:'0209998002',ambassadorId:'BP-0002',purchaseLoaves:1,purchaseAmount:15,purchaseAt:new Date().toISOString(),evidence:'Second test till record'}});
  assert.equal(second.status,201); assert.equal(second.data.disputed,true);
  assert.equal(second.data.referral.status,'disputed');
  const founder=await login('founder','Rise2027!');
  const state=await request('/api/state',{cookie:founder});
  const claims=state.data.referrals.filter(x=>x.disputeId===second.data.referral.disputeId);
  assert.equal(claims.length,2);
  const resolution=await request(`/api/referrals/${second.data.referral.disputeId}/resolve-dispute`,{method:'POST',cookie:founder,body:{winnerReferralId:first.data.referral.id,note:'Test resolution'}});
  assert.equal(resolution.status,200,JSON.stringify(resolution.data));
});

test('Founder pause blocks new referral submissions',async()=>{
  const founder=await login('founder','Rise2027!');
  const distributor=await login('distributor','Bread2027!');
  const pause=await request('/api/founder/pause',{method:'POST',cookie:founder,body:{paused:true}});
  assert.equal(pause.status,200,JSON.stringify(pause.data));
  const blocked=await request('/api/referrals',{method:'POST',cookie:distributor,body:{customerName:'Paused Customer',customerPhone:'0209998003',ambassadorId:'BP-0001',purchaseLoaves:1,purchaseAmount:15,purchaseAt:new Date().toISOString()}});
  assert.equal(blocked.status,423);
  await request('/api/founder/pause',{method:'POST',cookie:founder,body:{paused:false}});
});

test('schema.sql defines required tables, columns, and reconciled CHECK constraints',()=>{
  const schema=fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8');
  assert.match(schema,/CREATE TABLE IF NOT EXISTS sessions\s*\(/);
  assert.match(schema,/sid TEXT PRIMARY KEY/);
  assert.match(schema,/expires_at TIMESTAMPTZ NOT NULL/);
  assert.match(schema,/revoked_at TIMESTAMPTZ/);
  assert.match(schema,/CREATE TABLE IF NOT EXISTS idempotency_keys\s*\(/);
  assert.match(schema,/commission_debt NUMERIC\(12,2\) NOT NULL DEFAULT 0/);
  assert.match(schema,/referral_verified_after_dispute/);
  assert.match(schema,/dispute_reversal/);
  assert.match(schema,/processed_demo/);
  assert.match(schema,/CREATE TABLE IF NOT EXISTS suspension_appeals\s*\([\s\S]*suspension_id TEXT REFERENCES suspensions\(id\)/);
  assert.match(schema,/CREATE TABLE IF NOT EXISTS audit_logs\s*\([\s\S]*actor_account_id TEXT REFERENCES accounts\(id\)/);
});

test('db.js JSON fallback mode persists state and enforces session create/lookup/expiry/delete',async()=>{
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'bread-xp-db-'));
  try{
    const store=createStore({databaseUrl:'',dataDir:tmpDir});
    assert.equal(store.mode,'json');
    const initial=await store.init(()=>({meta:{version:'1.0.0'},users:[{id:'U-1',username:'tester',role:'player'}]}));
    assert.equal(initial.users[0].username,'tester');
    assert.ok(fs.existsSync(path.join(tmpDir,'bread-xp.json')));

    initial.users.push({id:'U-2',username:'second',role:'player'});
    await store.saveState(initial);
    const reloaded=await store.init(()=>({}));
    assert.equal(reloaded.users.length,2);

    const user={id:'U-1',username:'tester',role:'player'};
    const sid=await store.createSession(user,60);
    assert.equal((await store.getSession(sid)).username,'tester');

    await store.deleteSession(sid);
    assert.equal(await store.getSession(sid),null);

    const expiredSid=await store.createSession(user,-1);
    assert.equal(await store.getSession(expiredSid),null);

    assert.equal(resolveSslConfig({databaseUrl:'postgres://localhost/db',pgSslMode:'disable'}),false);
    assert.deepEqual(resolveSslConfig({databaseUrl:'postgres://host.render.com/db',nodeEnv:'production'}),{rejectUnauthorized:false});

    const health=await request('/api/health');
    assert.equal(health.status,200);
    assert.equal(health.data.storageMode,'json');
  }finally{
    fs.rmSync(tmpDir,{recursive:true,force:true});
  }
});

test('concurrent and repeated Idempotency-Key on referral approval awards +100 XP and +GH₵1 once',async()=>{
  const distributor=await login('distributor','Bread2027!');
  const verification=await login('verify','Verify2027!');
  const playerCookie=await login('shadowx','Player2027!');
  const before=(await request('/api/state',{cookie:playerCookie})).data.player;

  const submitted=await request('/api/referrals',{method:'POST',cookie:distributor,body:{customerName:'Idem Customer',customerPhone:'0209998010',ambassadorId:'BP-0001',purchaseLoaves:2,purchaseAmount:30,purchaseAt:new Date().toISOString(),evidence:'Idem till record'}});
  assert.equal(submitted.status,201);
  const rid=submitted.data.referral.id;
  const idemKey=`approve-${rid}-once`;

  const [r1,r2]=await Promise.all([
    request(`/api/referrals/${rid}/decision`,{method:'POST',cookie:verification,headers:{'Idempotency-Key':idemKey},body:{decision:'approve',note:'Concurrent 1'}}),
    request(`/api/referrals/${rid}/decision`,{method:'POST',cookie:verification,headers:{'Idempotency-Key':idemKey},body:{decision:'approve',note:'Concurrent 2'}})
  ]);
  assert.equal(r1.status,200,JSON.stringify(r1.data));
  assert.equal(r2.status,200,JSON.stringify(r2.data));
  assert.equal(r1.data.referral.id,r2.data.referral.id);

  const r3=await request(`/api/referrals/${rid}/decision`,{method:'POST',cookie:verification,headers:{'Idempotency-Key':idemKey},body:{decision:'approve'}});
  assert.equal(r3.status,200);

  const after=(await request('/api/state',{cookie:playerCookie})).data.player;
  assert.equal(after.lifetimeXP,before.lifetimeXP+100);
  assert.equal(after.commissionEarned,before.commissionEarned+1);

  const oversized=await request(`/api/referrals/${rid}/decision`,{method:'POST',cookie:verification,headers:{'Idempotency-Key':'x'.repeat(129)},body:{decision:'approve'}});
  assert.equal(oversized.status,400);
});

test('store.runTransaction rolls back partial mutations on error',async()=>{
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'bread-xp-tx-'));
  try{
    const store=createStore({databaseUrl:'',dataDir:tmpDir});
    await store.init(()=>({meta:{counter:0},players:[{id:'BP-1',lifetimeXP:100}],idempotencyKeys:{}}));
    await assert.rejects(
      store.runTransaction(async tx=>{
        tx.state.players[0].lifetimeXP=999;
        tx.state.meta.counter=42;
        throw new Error('simulated failure');
      }),
      /simulated failure/
    );
    assert.equal(store.getState().players[0].lifetimeXP,100);
    assert.equal(store.getState().meta.counter,0);
    const disk=JSON.parse(fs.readFileSync(path.join(tmpDir,'bread-xp.json'),'utf8'));
    assert.equal(disk.players[0].lifetimeXP,100);
    assert.equal(disk.meta.counter,0);
  }finally{
    fs.rmSync(tmpDir,{recursive:true,force:true});
  }
});

test('duplicate Idempotency-Key on POST /api/finance/batch does not create a second batch',async()=>{
  const finance=await login('finance','Finance2027!');
  const beforeCount=(await request('/api/state',{cookie:finance})).data.paymentBatches.length;
  const key='batch-idem-key-1';
  const first=await request('/api/finance/batch',{method:'POST',cookie:finance,headers:{'Idempotency-Key':key},body:{}});
  assert.equal(first.status,201,JSON.stringify(first.data));
  const second=await request('/api/finance/batch',{method:'POST',cookie:finance,headers:{'Idempotency-Key':key},body:{}});
  assert.equal(second.status,201,JSON.stringify(second.data));
  assert.equal(second.data.batch.id,first.data.batch.id);
  const afterCount=(await request('/api/state',{cookie:finance})).data.paymentBatches.length;
  assert.equal(afterCount,beforeCount+1);
});

test('security headers and Secure cookie flags under x-forwarded-proto https',async()=>{
  const home=await fetch(base+'/');
  assert.equal(home.headers.get('x-content-type-options'),'nosniff');
  assert.equal(home.headers.get('x-frame-options'),'DENY');
  assert.equal(home.headers.get('referrer-policy'),'same-origin');

  const r=await request('/api/login',{method:'POST',headers:{'x-forwarded-proto':'https'},body:{username:'founder',password:'Rise2027!'}});
  assert.equal(r.status,200);
  assert.equal(r.headers.get('x-content-type-options'),'nosniff');
  assert.equal(r.headers.get('x-frame-options'),'DENY');
  assert.equal(r.headers.get('referrer-policy'),'same-origin');
  const sidCookie=r.setCookies.find(c=>c.startsWith('bread_sid='));
  const csrfCookie=r.setCookies.find(c=>c.startsWith('bread_csrf='));
  assert.ok(sidCookie&&sidCookie.includes('; Secure'));
  assert.ok(csrfCookie&&csrfCookie.includes('; Secure'));
});

test('CSRF origin check blocks cross-origin POST with 403',async()=>{
  const founder=await login('founder','Rise2027!');
  const blocked=await request('/api/founder/pause',{method:'POST',cookie:founder,headers:{Origin:'https://evil.example.com'},body:{paused:true}});
  assert.equal(blocked.status,403);
});

test('auth rate limiter returns 429 and Retry-After after exceeding AUTH_RATE_LIMIT_MAX',async()=>{
  const port=await freePort();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bread-xp-rl-'));
  const proc=spawn(process.execPath,['server.js'],{cwd:__dirname,env:{...process.env,PORT:String(port),BREAD_XP_DATA_DIR:dir,AUTH_RATE_LIMIT_MAX:'2',AUTH_RATE_LIMIT_WINDOW_MS:'60000'},stdio:'ignore'});
  try{
    let ok=false;
    for(let i=0;i<60;i++){try{const r=await fetch(`http://127.0.0.1:${port}/api/health`);if(r.ok){ok=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
    assert.ok(ok);
    const attempt=()=>fetch(`http://127.0.0.1:${port}/api/login`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'founder',password:'wrong'})});
    assert.equal((await attempt()).status,401);
    assert.equal((await attempt()).status,401);
    const limited=await attempt();
    assert.equal(limited.status,429);
    assert.ok(Number(limited.headers.get('retry-after'))>=1);
    const body=await limited.json();
    assert.match(body.error,/Too many attempts/);
  }finally{
    proc.kill('SIGTERM');
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('production seed requires SEED_*_PASSWORD env vars and succeeds when all are provided',async()=>{
  const port1=await freePort();
  const dir1=fs.mkdtempSync(path.join(os.tmpdir(),'bread-xp-prod-fail-'));
  const failProc=spawn(process.execPath,['server.js'],{cwd:__dirname,env:{...process.env,NODE_ENV:'production',PORT:String(port1),BREAD_XP_DATA_DIR:dir1},stdio:['ignore','ignore','pipe']});
  let stderr='';
  failProc.stderr.on('data',d=>{stderr+=d.toString();});
  const exitCode=await new Promise(resolve=>failProc.once('exit',resolve));
  fs.rmSync(dir1,{recursive:true,force:true});
  assert.notEqual(exitCode,0);
  assert.match(stderr,/SEED_FOUNDER_PASSWORD/);

  const port2=await freePort();
  const dir2=fs.mkdtempSync(path.join(os.tmpdir(),'bread-xp-prod-ok-'));
  const okProc=spawn(process.execPath,['server.js'],{cwd:__dirname,env:{...process.env,NODE_ENV:'production',PORT:String(port2),BREAD_XP_DATA_DIR:dir2,SEED_FOUNDER_PASSWORD:'ProdFounder2027!',SEED_VERIFY_PASSWORD:'ProdVerify2027!',SEED_SUPPORT_PASSWORD:'ProdSupport2027!',SEED_FINANCE_PASSWORD:'ProdFinance2027!',SEED_DISTRIBUTOR_PASSWORD:'ProdDist2027!',SEED_PLAYER_PASSWORD:'ProdPlayer2027!'},stdio:'ignore'});
  try{
    let ok=false;
    for(let i=0;i<60;i++){try{const r=await fetch(`http://127.0.0.1:${port2}/api/health`);if(r.ok){ok=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
    assert.ok(ok);
    const loginRes=await fetch(`http://127.0.0.1:${port2}/api/login`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'founder',password:'ProdFounder2027!'})});
    assert.equal(loginRes.status,200);
    const sidCookie=loginRes.headers.getSetCookie().find(c=>c.startsWith('bread_sid='));
    assert.ok(sidCookie&&sidCookie.includes('; Secure'));
  }finally{
    okProc.kill('SIGTERM');
    fs.rmSync(dir2,{recursive:true,force:true});
  }
});

test('integrations.js stubs return disabled stub responses and /api/health reports integrations',async()=>{
  assert.deepEqual(integrationStatus(),{otp:false,messaging:false,mobileMoney:false});
  const otp=await sendPhoneOtp({phone:'0240000001',code:'123456'});
  assert.equal(otp.configured,false);
  assert.equal(otp.mode,'stub');
  const msg=await sendNotificationMessage({channel:'whatsapp',to:'0240000001',message:'Hello'});
  assert.equal(msg.configured,false);
  assert.equal(msg.mode,'stub');
  const payout=await initiateMobileMoneyPayout({reference:'PAY-1',phone:'0240000001',amountGhs:10});
  assert.equal(payout.configured,false);
  assert.equal(payout.mode,'stub');
  const cb=verifyMobileMoneyCallback({rawBody:'{}',signature:'sig'});
  assert.equal(cb.configured,false);
  assert.equal(cb.mode,'stub');
  assert.equal(cb.verified,false);

  const health=await request('/api/health');
  assert.equal(health.status,200);
  assert.deepEqual(health.data.integrations,{otp:false,messaging:false,mobileMoney:false});
});

test('.env.example and render.yaml exist and contain no real secrets',()=>{
  const envExample=fs.readFileSync(path.join(__dirname,'.env.example'),'utf8');
  assert.match(envExample,/DATABASE_URL=postgresql:\/\/USER:PASSWORD@HOST:5432\/bread_xp/);
  assert.match(envExample,/SEED_FOUNDER_PASSWORD=CHANGE_ME/);
  assert.doesNotMatch(envExample,/Rise2027!|Verify2027!|Support2027!|Finance2027!|Bread2027!|Player2027!/);

  const renderYaml=fs.readFileSync(path.join(__dirname,'render.yaml'),'utf8');
  assert.match(renderYaml,/name:\s*bread-xp/);
  assert.match(renderYaml,/name:\s*bread-xp-db/);
  assert.match(renderYaml,/buildCommand:\s*npm ci/);
  assert.match(renderYaml,/startCommand:\s*npm start/);
  assert.match(renderYaml,/healthCheckPath:\s*\/api\/health/);
  assert.doesNotMatch(renderYaml,/Rise2027!|Verify2027!|Support2027!|Finance2027!|Bread2027!|Player2027!/);
});

test('public/app.js aligns vault tier, finance batch action, founder permanent ban, profile select, and boot session check',()=>{
  const appJs=fs.readFileSync(path.join(__dirname,'public','app.js'),'utf8');
  assert.match(appJs,/function vault\(\)\{[\s\S]*p\.lifetimeXP>=/);
  assert.match(appJs,/\['finance_admin','founder'\]\.includes\(role\)&&b\.status==='approved_for_processing'/);
  assert.match(appJs,/canPermanent=ps\.dataset\.status==='suspended'&&state\.user\.role==='founder'/);
  assert.match(appJs,/permanent:Boolean\(ev\.target\.permanent\?\.checked\)/);
  assert.match(appJs,/selectField\('Preferred payment method','paymentMethod',\[[^\]]+\],p\.paymentMethod\)/);
  assert.match(appJs,/bread_csrf=/);
});

test('staging DB guard blocks prod and staging-live DATABASE_URLs when DEPLOY_ENV=staging',()=>{
  assert.throws(
    ()=>assertStagingDbSafe({databaseUrl:'postgres://user:pass@dpg-prod-host.render.com:5432/bread_xp',deployEnv:'staging'}),
    /Staging guard blocked/
  );
  assert.throws(
    ()=>assertStagingDbSafe({databaseUrl:'postgres://user:pass@host.render.com:5432/bread_xp_prod',deployEnv:'staging'}),
    /Staging guard blocked/
  );
  assert.throws(
    ()=>assertStagingDbSafe({databaseUrl:'postgres://user:pass@bread-xp-staging-live.render.com:5432/bread_xp',deployEnv:'staging'}),
    /Staging guard blocked/
  );
  assert.doesNotThrow(
    ()=>assertStagingDbSafe({databaseUrl:'postgres://user:pass@bread-xp-staging.render.com:5432/bread_xp_staging',deployEnv:'staging'})
  );
  assert.doesNotThrow(
    ()=>assertStagingDbSafe({databaseUrl:'postgres://user:pass@dpg-prod-host.render.com:5432/bread_xp',deployEnv:'production'})
  );
});

test('scripts/verify-postgres.js refuses to run when DATABASE_URL is unset',async()=>{
  const proc=spawn(process.execPath,[path.join(__dirname,'scripts','verify-postgres.js')],{
    cwd:__dirname,
    env:{...process.env,DATABASE_URL:''},
    stdio:['ignore','ignore','pipe']
  });
  let stderr='';
  proc.stderr.on('data',d=>{stderr+=d.toString();});
  const code=await new Promise(resolve=>proc.once('exit',resolve));
  assert.notEqual(code,0);
  assert.match(stderr,/DATABASE_URL is required/);
});

function createMockPgPool(){
  const accounts=new Map();
  const sessions=new Map();
  const systemSettings=new Map();
  async function query(sql,params=[]){
    const s=sql.trim();
    if(s==='BEGIN'||s==='COMMIT'||s==='ROLLBACK'||s.startsWith('-- Bread XP'))return {rows:[]};
    if(s.startsWith('SELECT setting_value FROM system_settings')){
      const val=systemSettings.get('bread_xp_state');
      return {rows:val?[{setting_value:structuredClone(val)}]:[]};
    }
    if(s.startsWith('SELECT id, username, password_hash, role, display_name')&&s.includes('FROM accounts')){
      const [id,username]=params;
      const found=[...accounts.values()].find(a=>a.id===id||a.username.toLowerCase()===String(username).toLowerCase());
      return {rows:found?[{...found}]:[]};
    }
    if(s.startsWith('INSERT INTO accounts')){
      const [id,username,password_hash,role,display_name]=params;
      const conflictId=accounts.has(id);
      const conflictUser=[...accounts.values()].some(a=>a.username.toLowerCase()===String(username).toLowerCase());
      if(s.includes('ON CONFLICT DO NOTHING')){
        if(conflictId||conflictUser)return {rows:[]};
      }else{
        if(conflictUser)throw new Error('duplicate key value violates unique constraint "accounts_username_key"');
        if(conflictId)throw new Error('duplicate key value violates unique constraint "accounts_pkey"');
      }
      accounts.set(id,{id,username,password_hash,role,display_name,is_active:true});
      return {rows:[{id}]};
    }
    if(s.startsWith('INSERT INTO system_settings')){
      const [jsonStr,changedBy]=params;
      if(!accounts.has(changedBy))throw new Error('insert or update on table "system_settings" violates foreign key constraint "system_settings_changed_by_fkey"');
      systemSettings.set('bread_xp_state',JSON.parse(jsonStr));
      return {rows:[]};
    }
    if(s.startsWith('SELECT user_payload FROM sessions')){
      const [sid]=params;
      const sess=sessions.get(sid);
      if(!sess||sess.revoked_at||sess.expires_at<=Date.now())return {rows:[]};
      return {rows:[{user_payload:sess.user_payload}]};
    }
    return {rows:[]};
  }
  return {
    accounts,
    sessions,
    systemSettings,
    query,
    async connect(){return {query,release(){}};},
    async end(){}
  };
}

test('postgres syncAccounts seeds missing accounts on empty DB and preserves existing accounts/sessions on repeat init',async()=>{
  const mockPool=createMockPgPool();
  const dbUrl='postgres://user:pass@bread-xp-staging.render.com:5432/bread_xp_staging';

  // 1. First-time seeding into empty accounts table
  const store1=createStore({databaseUrl:dbUrl,deployEnv:'staging',pool:mockPool});
  const s1=await store1.init(()=>({
    users:[
      {id:'U-FOUNDER',username:'founder',passwordHash:'seed-hash-1',role:'founder',displayName:'Founder'},
      {id:'U-VERIFY',username:'verify',passwordHash:'seed-verify-1',role:'verification_admin',displayName:'Verification Admin'}
    ]
  }));
  assert.equal(mockPool.accounts.size,2);
  assert.equal(s1.users[0].id,'U-FOUNDER');

  // 2. Simulate pre-existing founder with different id, custom password_hash, role, and active session,
  //    plus empty bread_xp_state (re-running seed with a different SEED_FOUNDER_PASSWORD)
  mockPool.accounts.clear();
  mockPool.systemSettings.clear();
  mockPool.accounts.set('EXISTING-FOUNDER-99',{
    id:'EXISTING-FOUNDER-99',
    username:'founder',
    password_hash:'custom-prod-hash',
    role:'founder',
    display_name:'Real Founder',
    is_active:true
  });
  mockPool.sessions.set('active-sid-1',{
    sid:'active-sid-1',
    account_id:'EXISTING-FOUNDER-99',
    user_payload:{id:'EXISTING-FOUNDER-99',username:'founder',role:'founder'},
    expires_at:Date.now()+60000,
    revoked_at:null
  });

  const store2=createStore({databaseUrl:dbUrl,deployEnv:'staging',pool:mockPool});
  const s2=await store2.init(()=>({
    users:[
      {id:'U-FOUNDER',username:'founder',passwordHash:'new-seed-password-hash',role:'founder',displayName:'Seeded Founder'},
      {id:'U-VERIFY',username:'verify',passwordHash:'seed-verify-2',role:'verification_admin',displayName:'Verification Admin'}
    ]
  }));

  // Founder row and session preserved untouched; state aligned to EXISTING-FOUNDER-99; only missing 'verify' inserted
  assert.equal(mockPool.accounts.size,2);
  const founderRow=mockPool.accounts.get('EXISTING-FOUNDER-99');
  assert.ok(founderRow);
  assert.equal(founderRow.password_hash,'custom-prod-hash');
  assert.equal(founderRow.display_name,'Real Founder');
  assert.equal(s2.users[0].id,'EXISTING-FOUNDER-99');
  assert.equal(s2.users[0].passwordHash,'custom-prod-hash');
  assert.ok(mockPool.accounts.has('U-VERIFY'));
  assert.equal((await store2.getSession('active-sid-1')).id,'EXISTING-FOUNDER-99');
});
