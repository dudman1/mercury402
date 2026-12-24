// A multi-series answer with a missing value is refused with a 404 and never
// settled, and the AI briefing serves every buyer the same shape.
//
// Boots the real server in a sandboxed child process (fixtures/server-sandbox.js)
// with on-chain state faked by fixtures/settle-ok-stub.js. Never a real RPC.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { ethers } = require('ethers');

const { getPrice } = require('../src/pricing');

const MERCHANT = '0x1111111111111111111111111111111111111111';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DOMAIN = { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC };
const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};
const FIXTURES = path.join(__dirname, 'fixtures');
const PAYER = ethers.Wallet.createRandom();

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function boot(extraEnv = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mercury402-test-'));
  const port = await freePort();
  let output = '';
  let exitCode = null;
  const child = spawn(process.execPath, [
    '--require', path.join(FIXTURES, 'server-sandbox.js'),
    '--require', path.join(FIXTURES, 'settle-ok-stub.js'),
    path.join(__dirname, '..', 'src', 'server.js'),
  ], {
    cwd: sandbox, // dotenv never loads a real .env
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      MERCHANT_WALLET: MERCHANT,
      SERVER_PRIVATE_KEY: ethers.Wallet.createRandom().privateKey, // random, never funded
      USDC_CONTRACT_BASE: USDC,
      BASE_RPC_URL: 'http://127.0.0.1:1',
      FRED_API_KEY: 'test-fred-key',
      MERCURY_TEST_SANDBOX_DIR: sandbox,
      MERCURY_TEST_STUB_OK: '1',
      MERCURY_TEST_VALID_FRED_IDS: 'UNRATE',
      MERCURY_TEST_FRED_OBSERVATIONS: '1',
      MERCURY_TEST_AI_STUB: '1',
      OPENROUTER_API_KEY: 'test-openrouter-key',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (buf) => { output += buf; });
  child.stderr.on('data', (buf) => { output += buf; });
  child.once('exit', (code) => { exitCode = code; });
  const deadline = Date.now() + 15000;
  while (!output.includes('Mercury x402 Service') && exitCode === null) {
    if (Date.now() > deadline) throw new Error(`server neither started nor exited:\n${output}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.strictEqual(exitCode, null, output);
  return {
    base: `http://127.0.0.1:${port}`,
    mark: () => output.length,
    count: (re, m = 0) => (output.slice(m).match(re) || []).length,
    stop() {
      child.kill('SIGKILL');
      fs.rmSync(sandbox, { recursive: true, force: true });
    },
  };
}

async function payment(units) {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: PAYER.address,
    to: MERCHANT,
    value: String(units),
    validAfter: String(now - 60),
    validBefore: String(now + 120),
    nonce: `0x${crypto.randomBytes(32).toString('hex')}`,
  };
  const signature = await PAYER.signTypedData(DOMAIN, TYPES, authorization);
  return Buffer.from(JSON.stringify({ x402Version: 2, accepted: { payTo: MERCHANT }, payload: { authorization, signature } })).toString('base64');
}

async function call(base, pathWithQuery, headers = {}, post) {
  const init = post ? { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(post) } : { headers };
  const res = await fetch(base + pathWithQuery, init);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { /* non-JSON */ }
  return { status: res.status, headers: res.headers, body, text };
}

const buy = async (server, route, post) => {
  const mark = server.mark();
  const res = await call(server.base, route, { 'payment-signature': await payment(Math.floor(getPrice(route) * 1000000)) }, post);
  await new Promise((r) => setTimeout(r, 150));
  return { ...res, settled: server.count(/^SETTLED /gm, mark), aiCalls: server.count(/^SANDBOX_UPSTREAM_CALL https:\/\/openrouter/gm, mark) };
};

const ROUTES = ['/v1/composite/economic-dashboard', '/v1/composite/inflation-tracker', '/v1/composite/labor-market', '/v1/macro/snapshot/all', '/v1/ai/briefing'];

test('a missing value is a free 404', async (t) => {
  // One series of each route above.
  const server = await boot({ MERCURY_TEST_BLANK_FRED_IDS: 'UNRATE,PCEPI' });
  t.after(() => server.stop());
  for (const route of ROUTES) {
    const res = await buy(server, route);
    assert.deepStrictEqual([route, res.status, res.settled], [route, 404, 0], res.text);
  }
});

test('complete data is sold, and a second buyer gets the same shape', async (t) => {
  const server = await boot();
  t.after(() => server.stop());
  for (const route of ROUTES) {
    const first = await buy(server, route);
    const second = await buy(server, route);
    assert.deepStrictEqual([route, first.status, first.settled, second.status, second.settled], [route, 200, 1, 200, 1], first.text + second.text);
    assert.deepStrictEqual(Object.keys(second.body), Object.keys(first.body), route);
    assert.deepStrictEqual(second.body.data, first.body.data, route);
  }
});

test('a cut-off AI answer is retried once, then refused, and never cached', async (t) => {
  const cut = ['length', 'Initial claims improved to 181,000 for the'];
  const server = await boot({ MERCURY_TEST_AI_REPLIES: JSON.stringify([cut, cut, cut, ['stop', 'Whole briefing']]) });
  t.after(() => server.stop());
  const refused = await buy(server, '/v1/ai/briefing');
  assert.deepStrictEqual([refused.status, refused.settled, refused.aiCalls], [502, 0, 2], refused.text);
  const sold = await buy(server, '/v1/ai/briefing');
  assert.deepStrictEqual([sold.status, sold.settled, sold.aiCalls, sold.body.data?.briefing_md], [200, 1, 2, 'Whole briefing'], sold.text);
});

test('/v1/ai/ask is only charged when it answers', async (t) => {
  const question = 'Is unemployment rising or falling?';
  const server = await boot({ MERCURY_TEST_BLANK_FRED_IDS: 'PCEPI', MERCURY_TEST_AI_REPLIES: JSON.stringify([['stop', '**INSUFFICIENT_DATA**: no housing series'], ['stop', 'Falling.']]) });
  t.after(() => server.stop());
  for (const series of [[], 'x', ['/v1/fred/nope'], ['constructor'], ['/v1/fred/cpi', '/v1/fred/nope']]) {
    const res = await buy(server, '/v1/ai/ask', { question, series });
    assert.deepStrictEqual([series, res.status, res.settled, res.aiCalls], [series, 400, 0, 0], res.text);
  }
  const blank = await buy(server, '/v1/ai/ask', { question, series: ['/v1/fred/pce-deflator'] });
  assert.deepStrictEqual([blank.status, blank.settled, blank.aiCalls], [404, 0, 0], blank.text);
  const noAnswer = await buy(server, '/v1/ai/ask', { question });
  assert.deepStrictEqual([noAnswer.status, noAnswer.settled, noAnswer.body.error?.message], [422, 0, 'no housing series'], noAnswer.text);
  const answered = await buy(server, '/v1/ai/ask', { question, series: ['/v1/fred/unemployment-rate'] });
  assert.deepStrictEqual([answered.status, answered.settled, answered.body.data?.answer_md], [200, 1, 'Falling.'], answered.text);
});
