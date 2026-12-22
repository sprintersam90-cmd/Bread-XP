'use strict';

// Applies ordered SQL migrations exactly once. Use a direct DATABASE_URL for schema work.
const fs = require('node:fs');
const path = require('node:path');
const { getPool, closeDatabase } = require('../db');

async function main() {
  const pool = getPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const directory = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(directory).filter(name => /^\d+_.+\.sql$/.test(name)).sort();
  for (const filename of files) {
    const version = filename.split('_', 1)[0];
    const sql = fs.readFileSync(path.join(directory, filename), 'utf8');
    const checksum = require('node:crypto').createHash('sha256').update(sql).digest('hex');
    const prior = await pool.query('SELECT checksum FROM schema_migrations WHERE version = $1', [version]);
    if (prior.rowCount) {
      if (prior.rows[0].checksum !== checksum) throw new Error(`Migration ${version} was changed after application. Create a new migration instead.`);
      console.log(`Already applied: ${filename}`);
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version, filename, checksum) VALUES ($1,$2,$3)',
        [version, filename, checksum]
      );
      await client.query('COMMIT');
      console.log(`Applied: ${filename}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

main().catch(error => {
  console.error('Migration failed:', error.message);
  process.exitCode = 1;
}).finally(closeDatabase);
