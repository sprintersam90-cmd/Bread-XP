'use strict';

// Opt-in integration tests; never target DATABASE_URL or production by default.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const enabled = Boolean(process.env.BREAD_XP_TEST_DATABASE_URL && process.env.BREAD_XP_ALLOW_TEST_DB === '1');
if (enabled) {
  process.env.DATABASE_URL = process.env.BREAD_XP_TEST_DATABASE_URL;
  process.env.BREAD_XP_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('base64');
  process.env.BREAD_XP_LOOKUP_HMAC_KEY ||= crypto.randomBytes(32).toString('base64');
}
const { getPool, closeDatabase } = require('../db');
const { createSession, findSession, revokeSession, revokeAccountSessions } = require('../repositories/sessions');

test('Neon sessions persist across requests, expire, revoke, and respect account/player status', {
  skip: !enabled && 'Set BREAD_XP_TEST_DATABASE_URL and BREAD_XP_ALLOW_TEST_DB=1 for the isolated development database.'
}, async () => {
  const pool = getPool();
  const tag = 'SESSION_TEST_' + crypto.randomBytes(6).toString('hex');
  const accountId = tag + '_account';
  const playerId = tag + '_player';
  const sessions = [];
  try {
    await pool.query(
      'INSERT INTO accounts (id,username,password_hash,role,display_name) VALUES ($1,$2,$3,$4,$5)',
      [accountId, tag.toLowerCase(), 'test-only', 'player', 'Session Test']
    );
    await pool.query(
      `INSERT INTO players
       (id,account_id,first_name,gaming_username,phone_ciphertext,phone_lookup_hash,campus,referral_code,invitation_code,preferred_payment_method)
       VALUES ($1,$2,'Test',$3,$4,$5,'Test campus',$6,$7,'MTN MoMo')`,
      [playerId, accountId, tag, Buffer.from('test'), tag, tag+'_REF', tag+'_INV']
    );

    const created = await createSession(accountId, 3600);
    sessions.push(created.token);
    assert.equal((await findSession(created.token)).id, accountId);

    await pool.query("UPDATE players SET status='suspended' WHERE id=$1", [playerId]);
    assert.equal((await findSession(created.token)).id, accountId, 'suspended player must retain access to appeal');

    await pool.query("UPDATE players SET status='permanently_banned' WHERE id=$1", [playerId]);
    assert.equal(await findSession(created.token), null, 'permanently banned player must be denied');

    await pool.query("UPDATE players SET status='active' WHERE id=$1", [playerId]);
    assert.equal(await revokeSession(created.token), true);
    assert.equal(await findSession(created.token), null);
    assert.equal(await revokeSession(created.token), false);

    const second = await createSession(accountId, 3600);
    sessions.push(second.token);
    assert.equal(await revokeAccountSessions(accountId), 1);
    assert.equal(await findSession(second.token), null);

    const expiring = await createSession(accountId, 3600);
    sessions.push(expiring.token);
    await pool.query("UPDATE sessions SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 minute' WHERE id_hash = $1", [
      require('../repositories/sessions').hashSessionToken(expiring.token)
    ]);
    assert.equal(await findSession(expiring.token), null, 'expired session must be rejected');

    await assert.rejects(createSession(accountId, 30), /between one minute and thirty days/);
  } finally {
    await pool.query('DELETE FROM sessions WHERE account_id=$1', [accountId]);
    await pool.query('DELETE FROM players WHERE id=$1', [playerId]);
    await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
    await closeDatabase();
  }
});
