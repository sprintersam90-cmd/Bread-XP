'use strict';

// Neon PostgreSQL connection pool.
// Set DATABASE_URL in the hosting environment; never commit credentials.
const { Pool } = require('pg');

let pool;

function getPool() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not configured.');
  }
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: true },
      max: Number(process.env.DB_POOL_MAX || 5),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      application_name: 'bread-xp'
    });
    pool.on('error', err => {
      console.error('Unexpected idle PostgreSQL client error:', err.message);
    });
  }
  return pool;
}

// Run related writes as one all-or-nothing database operation.
async function withTransaction(work) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) {
      console.error('Database rollback failed:', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function checkDatabase() {
  const result = await getPool().query(
    'SELECT current_database() AS database, current_user AS role, NOW() AS server_time'
  );
  return result.rows[0];
}

async function closeDatabase() {
  if (pool) {
    const current = pool;
    pool = undefined;
    await current.end();
  }
}

module.exports = { getPool, withTransaction, checkDatabase, closeDatabase };
