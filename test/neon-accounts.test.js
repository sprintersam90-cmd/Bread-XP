'use strict';

// Isolated account repository integration tests. Requires the dedicated Neon dev URL.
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
const { createPlayerAccount, authenticateAccount } = require('../repositories/accounts');
const { decryptSensitive } = require('../security');

test('Neon account registration encrypts private data, prevents duplicates and authenticates safely', {
  skip: !enabled && 'Set BREAD_XP_TEST_DATABASE_URL and BREAD_XP_ALLOW_TEST_DB=1 for the isolated development database.'
}, async () => {
  const pool = getPool();
  const tag = 'ACCOUNT_TEST_' + crypto.randomBytes(6).toString('hex');
  const username = tag.toLowerCase();
  let accountId = null;
  let playerId = null;
  try {
    const created = await createPlayerAccount({
      firstName: 'Test',
      username,
      phone: '+23320' + String(1000000 + crypto.randomInt(8000000)).padStart(7, '0'),
      campus: 'Neon test campus',
      password: 'TestPassword2026!',
      paymentMethod: 'MTN MoMo'
    });
    accountId = created.account.id;
    playerId = created.player.id;
    assert.equal(created.account.role, 'player');
    assert.equal(created.player.status, 'active');

    const stored = await pool.query(
      'SELECT phone_ciphertext, phone_lookup_hash, payment_details_ciphertext FROM players WHERE id=$1',
      [playerId]
    );
    assert.ok(Buffer.isBuffer(stored.rows[0].phone_ciphertext));
    assert.notEqual(stored.rows[0].phone_lookup_hash, decryptSensitive(stored.rows[0].phone_ciphertext));
    assert.equal(decryptSensitive(stored.rows[0].payment_details_ciphertext), decryptSensitive(stored.rows[0].phone_ciphertext));

    const authenticated = await authenticateAccount(username, 'TestPassword2026!');
    assert.equal(authenticated.id, accountId);
    assert.equal(authenticated.playerId, playerId);
    assert.equal(await authenticateAccount(username, 'wrong-password'), null);

    await assert.rejects(
      createPlayerAccount({
        firstName: 'Duplicate', username: username.toUpperCase(),
        phone: '+233201234567', campus: 'Neon test campus',
        password: 'TestPassword2026!', paymentMethod: 'MTN MoMo'
      }),
      error => error.status === 409
    );

    await pool.query("UPDATE players SET status='permanently_banned' WHERE id=$1", [playerId]);
    assert.equal(await authenticateAccount(username, 'TestPassword2026!'), null);
  } finally {
    if (playerId) await pool.query('DELETE FROM players WHERE id=$1', [playerId]);
    if (accountId) await pool.query('DELETE FROM accounts WHERE id=$1', [accountId]);
    await closeDatabase();
  }
});
