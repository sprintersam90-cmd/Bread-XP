'use strict';

const crypto = require('node:crypto');
const { getPool } = require('../db');

const SESSION_TTL_SECONDS = 12 * 60 * 60;

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function createSession(accountId, ttlSeconds = SESSION_TTL_SECONDS) {
  if (!accountId) throw new Error('An account is required to create a session.');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 30 * 24 * 60 * 60) {
    throw new Error('Session lifetime must be between one minute and thirty days.');
  }
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await getPool().query(
    'INSERT INTO sessions (id_hash, account_id, expires_at) VALUES ($1, $2, $3)',
    [hashSessionToken(token), accountId, expiresAt]
  );
  return { token, expiresAt };
}

async function findSession(token) {
  if (!/^[a-f0-9]{64}$/i.test(String(token || ''))) return null;
  const tokenHash = hashSessionToken(token);
  const result = await getPool().query(
    `SELECT a.id, a.username, a.role, a.display_name, a.is_active,
            p.id AS player_id, p.status AS player_status
       FROM sessions s
       JOIN accounts a ON a.id = s.account_id
       LEFT JOIN players p ON p.account_id = a.id
      WHERE s.id_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
      LIMIT 1`,
    [tokenHash]
  );
  const row = result.rows[0];
  // Suspended players retain access to submit an appeal; permanently banned players do not.
  if (!row || !row.is_active || (row.role === 'player' && (!row.player_id || row.player_status === 'permanently_banned'))) {
    return null;
  }
  await getPool().query('UPDATE sessions SET last_seen_at = now() WHERE id_hash = $1', [tokenHash]);
  return { id: row.id, username: row.username, role: row.role, displayName: row.display_name, playerId: row.player_id || null };
}

async function revokeSession(token) {
  if (!/^[a-f0-9]{64}$/i.test(String(token || ''))) return false;
  const result = await getPool().query(
    'UPDATE sessions SET revoked_at = now() WHERE id_hash = $1 AND revoked_at IS NULL',
    [hashSessionToken(token)]
  );
  return result.rowCount === 1;
}

async function revokeAccountSessions(accountId) {
  const result = await getPool().query(
    'UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL',
    [accountId]
  );
  return result.rowCount;
}

module.exports = { createSession, findSession, revokeSession, revokeAccountSessions, hashSessionToken };
