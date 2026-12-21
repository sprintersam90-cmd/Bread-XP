'use strict';

const crypto = require('node:crypto');

function requiredKey(name, bytes) {
  const raw = process.env[name];
  if (!raw) throw new Error(name + ' is not configured.');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== bytes) throw new Error(name + ' must be a base64-encoded ' + bytes + '-byte key.');
  return key;
}

function encryptSensitive(value) {
  const key = requiredKey('BREAD_XP_ENCRYPTION_KEY', 32);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
}

function decryptSensitive(payload) {
  const key = requiredKey('BREAD_XP_ENCRYPTION_KEY', 32);
  const data = Buffer.from(payload);
  if (data.length < 28) throw new Error('Encrypted value is invalid.');
  const nonce = data.subarray(0, 12);
  const tag = data.subarray(12, 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

function lookupHash(value) {
  const key = requiredKey('BREAD_XP_LOOKUP_HMAC_KEY', 32);
  return crypto.createHmac('sha256', key).update(String(value)).digest('hex');
}

function passwordHash(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + key.toString('hex');
}

function verifyPassword(password, stored) {
  try {
    const [scheme, saltHex, keyHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const expected = Buffer.from(keyHex, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function normalizePhone(value) {
  return String(value ?? '').trim().replace(/[^\\d+]/g, '');
}

module.exports = {
  encryptSensitive,
  decryptSensitive,
  lookupHash,
  passwordHash,
  verifyPassword,
  normalizePhone
};
