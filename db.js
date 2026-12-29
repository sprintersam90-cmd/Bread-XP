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

function createStore(options = {}) {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? '';
  const pgSslMode = options.pgSslMode ?? process.env.PGSSLMODE ?? '';
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? '';
  const dataDir = options.dataDir ?? process.env.BREAD_XP_DATA_DIR ?? path.join(__dirname, 'data');
  const dbFile = path.join(dataDir, 'bread-xp.json');

  if (!databaseUrl) {
    const sessions = new Map();
    return {
      mode: 'json',
      dataDir,
      dbFile,
      async init(seedFn) {
        fs.mkdirSync(dataDir, { recursive: true });
        let state;
        try {
          state = fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : seedFn();
        } catch (err) {
          console.error('Database file invalid:', err);
          state = seedFn();
        }
        if (!fs.existsSync(dbFile)) {
          await this.saveState(state);
        }
        return state;
      },
      async saveState(state) {
        fs.mkdirSync(dataDir, { recursive: true });
        const tmp = `${dbFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
        fs.renameSync(tmp, dbFile);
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
  }

  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: resolveSslConfig({ databaseUrl, pgSslMode, nodeEnv })
  });

  async function syncAccounts(client, users = []) {
    for (const u of users) {
      await client.query(
        `INSERT INTO accounts (id, username, password_hash, role, display_name)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET
           username = EXCLUDED.username,
           password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role,
           display_name = EXCLUDED.display_name,
           updated_at = now()`,
        [u.id, u.username, u.passwordHash, u.role, u.displayName || u.username]
      );
    }
  }

  return {
    mode: 'postgres',
    pool,
    async init(seedFn) {
      const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
      await pool.query(schemaSql);
      const existing = await pool.query(
        `SELECT setting_value FROM system_settings WHERE setting_key = 'bread_xp_state'`
      );
      if (existing.rows.length > 0) {
        return existing.rows[0].setting_value;
      }
      const initialState = seedFn();
      await this.saveState(initialState);
      return initialState;
    },
    async saveState(state) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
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
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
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
}

module.exports = { createStore, resolveSslConfig };
