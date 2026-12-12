// Ten named FRED routes sold series that carry a third-party copyright notice
// on FRED (CBOE, University of Michigan, ICE Data Indices, S&P, NAR, Freddie Mac,
// OECD). FRED's API Terms of Use require the owner's permission before such data
// is used for anything other than personal use, so the routes were retired and
// VIX / consumer sentiment were taken out of the macro snapshot and bundle.
//
// These tests stop the series coming back by accident: no source file may name
// them, no discovery document may list them, and the retired paths must answer
// with a free 400 instead of a payment quote.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { PRICING } = require('../src/pricing');
const { FRED_SERIES } = require('../src/new-routes');

const ROOT = path.join(__dirname, '..');
const MERCHANT = '0x1111111111111111111111111111111111111111';

const RETIRED_SERIES = [
  'VIXCLS', 'UMCSENT', 'MICH', 'CSUSHPINSA', 'EXHOSLUSM495S',
  'MORTGAGE30US', 'CSCICP03USM665S', 'BAMLC0A4CBBB', 'BAMLH0A0HYM2', 'BAMLC0A3CA',
];
const RETIRED_PATHS = [
  '/v1/fred/vix', '/v1/fred/consumer-confidence', '/v1/fred/inflation-expectations',
  '/v1/fred/case-shiller', '/v1/fred/existing-home-sales', '/v1/fred/mortgage-30y',
  '/v1/fred/conference-board-ci', '/v1/fred/bbb-corporate-yield',
  '/v1/fred/high-yield-spread', '/v1/fred/a-rated-spread',
];

let child;
let base;
let sandbox;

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

test.before(async () => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mercury402-test-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['--require', path.join(__dirname, 'fixtures', 'server-sandbox.js'), path.join(ROOT, 'src', 'server.js')], {
    // cwd = sandbox so dotenv never loads a real .env
    cwd: sandbox,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      MERCHANT_WALLET: MERCHANT,
      FRED_API_KEY: 'test-fred-key',
      BASE_RPC_URL: 'http://127.0.0.1:1',
      MERCURY_TEST_SANDBOX_DIR: sandbox,
      MERCURY_TEST_VALID_FRED_IDS: 'CPIAUCSL,GDP,UNRATE',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 15000);
    const onData = (buf) => {
      output += buf;
      if (output.includes('Mercury x402 Service')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (buf) => { output += buf; });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited (${code}):\n${output}`));
    });
  });
});

test.after(() => {
  if (child) child.kill('SIGKILL');
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

test('no source file names a retired series', () => {
  const srcDir = path.join(ROOT, 'src');
  for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(srcDir, file), 'utf8');
    for (const id of RETIRED_SERIES) {
      assert.ok(!text.includes(id), `src/${file} still references ${id}`);
    }
  }
});

test('retired paths are gone from pricing and the named-route map', () => {
  for (const p of RETIRED_PATHS) {
    assert.ok(!(p in PRICING), `${p} is still priced`);
    assert.ok(!(p in FRED_SERIES), `${p} still has a route definition`);
  }
});

test('retired paths are gone from the OpenAPI spec and the bundled MCP catalog', () => {
  const spec = fs.readFileSync(path.join(ROOT, 'docs', 'openapi.yaml'), 'utf8');
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp-server', 'src', 'catalog.json'), 'utf8'));
  const catalogPaths = new Set(catalog.endpoints.map((e) => e.path));
  for (const p of RETIRED_PATHS) {
    assert.ok(!spec.includes(`\n  ${p}:`), `${p} is still an OpenAPI path`);
    assert.ok(!catalogPaths.has(p), `${p} is still in the MCP catalog`);
  }
});

test('served discovery documents do not list a retired path', async () => {
  const manifest = await (await fetch(`${base}/`, { headers: { Accept: 'application/json' } })).json();
  const manifestPaths = new Set(manifest.endpoints.map((e) => e.path));
  const wellKnown = JSON.stringify(await (await fetch(`${base}/.well-known/x402`)).json());
  const llms = await (await fetch(`${base}/llms.txt`)).text();
  for (const p of RETIRED_PATHS) {
    assert.ok(!manifestPaths.has(p), `${p} is still in the manifest`);
    assert.ok(!wellKnown.includes(`${p}"`), `${p} is still in /.well-known/x402`);
    assert.ok(!new RegExp(`${p}(\\s|$|\\))`, 'm').test(llms), `${p} is still in /llms.txt`);
  }
});

test('a retired path answers with a free 400, not a payment quote', async () => {
  for (const p of RETIRED_PATHS) {
    const res = await fetch(base + p);
    const body = await res.json();
    assert.strictEqual(res.status, 400, `${p} returned ${res.status}`);
    assert.strictEqual(res.headers.get('payment-required'), null, `${p} sent a payment quote`);
    assert.strictEqual(body.error.charged, false);
  }
});

test('macro snapshot and bundle descriptions no longer advertise VIX or sentiment', async () => {
  const manifest = await (await fetch(`${base}/`, { headers: { Accept: 'application/json' } })).json();
  for (const p of ['/v1/macro/snapshot/all', '/v1/macro/bundle']) {
    const entry = manifest.endpoints.find((e) => e.path === p);
    assert.ok(entry, `${p} missing from manifest`);
    assert.ok(!/vix|sentiment/i.test(entry.description), `${p} description: ${entry.description}`);
  }
});
