// Directories index the 402 description, so every priced route must describe
// itself in both the v2 header and the v1 body, not the generic tagline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { getCatalog } = require('../src/catalog');

const GENERIC = 'Deterministic financial data from official sources';

test('every catalog entry has a specific description under the 500-character facilitator limit', () => {
  for (const e of getCatalog().endpoints) {
    assert.ok(e.description && e.description !== GENERIC, e.path);
    assert.ok(e.description.length <= 500, e.path);
  }
});

test('both 402 builders use describeEndpoint', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const v2 = src.slice(src.indexOf('function encodePaymentRequired('), src.indexOf('function buildV1PaymentRequiredBody('));
  const v1 = src.slice(src.indexOf('function buildV1PaymentRequiredBody('), src.indexOf('const pendingRedemptions'));
  assert.match(v2, /description: describeEndpoint\(endpointPath\)/);
  assert.match(v1, /const description = describeEndpoint\(endpointPath\)/);
});
