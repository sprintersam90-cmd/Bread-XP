'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore, assertStagingDbSafe } = require('../db');

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function httpReq(base, route, { method = 'GET', body, cookie, headers = {} } = {}) {
  const res = await fetch(base + route, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  return { status: res.status, data, setCookies };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL || '';
  if (!databaseUrl) {
    console.error('ERROR: DATABASE_URL is required to run scripts/verify-postgres.js.');
    process.exit(1);
  }

  assertStagingDbSafe({ databaseUrl, deployEnv: process.env.DEPLOY_ENV || '' });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const serverPath = path.resolve(__dirname, '..', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });

  const results = [];
  let store1 = null;
  let store2 = null;
  let originalState = null;
  const createdSids = [];
  const createdIdemKeys = [];
  let createdAccountId = null;

  try {
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        const h = await httpReq(base, '/api/health');
        if (h.status === 200 && h.data.storageMode === 'postgres') {
          ready = true;
          break;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, `Bread XP server did not start in postgres mode. stderr: ${stderr}`);

    store1 = createStore({ databaseUrl, deployEnv: process.env.DEPLOY_ENV || '' });
    await store1.init(() => ({}));
    originalState = structuredClone(store1.getState());

    const suffix = crypto.randomBytes(3).toString('hex');
    const testUser = `pgverify_${suffix}`;
    const testPhone = `020${Math.floor(1000000 + Math.random() * 8999999)}`;
    const testPass = 'VerifyPg2027!';

    // (a) Player registration with unique referral code and separate invitation code
    const reg = await httpReq(base, '/api/register', {
      method: 'POST',
      body: {
        firstName: 'PgVerify',
        username: testUser,
        phone: testPhone,
        campus: 'Cape Coast Technical University',
        password: testPass
      }
    });
    assert.equal(reg.status, 201, `Registration failed: ${JSON.stringify(reg.data)}`);
    const regCookie = reg.setCookies.find(c => c.startsWith('bread_sid=')).split(';')[0];
    createdSids.push(regCookie.slice('bread_sid='.length));

    const playerState = await httpReq(base, '/api/state', { cookie: regCookie });
    assert.equal(playerState.status, 200);
    const player = playerState.data.player;
    createdAccountId = playerState.data.user.id;
    assert.ok(player.referralCode && player.invitationCode);
    assert.notEqual(player.referralCode, player.invitationCode);
    results.push({ check: 'a_player_registration_codes', status: 'PASS', playerId: player.id });

    // (b) Login + session lookup across a fresh createStore reconnect
    const loginRes = await httpReq(base, '/api/login', {
      method: 'POST',
      body: { username: testUser, password: testPass }
    });
    assert.equal(loginRes.status, 200);
    const loginCookie = loginRes.setCookies.find(c => c.startsWith('bread_sid=')).split(';')[0];
    const sid = loginCookie.slice('bread_sid='.length);
    createdSids.push(sid);

    store2 = createStore({ databaseUrl, deployEnv: process.env.DEPLOY_ENV || '' });
    await store2.init(() => ({}));
    const persistedUser = await store2.getSession(sid);
    assert.ok(persistedUser, 'Session was not persisted in PostgreSQL sessions table');
    assert.equal(persistedUser.username, testUser.toLowerCase());
    results.push({ check: 'b_postgres_session_persistence', status: 'PASS' });

    // (c) Referral submission + role-checked approval awarding +100 XP and +GH₵1 once
    const distLogin = await httpReq(base, '/api/login', {
      method: 'POST',
      body: { username: 'distributor', password: process.env.SEED_DISTRIBUTOR_PASSWORD || 'Bread2027!' }
    });
    assert.equal(distLogin.status, 200);
    const distCookie = distLogin.setCookies.find(c => c.startsWith('bread_sid=')).split(';')[0];
    createdSids.push(distCookie.slice('bread_sid='.length));

    const custPhone = `024${Math.floor(1000000 + Math.random() * 8999999)}`;
    const refRes = await httpReq(base, '/api/referrals', {
      method: 'POST',
      cookie: distCookie,
      body: {
        customerName: 'PG Verify Customer',
        customerPhone: custPhone,
        ambassadorId: player.id,
        purchaseLoaves: 2,
        purchaseAmount: 30,
        purchaseAt: new Date().toISOString(),
        evidence: 'PG verification receipt'
      }
    });
    assert.equal(refRes.status, 201);
    const refId = refRes.data.referral.id;

    const forbidden = await httpReq(base, `/api/referrals/${refId}/decision`, {
      method: 'POST',
      cookie: loginCookie,
      body: { decision: 'approve' }
    });
    assert.equal(forbidden.status, 403);

    const verLogin = await httpReq(base, '/api/login', {
      method: 'POST',
      body: { username: 'verify', password: process.env.SEED_VERIFY_PASSWORD || 'Verify2027!' }
    });
    assert.equal(verLogin.status, 200);
    const verCookie = verLogin.setCookies.find(c => c.startsWith('bread_sid=')).split(';')[0];
    createdSids.push(verCookie.slice('bread_sid='.length));

    const idemKey = `pg-verify-${refId}`;
    createdIdemKeys.push(`POST:/api/referrals/${refId}/decision:${idemKey}`);

    const approve1 = await httpReq(base, `/api/referrals/${refId}/decision`, {
      method: 'POST',
      cookie: verCookie,
      headers: { 'Idempotency-Key': idemKey },
      body: { decision: 'approve', note: 'PG verification' }
    });
    assert.equal(approve1.status, 200);

    const after1 = (await httpReq(base, '/api/state', { cookie: loginCookie })).data.player;
    assert.equal(after1.lifetimeXP, 100);
    assert.equal(after1.commissionEarned, 1);
    results.push({ check: 'c_referral_role_check_and_award', status: 'PASS' });

    // (d) Duplicate Idempotency-Key replay returns cached response without double-crediting
    const approve2 = await httpReq(base, `/api/referrals/${refId}/decision`, {
      method: 'POST',
      cookie: verCookie,
      headers: { 'Idempotency-Key': idemKey },
      body: { decision: 'approve', note: 'PG replay' }
    });
    assert.equal(approve2.status, 200);
    const after2 = (await httpReq(base, '/api/state', { cookie: loginCookie })).data.player;
    assert.equal(after2.lifetimeXP, 100);
    assert.equal(after2.commissionEarned, 1);
    results.push({ check: 'd_idempotency_replay', status: 'PASS' });

    // (e) runTransaction rollback leaves zero partial state on error
    await assert.rejects(
      store2.runTransaction(async tx => {
        tx.state.meta.verifyRollbackProbe = true;
        throw new Error('intentional-rollback-test');
      }),
      /intentional-rollback-test/
    );
    const afterRollback = await store2.init(() => ({}));
    assert.equal(afterRollback.meta?.verifyRollbackProbe, undefined);
    results.push({ check: 'e_transaction_rollback', status: 'PASS' });

    console.log(JSON.stringify({ ok: true, mode: 'postgres', checks: results }, null, 2));
  } finally {
    child.kill('SIGTERM');
    if (store1 && originalState) {
      try {
        await store1.saveState(originalState);
        if (createdSids.length) {
          await store1.pool.query('DELETE FROM sessions WHERE sid = ANY($1)', [createdSids]);
        }
        if (createdIdemKeys.length) {
          await store1.pool.query('DELETE FROM idempotency_keys WHERE key = ANY($1)', [createdIdemKeys]);
        }
        if (createdAccountId) {
          await store1.pool.query(
            `DELETE FROM accounts WHERE id = $1 AND username LIKE 'pgverify_%'`,
            [createdAccountId]
          );
        }
      } catch (cleanupErr) {
        console.error('Cleanup warning:', cleanupErr.message);
      }
    }
    if (store2) await store2.close().catch(() => {});
    if (store1) await store1.close().catch(() => {});
  }
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exit(1);
});
