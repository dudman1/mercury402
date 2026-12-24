// Paid values must be right: no "." rows, no mislabelled windows, no reversed model.
const test = require('node:test');
const assert = require('node:assert');
const L = require('../src/fred-latest');
const M = require('../src/recession-model');
const { registerNewRoutes } = require('../src/new-routes');

const obs = (...rows) => rows.map(([date, value]) => ({ date, value }));

// Mounts the real handlers with FRED replaced by `series` (newest first), using
// the same latest-value handling as fetchFredData in src/server.js.
function mount(series) {
  const routes = {};
  registerNewRoutes({ get: (path, ...h) => { routes[path] = h[h.length - 1]; } }, {
    require402Payment: () => () => {}, getPrice: () => 0.01,
    fetchFredData: async (id, params) => {
      const limit = L.widenLatestQuery(params).limit;
      const data = { observations: (series[id] || []).slice(0, limit) };
      return L.isLatestQuery(params) ? L.keepLatestReported(data) : data;
    },
    generateProvenance: () => ({}), getCacheKey: (k) => k, getCached: () => null, setCache: () => {},
    CACHE_TTL: {}, cacheStats: { misses: 0, staleHits: 0 },
  });
  return async (path) => {
    const out = { status: 200 };
    const res = { locals: {}, setHeader() {}, status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
    await routes[path]({ query: {} }, res);
    return out;
  };
}

test('latest-value requests look past holiday rows and keep the real date', () => {
  const q = { sort_order: 'desc', limit: 1 };
  assert.strictEqual(L.widenLatestQuery(q).limit, L.LOOKBACK);
  assert.deepStrictEqual(L.keepLatestReported({ observations: obs(['2026-12-25', '.'], ['2026-12-24', '4.98']) }).observations, obs(['2026-12-24', '4.98']));
  assert.deepStrictEqual(L.keepLatestReported({ observations: obs(['2026-12-25', '.']) }).observations, []);
  for (const p of [{ sort_order: 'desc', limit: 5 }, { ...q, observation_start: '2026-12-25', observation_end: '2026-12-25' }]) {
    assert.strictEqual(L.widenLatestQuery(p), p);
  }
});

test('src/server.js fetchFredData applies the holiday handling', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function fetchFredData('), src.indexOf('function generateProvenance('));
  assert.match(fn, /\.\.\.widenLatestQuery\(params\)/);
  assert.match(fn, /isLatestQuery\(params\) \? keepLatestReported\(response\.data\)/);
});

test('a holiday never yields a paid null: series, forex, spread', async () => {
  const hol = ['2026-12-25', '.'];
  const call = mount({ DGS10: obs(hol, ['2026-12-24', '5.02']), DGS2: obs(hol, ['2026-12-24', '.'], ['2026-12-23', '4.85']), DEXUSEU: obs(hol, ['2026-12-24', '1.07']) });
  const ten = await call('/v1/fred/treasury-10y');
  assert.deepStrictEqual([ten.body.data.value, ten.body.data.date], [5.02, '2026-12-24']);
  assert.strictEqual((await call('/v1/forex/eur-usd')).body.data.rate, 1.07);
  // no date with both legs reported -> free 404, never a mixed-date spread
  assert.strictEqual((await call('/v1/yield-spread/10y-2y')).status, 404);
});

test('spread uses one shared date and returns it', async () => {
  const call = mount({ DGS10: obs(['2026-12-24', '5.10'], ['2026-12-23', '5.02']), DGS2: obs(['2026-12-24', '.'], ['2026-12-23', '4.85']) });
  const { data } = (await call('/v1/yield-spread/10y-2y')).body;
  assert.deepStrictEqual([data.spread_pct, data.date], [0.17, '2026-12-23']);
});

test('year over year compares the same month, or returns nothing', () => {
  const months = obs(['2026-11-01', '337.196'], ['2026-10-01', '337.476'], ['2025-12-01', '326.031'], ['2025-11-01', '325.063']);
  assert.deepStrictEqual(L.yearOverYear(months), { date: '2026-11-01', value: 3.73 });
  assert.strictEqual(L.yearOverYear(months.slice(0, 3)), null);
  assert.strictEqual(L.yearOverYear(obs(['2026-10-01', '337.476'], ['2025-10-01', '.'])), null);
});

test('recession model matches Estrella and Trubin (2006)', () => {
  assert.deepStrictEqual([M.ALPHA, M.BETA], [-0.6045, -0.7374]);
  for (const [spread, pct] of [[1.5, 4.4], [0, 27.3], [-0.5, 40.7], [-1.5, 69.2]]) assert.strictEqual(M.recessionProbabilityPct(spread), pct);
  assert.ok(Math.abs(M.normalCdf(1.96) - 0.9750021) < 1e-6);
  assert.strictEqual(M.bondEquivalent(4.12).toFixed(3), '4.221');
  assert.deepStrictEqual([12.4, 40.7, 69.2].map(M.riskLevel), ['low', 'moderate', 'high']);
});

test('recession endpoint: monthly inputs, stated horizon, free 404 without data', async () => {
  const { body } = await mount({ GS10: obs(['2026-11-01', '4.97']), TB3MS: obs(['2026-11-01', '4.12']), UNRATE: obs(['2026-11-01', '4.0']) })('/v1/macro/recession-probability');
  assert.strictEqual(body.data.probability_pct, 12.4);
  assert.strictEqual(body.data.risk_level, 'low');
  assert.strictEqual(body.data.horizon_months, 12);
  assert.strictEqual(body.data.data_month, '2026-11');
  const missing = await mount({ GS10: obs(['2026-11-01', '.']), TB3MS: obs(['2026-11-01', '4.12']), UNRATE: obs(['2026-11-01', '4.0']) })('/v1/macro/recession-probability');
  assert.strictEqual(missing.status, 404);
});

test('forex pairs are quoted in the direction they are named', async () => {
  const call = mount({ DEXUSEU: obs(['2026-12-18', '1.0693']), DEXUSUK: obs(['2026-12-18', '1.2787']), DEXJPUS: obs(['2026-12-18', '161.67']), DEXCHUS: obs(['2026-12-18', '6.7030']) });
  for (const [path, rate] of [['eur-usd', 1.0693], ['gbp-usd', 1.2787], ['usd-jpy', 161.67], ['usd-cny', 6.703]]) {
    assert.strictEqual((await call(`/v1/forex/${path}`)).body.data.rate, rate, path);
  }
});

const BUNDLE = {
  DGS10: obs(['2026-12-24', '5.10'], ['2026-12-23', '5.02']), DGS2: obs(['2026-12-24', '.'], ['2026-12-23', '4.85']),
  CPIAUCSL: obs(['2026-11-01', '337.196'], ['2025-11-01', '325.063']), GDP: obs(['2026-07-01', '33067.8']), UNRATE: obs(['2026-11-01', '4.0']),
  FEDFUNDS: obs(['2026-11-01', '3.88']), PAYEMS: obs(['2026-11-01', '159209']), M2SL: obs(['2026-11-01', '23623.4']), BOPGSTB: obs(['2026-10-01', '-120267']),
};

test('macro bundle spread uses one shared date, not each yield\'s own latest', async () => {
  const { body } = await mount(BUNDLE)('/v1/macro/bundle');
  const { indicators, unavailable } = body.data;
  assert.deepStrictEqual([indicators.treasury_10y.value, indicators.treasury_10y.date], [5.1, '2026-12-24']);
  assert.deepStrictEqual([indicators.yield_spread_10y_2y.value, indicators.yield_spread_10y_2y.date], [0.17, '2026-12-23']);
  assert.deepStrictEqual(unavailable, []);
});

test('macro bundle names a derived figure it cannot compute, and refuses a missing series', async () => {
  const noYear = await mount({ ...BUNDLE, CPIAUCSL: obs(['2026-10-01', '337.476'], ['2025-10-01', '.']) })('/v1/macro/bundle');
  assert.deepStrictEqual([noYear.status, noYear.body.data.unavailable, 'cpi_yoy' in noYear.body.data.indicators], [200, ['cpi_yoy'], false]);
  const hole = await mount({ ...BUNDLE, GDP: obs(['2026-07-01', '.']) })('/v1/macro/bundle');
  assert.strictEqual(hole.status, 404);
  assert.match(hole.body.error.message, /GDP/);
});

test('the AI briefing tells the model what every figure is', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'ai-routes.js'), 'utf8');
  const paths = src.slice(src.indexOf('const BRIEFING_PATHS'), src.indexOf('];', src.indexOf('const BRIEFING_PATHS'))).match(/\/v1\/fred\/[a-z-]+/g);
  const units = src.slice(src.indexOf('const UNITS = {'), src.indexOf('};', src.indexOf('const UNITS = {')));
  for (const p of paths) assert.ok(units.includes(`"${p}": "`), p);
  assert.match(units, /nominal GDP, not adjusted for inflation/);
});
