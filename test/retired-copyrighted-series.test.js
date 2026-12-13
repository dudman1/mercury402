// Ten named FRED routes sold series that carry a third-party copyright notice
// on FRED (CBOE, University of Michigan, ICE Data Indices, S&P, NAR, Freddie Mac,
// OECD). FRED's API Terms of Use require the owner's permission before such data
// is used for anything other than personal use, so the routes were retired and
// VIX / consumer sentiment were taken out of the macro snapshot and bundle.
//
// These tests stop the series coming back by accident: only the deny-list
// module may name them, no discovery document or page may list them, and both
// the retired paths and the raw series IDs must answer with a free 400 instead
// of a payment quote.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { PRICING } = require('../src/pricing');
const { FRED_SERIES } = require('../src/new-routes');
const { isRestrictedSeries } = require('../src/restricted-series');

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
      // The retired IDs are marked valid on purpose: without the deny-list the
      // generic /v1/fred/{series_id} route would quote a price for them.
      MERCURY_TEST_VALID_FRED_IDS: ['CPIAUCSL', 'GDP', 'UNRATE', 'BAMLC0A0CM', ...RETIRED_SERIES].join(','),
      MERCURY_TEST_COPYRIGHT_FRED_IDS: 'SP500',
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

test('only the deny-list module names a retired series', () => {
  const srcDir = path.join(ROOT, 'src');
  for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith('.js'))) {
    if (file === 'restricted-series.js') continue;
    const text = fs.readFileSync(path.join(srcDir, file), 'utf8');
    for (const id of RETIRED_SERIES) {
      assert.ok(!new RegExp(`\\b${id}\\b`).test(text), `src/${file} still references ${id}`);
    }
  }
  for (const id of RETIRED_SERIES) assert.ok(isRestrictedSeries(id), `${id} is not on the deny-list`);
  assert.ok(!isRestrictedSeries('UNRATE'));
  assert.ok(!isRestrictedSeries('CPIAUCSL'));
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
    assert.strictEqual(body.error.code, 'ROUTE_RETIRED');
    assert.strictEqual(body.error.charged, false);
  }
});

test('a retired series cannot be bought by raw FRED ID through the generic route', async () => {
  // Control: the sandbox does quote a price for a valid, unrestricted series.
  const control = await fetch(`${base}/v1/fred/UNRATE`);
  assert.strictEqual(control.status, 402);
  assert.ok(control.headers.get('payment-required'));

  const ids = [...RETIRED_SERIES, ...RETIRED_SERIES.map((id) => id.toLowerCase()), 'BAMLC0A0CM'];
  for (const id of ids) {
    const res = await fetch(`${base}/v1/fred/${id}`);
    const body = await res.json();
    assert.strictEqual(res.status, 400, `${id} returned ${res.status}`);
    assert.strictEqual(res.headers.get('payment-required'), null, `${id} sent a payment quote`);
    assert.strictEqual(body.error.code, 'SERIES_NOT_LICENSED');
    assert.strictEqual(body.error.charged, false);
  }
});

test('any series whose FRED notes carry a copyright notice is refused before the quote', async () => {
  const res = await fetch(`${base}/v1/fred/SP500`);
  const body = await res.json();
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.headers.get('payment-required'), null);
  assert.strictEqual(body.error.code, 'SERIES_NOT_LICENSED');
  assert.strictEqual(body.error.charged, false);
});

test('the landing page does not list a retired route or the old endpoint count', () => {
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const p of RETIRED_PATHS) assert.ok(!page.includes(`${p}<`), `${p} is still on the landing page`);
  assert.ok(!/\b78\b/.test(page), 'landing page still says 78');
  assert.ok(!/\bvix\b/i.test(page), 'landing page still mentions VIX');
});

test('macro snapshot and bundle descriptions no longer advertise VIX or sentiment', async () => {
  const manifest = await (await fetch(`${base}/`, { headers: { Accept: 'application/json' } })).json();
  for (const p of ['/v1/macro/snapshot/all', '/v1/macro/bundle']) {
    const entry = manifest.endpoints.find((e) => e.path === p);
    assert.ok(entry, `${p} missing from manifest`);
    assert.ok(!/vix|sentiment/i.test(entry.description), `${p} description: ${entry.description}`);
  }
});
