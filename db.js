'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function resolveSslConfig({ databaseUrl = '', pgSslMode = '', nodeEnv = '' } = {}) {
  const mode = String(pgSslMode || '').toLowerCase();
  if (mode === 'disable') return false;
  if (
    mode === 'require' ||
    nodeEnv === 'production' ||
    /sslmode=require/i.test(databaseUrl) ||
    /\.render\.com/i.test(databaseUrl)
  ) {
    return { rejectUnauthorized: false };
  }
  return false;
}

function validateIdempotencyKey(key) {
  if (key === undefined || key === null || key === '') return null;
  if (typeof key !== 'string') {
    throw Object.assign(new Error('Invalid Idempotency-Key.'), { status: 400 });
  }
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 128) {
    throw Object.assign(new Error('Idempotency-Key must be between 1 and 128 characters.'), { status: 400 });
  }
  return trimmed;
}

function assertStagingDbSafe({ databaseUrl = '', deployEnv = '' } = {}) {
  if (String(deployEnv || '').toLowerCase() !== 'staging' || !databaseUrl) return;
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('Invalid DATABASE_URL while DEPLOY_ENV=staging.');
  }
  const host = (parsed.hostname || '').toLowerCase();
  const dbName = (parsed.pathname || '').replace(/^\/+/, '').toLowerCase();
  if (/(prod|staging-live)/.test(host) || /(prod|staging-live)/.test(dbName)) {
    throw new Error(
      `Staging guard blocked DATABASE_URL (host="${host}", db="${dbName}"): DEPLOY_ENV=staging cannot connect to a "prod" or "staging-live" database.`
    );
  }
}

function createStore(options = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? '';
  const deployEnv = options.deployEnv ?? process.env.DEPLOY_ENV ?? '';
  const pgSslMode = options.pgSslMode ?? process.env.PGSSLMODE ?? '';
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? '';
  const dataDir = options.dataDir ?? process.env.BREAD_XP_DATA_DIR ?? path.join(__dirname, 'data');
  const dbFile = path.join(dataDir, 'bread-xp.json');

  assertStagingDbSafe({ databaseUrl, deployEnv });

  let currentState = null;

  if (!databaseUrl) {
    const sessions = new Map();
    let txQueue = Promise.resolve();

    async function saveJsonFile(state) {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${dbFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, dbFile);
    }

    const store = {
      mode: 'json',
      dataDir,
      dbFile,
      getState() {
        return currentState;
      },
      async init(seedFn) {
        fs.mkdirSync(dataDir, { recursive: true });
        let state;
        try {
          state = fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : seedFn();
        } catch (err) {
          console.error('Database file invalid:', err);
          state = seedFn();
        }
        if (!state.idempotencyKeys) state.idempotencyKeys = {};
        currentState = state;
        if (!fs.existsSync(dbFile)) {
          await saveJsonFile(state);
        }
        return currentState;
      },
      async saveState(state) {
        if (!state.idempotencyKeys) state.idempotencyKeys = {};
        currentState = state;
        await saveJsonFile(state);
      },
      async runTransaction(fn) {
        const run = async () => {
          const snapshot = structuredClone(currentState);
          const working = structuredClone(currentState);
          if (!working.idempotencyKeys) working.idempotencyKeys = {};
          const tx = { state: working, mode: 'json' };
          try {
            const result = await fn(tx);
            currentState = tx.state;
            await saveJsonFile(currentState);
            return result;
          } catch (err) {
            currentState = snapshot;
            throw err;
          }
        };
        const next = txQueue.then(run, run);
        txQueue = next.catch(() => {});
        return next;
      },
      async withIdempotency({ key, scope, tx, run }) {
        const validKey = validateIdempotencyKey(key);
        if (!validKey) return await run();
        if (!tx) {
          return await store.runTransaction(innerTx => store.withIdempotency({ key: validKey, scope, tx: innerTx, run }));
        }
        if (!tx.state.idempotencyKeys) tx.state.idempotencyKeys = {};
        const scopedKey = `${scope}:${validKey}`;
        const existing = tx.state.idempotencyKeys[scopedKey];
        if (existing) {
          return existing.response_json;
        }
        const result = await run();
        tx.state.idempotencyKeys[scopedKey] = {
          key: validKey,
          scope,
          response_json: result,
          created_at: new Date().toISOString()
        };
        return result;
      },
      async createSession(user, ttlSeconds = 43200) {
        const sid = crypto.randomBytes(32).toString('hex');
        sessions.set(sid, {
          user,
          createdAt: Date.now(),
          expiresAt: Date.now() + ttlSeconds * 1000,
          revokedAt: null
        });
        return sid;
      },
      async getSession(sid) {
        if (!sid) return null;
        const entry = sessions.get(sid);
        if (!entry || entry.revokedAt !== null || entry.expiresAt <= Date.now()) {
          if (entry && entry.expiresAt <= Date.now()) sessions.delete(sid);
          return null;
        }
        return entry.user;
      },
      async deleteSession(sid) {
        if (!sid) return;
        const entry = sessions.get(sid);
        if (entry) entry.revokedAt = Date.now();
        sessions.delete(sid);
      },
      async close() {}
    };
    return store;
  }

  const pool = options.pool || new (require('pg').Pool)({
    connectionString: databaseUrl,
    ssl: resolveSslConfig({ databaseUrl, pgSslMode, nodeEnv })
  });

  async function syncAccounts(client, users = []) {
    for (const u of users) {
      const existing = await client.query(
        `SELECT id, username, password_hash, role, display_name
         FROM accounts
         WHERE id = $1 OR LOWER(username) = LOWER($2)
         LIMIT 1`,
        [u.id, u.username]
      );
      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        u.id = row.id;
        if (row.password_hash) u.passwordHash = row.password_hash;
        if (row.role) u.role = row.role;
        if (row.display_name) u.displayName = row.display_name;
        continue;
      }
      const inserted = await client.query(
        `INSERT INTO accounts (id, username, password_hash, role, display_name)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [u.id, u.username, u.passwordHash, u.role, u.displayName || u.username]
      );
      if (inserted.rows.length === 0) {
        const retry = await client.query(
          `SELECT id, password_hash, role, display_name
           FROM accounts
           WHERE id = $1 OR LOWER(username) = LOWER($2)
           LIMIT 1`,
          [u.id, u.username]
        );
        if (retry.rows.length > 0) {
          const row = retry.rows[0];
          u.id = row.id;
          if (row.password_hash) u.passwordHash = row.password_hash;
          if (row.role) u.role = row.role;
          if (row.display_name) u.displayName = row.display_name;
        }
      }
    }
  }

  async function saveWithClient(client, state) {
    await syncAccounts(client, state.users || []);
    const actorId =
      (state.users || []).find(u => u.role === 'founder')?.id ||
      (state.users || [])[0]?.id;
    await client.query(
      `INSERT INTO system_settings (setting_key, setting_value, effective_at, changed_by)
       VALUES ('bread_xp_state', $1::jsonb, now(), $2)
       ON CONFLICT (setting_key) DO UPDATE SET
         setting_value = EXCLUDED.setting_value,
         effective_at = now(),
         changed_by = EXCLUDED.changed_by`,
      [JSON.stringify(state), actorId]
    );
  }

  const store = {
    mode: 'postgres',
    pool,
    syncAccounts,
    getState() {
      return currentState;
    },
    async init(seedFn) {
      const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
      await pool.query(schemaSql);
      const existing = await pool.query(
        `SELECT setting_value FROM system_settings WHERE setting_key = 'bread_xp_state'`
      );
      if (existing.rows.length > 0) {
        currentState = existing.rows[0].setting_value;
        return currentState;
      }
      const initialState = seedFn();
      await this.saveState(initialState);
      return currentState;
    },
    async saveState(state) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await saveWithClient(client, state);
        await client.query('COMMIT');
        currentState = state;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async runTransaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query(
          `SELECT setting_value FROM system_settings WHERE setting_key = 'bread_xp_state' FOR UPDATE`
        );
        const state = res.rows[0]?.setting_value || structuredClone(currentState);
        const tx = { state, client, mode: 'postgres' };
        const result = await fn(tx);
        await saveWithClient(client, tx.state);
        await client.query('COMMIT');
        currentState = tx.state;
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async withIdempotency({ key, scope, tx, run }) {
      const validKey = validateIdempotencyKey(key);
      if (!validKey) return await run();
      if (!tx) {
        return await store.runTransaction(innerTx => store.withIdempotency({ key: validKey, scope, tx: innerTx, run }));
      }
      const scopedKey = `${scope}:${validKey}`;
      const existing = await tx.client.query(
        `SELECT response_json FROM idempotency_keys WHERE key = $1 AND scope = $2`,
        [scopedKey, scope]
      );
      if (existing.rows.length > 0) {
        return existing.rows[0].response_json;
      }
      const result = await run();
      await tx.client.query(
        `INSERT INTO idempotency_keys (key, scope, response_json, created_at)
         VALUES ($1, $2, $3::jsonb, now())`,
        [scopedKey, scope, JSON.stringify(result)]
      );
      return result;
    },
    async createSession(user, ttlSeconds = 43200) {
      const sid = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
      await pool.query(
        `INSERT INTO sessions (sid, account_id, user_payload, expires_at)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [sid, user.id, JSON.stringify(user), expiresAt]
      );
      return sid;
    },
    async getSession(sid) {
      if (!sid) return null;
      const res = await pool.query(
        `SELECT user_payload FROM sessions
         WHERE sid = $1 AND revoked_at IS NULL AND expires_at > now()`,
        [sid]
      );
      return res.rows[0]?.user_payload || null;
    },
    async deleteSession(sid) {
      if (!sid) return;
      await pool.query(`UPDATE sessions SET revoked_at = now() WHERE sid = $1`, [sid]);
    },
    async close() {
      await pool.end();
    }
  };
  return store;
}

module.exports = { createStore, resolveSslConfig, validateIdempotencyKey, assertStagingDbSafe };
