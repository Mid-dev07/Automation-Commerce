const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf8'));
assert.deepEqual(config, {
  name: 'seiton-order-staging',
  main: 'staging/connection-check.mjs',
  compatibility_date: '2026-11-03',
  workers_dev: false,
  preview_urls: false,
  observability: { enabled: false }
}, 'Only the unrouted staging marker may be published by this build.');
console.log('STAGING_CONFIG_PASS: no routes, production bindings, or triggers.');
