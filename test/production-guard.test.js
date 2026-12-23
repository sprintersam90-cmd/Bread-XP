'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('production startup fails closed while the JSON prototype server is present', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, NODE_ENV: 'production', BREAD_XP_STORAGE: 'postgres', BREAD_XP_ENCRYPTION_KEY: 'placeholder' },
    encoding: 'utf8',
    timeout: 5000
  });
  assert.notEqual(result.status, 0, 'production startup must not succeed before the full PostgreSQL route migration');
  assert.match(result.stderr, /Unsafe deployment blocked/);
});
