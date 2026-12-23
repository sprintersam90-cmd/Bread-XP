'use strict';

const crypto = require('node:crypto');
const { withTransaction, getPool } = require('../db');
const { encryptSensitive, lookupHash, passwordHash, verifyPassword, normalizePhone } = require('../security');

const makeId = prefix => prefix + '_' + crypto.randomBytes(8).toString('hex');

async function findAccountByUsername(username) {
  const result = await getPool().query(
    'SELECT id, username, password_hash, role, display_name, is_active FROM accounts WHERE lower(username) = lower($1) LIMIT 1',
    [String(username ?? '').trim()]
  );
  return result.rows[0] || null;
}

async function createPlayerAccount(input) {
  const firstName = String(input.firstName ?? '').trim();
  const username = String(input.username ?? '').trim();
  const phone = normalizePhone(input.phone);
  const campus = String(input.campus ?? '').trim();
  const password = String(input.password ?? '');
  const paymentMethod = String(input.paymentMethod || 'MTN MoMo').trim();
  const allowedPaymentMethods = ['MTN MoMo', 'Telecel Cash', 'AT Money', 'Bank transfer'];

  if (!firstName || !username || !phone || !campus || password.length < 8) {
    throw Object.assign(new Error('Complete all required fields. Password must be at least 8 characters.'), { status: 400 });
  }
  if (!allowedPaymentMethods.includes(paymentMethod)) {
    throw Object.assign(new Error('Choose a supported payment method.'), { status: 400 });
  }

  const phoneHash = lookupHash(phone);
  return withTransaction(async client => {
    const existing = await client.query(
      'SELECT 1 FROM accounts WHERE lower(username) = lower($1) UNION ALL SELECT 1 FROM players WHERE phone_lookup_hash = $2 LIMIT 1',
      [username, phoneHash]
    );
    if (existing.rowCount) {
      throw Object.assign(new Error('That username or phone number is already registered.'), { status: 409 });
    }

    let inviterId = null;
    const invitationCode = String(input.invitationCode ?? '').trim().toUpperCase();
    if (invitationCode) {
      const inviter = await client.query(
        'SELECT id FROM players WHERE upper(invitation_code) = $1 AND status = $2 LIMIT 1',
        [invitationCode, 'active']
      );
      if (!inviter.rowCount) {
        throw Object.assign(new Error('Invitation code was not recognised.'), { status: 400 });
      }
      inviterId = inviter.rows[0].id;
    }

    const accountId = makeId('U');
    const playerId = makeId('BP');
    const referralCode = username.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) + crypto.randomBytes(2).toString('hex').toUpperCase();
    const playerInvitationCode = 'INV-' + crypto.randomBytes(5).toString('hex').toUpperCase();

    await client.query(
      'INSERT INTO accounts (id, username, password_hash, role, display_name) VALUES ($1, $2, $3, $4, $5)',
      [accountId, username.toLowerCase(), passwordHash(password), 'player', username]
    );
    await client.query(
      `INSERT INTO players
       (id, account_id, first_name, gaming_username, phone_ciphertext, phone_lookup_hash,
        campus, referral_code, invitation_code, invited_by_player_id, preferred_payment_method,
        payment_details_ciphertext)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [playerId, accountId, firstName, username, encryptSensitive(phone), phoneHash, campus,
       referralCode, playerInvitationCode, inviterId, paymentMethod, encryptSensitive(phone)]
    );

    return {
      account: { id: accountId, username: username.toLowerCase(), role: 'player', displayName: username },
      player: { id: playerId, firstName, username, campus, referralCode, invitationCode: playerInvitationCode, status: 'active' }
    };
  });
}

async function authenticateAccount(username, password) {
  const account = await findAccountByUsername(username);
  if (!account || !account.is_active || !verifyPassword(password, account.password_hash)) return null;
  const playerResult = account.role === 'player'
    ? await getPool().query(
        'SELECT id, first_name, gaming_username, campus, referral_code, invitation_code, status FROM players WHERE account_id = $1 LIMIT 1',
        [account.id]
      )
    : { rows: [] };
  if (account.role === 'player' && !playerResult.rowCount) return null;
  if (playerResult.rows[0] && playerResult.rows[0].status === 'permanently_banned') return null;
  return {
    id: account.id,
    username: account.username,
    role: account.role,
    displayName: account.display_name,
    playerId: playerResult.rows[0]?.id || null
  };
}

module.exports = { findAccountByUsername, authenticateAccount, createPlayerAccount };
