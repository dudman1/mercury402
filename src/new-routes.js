// Mercury402 New Routes — FRED Expansion Sprint (2026-03-31)
// 40+ named FRED series + forex + spreads + breakeven + macro bundle + recession index
// Mounts into Express app via registerNewRoutes()

// ============================================================
// FRED SERIES DEFINITIONS (40+ endpoints)
// ============================================================

const { LOOKBACK, isReported, latestCommon, yearOverYear } = require('./fred-latest');
const { CITATION, bondEquivalent, recessionProbabilityPct, riskLevel } = require('./recession-model');

const FRED_SERIES = {
  // ── Prices ──
  '/v1/fred/cpi':                       { code: 'CPIAUCSL', name: 'Consumer Price Index (CPI)', desc: 'Consumer Price Index for All Urban Consumers (CPIAUCSL)' },
  '/v1/fred/cpi-core':                  { code: 'CPILFESL', name: 'Core CPI', desc: 'Core CPI (excl. food & energy, CPILFESL)' },
  '/v1/fred/ppi':                       { code: 'PPIACO', name: 'Producer Price Index (PPI)', desc: 'Producer Price Index for All Commodities' },
  '/v1/fred/pce':                       { code: 'PCE', name: 'Personal Consumption Expenditures', desc: 'Personal Consumption Expenditures (PCE)' },
  '/v1/fred/pce-core':                  { code: 'PCEPILFE', name: 'Core PCE Price Index', desc: 'Core PCE Price Index (excl. food & energy)' },
  '/v1/fred/pce-deflator':              { code: 'PCEPI', name: 'PCE Deflator', desc: 'PCE price index (the PCE deflator), index 2017 = 100' },

  // ── Employment ──
  '/v1/fred/unemployment-rate':         { code: 'UNRATE', name: 'Unemployment Rate', desc: 'Civilian unemployment rate' },
  '/v1/fred/nonfarm-payrolls':          { code: 'PAYEMS', name: 'Nonfarm Payrolls', desc: 'Total nonfarm payrolls (thousands)' },
  '/v1/fred/initial-claims':            { code: 'ICSA', name: 'Initial Jobless Claims', desc: 'Initial jobless claims, weekly' },
  '/v1/fred/continuing-claims':         { code: 'CCSA', name: 'Continuing Jobless Claims', desc: 'Continued claims, weekly' },
  '/v1/fred/labor-force-participation': { code: 'CIVPART', name: 'Labor Force Participation Rate', desc: 'Labor force participation rate' },
  '/v1/fred/average-hourly-earnings':   { code: 'CES0500000003', name: 'Average Hourly Earnings', desc: 'Average hourly earnings of all employees, total private' },
  '/v1/fred/jolts-openings':            { code: 'JTSJOL', name: 'JOLTS Job Openings', desc: 'Job Openings and Labor Turnover Survey' },
  '/v1/fred/quits-rate':                { code: 'JTSQUR', name: 'Quits Rate', desc: 'Quits rate (JOLTS)' },
  '/v1/fred/u6-unemployment':           { code: 'U6RATE', name: 'U-6 Unemployment', desc: 'Total unemployed + marginally attached + part-time for economic reasons' },

  // ── Growth ──
  '/v1/fred/gdp':                       { code: 'GDP', name: 'Gross Domestic Product', desc: 'Nominal GDP, billions of dollars, seasonally adjusted annual rate (not adjusted for inflation)' },
  '/v1/fred/gdp-growth':                { code: 'A191RL1Q225SBEA', name: 'Real GDP Growth', desc: 'Real GDP percent change, annualized' },
  '/v1/fred/gdi':                       { code: 'A261RX1Q020SBEA', name: 'Gross Domestic Income', desc: 'Real gross domestic income, billions of chained 2017 dollars' },
  '/v1/fred/gdp-deflator':              { code: 'GDPDEF', name: 'GDP Deflator', desc: 'Gross domestic product: implicit price deflator' },
  '/v1/fred/corporate-profits':         { code: 'CP', name: 'Corporate Profits', desc: 'Corporate profits after tax' },

  // ── Money Supply & Rates ──
  '/v1/fred/m1-money-stock':            { code: 'M1SL', name: 'M1 Money Stock', desc: 'M1 money stock, seasonally adjusted' },
  '/v1/fred/m2-money-stock':            { code: 'M2SL', name: 'M2 Money Stock', desc: 'M2 money stock, seasonally adjusted' },
  '/v1/fred/fed-funds-rate':            { code: 'FEDFUNDS', name: 'Federal Funds Effective Rate', desc: 'Effective federal funds rate' },
  '/v1/fred/fed-funds-target-upper':    { code: 'DFEDTARU', name: 'Fed Funds Target Upper', desc: 'Federal funds target rate, upper bound' },
  '/v1/fred/treasury-3m':               { code: 'DGS3MO', name: '3-Month Treasury', desc: '3-month Treasury constant maturity rate' },
  '/v1/fred/treasury-2y':               { code: 'DGS2', name: '2-Year Treasury', desc: '2-year Treasury constant maturity rate' },
  '/v1/fred/treasury-5y':               { code: 'DGS5', name: '5-Year Treasury', desc: '5-year Treasury constant maturity rate' },
  '/v1/fred/treasury-10y':              { code: 'DGS10', name: '10-Year Treasury', desc: '10-year Treasury constant maturity rate' },
  '/v1/fred/treasury-30y':              { code: 'DGS30', name: '30-Year Treasury', desc: '30-year Treasury constant maturity rate' },

  // ── Sentiment ──
  '/v1/fred/leading-indicators':        { code: 'USSLIND', name: 'Leading Index for the United States', desc: 'Philadelphia Fed leading index for the US (the FRED series ends Feb 2020)' },

  // ── Trade ──
  '/v1/fred/trade-balance':             { code: 'BOPGSTB', name: 'Trade Balance', desc: 'Trade balance: goods and services, millions of USD' },
  '/v1/fred/current-account':           { code: 'IEABC', name: 'Current Account Balance', desc: 'US current account balance, quarterly, millions of USD' },

  // ── Housing ──
  '/v1/fred/housing-starts':            { code: 'HOUST', name: 'Housing Starts', desc: 'New privately-owned housing units started (thousands)' },
  '/v1/fred/building-permits':          { code: 'PERMIT', name: 'Building Permits', desc: 'New privately-owned housing units authorized (thousands)' },
  '/v1/fred/homeownership-rate':        { code: 'RHORUSQ156N', name: 'Homeownership Rate', desc: 'Homeownership rate for the US' },

  // ── Other ──
  '/v1/fred/industrial-production':     { code: 'INDPRO', name: 'Industrial Production Index', desc: 'Industrial production: total index' },
  '/v1/fred/retail-sales':              { code: 'RSAFS', name: 'Retail Sales', desc: 'Advance retail sales: retail and food services (millions)' },
  '/v1/fred/personal-income':           { code: 'PI', name: 'Personal Income', desc: 'Personal income, billions of USD' },
  '/v1/fred/personal-saving-rate':      { code: 'PSAVERT', name: 'Personal Saving Rate', desc: 'Personal saving rate (percent)' },
  '/v1/fred/total-vehicle-sales':       { code: 'TOTALSA', name: 'Total Vehicle Sales', desc: 'Total vehicle sales, millions (SAAR)' },
  '/v1/fred/federal-debt':              { code: 'GFDEGDQ188S', name: 'Federal Debt-to-GDP', desc: 'Federal debt as percent of GDP' },
  '/v1/fred/federal-deficit':           { code: 'MTSDS133FMS', name: 'Federal Surplus/Deficit', desc: 'Monthly federal surplus or deficit, millions of USD' },
};

// ============================================================
// FOREX CROSS-RATE DEFINITIONS (FRED DEX series)
// ============================================================

const FOREX_SERIES = {
  '/v1/forex/eur-usd':  { code: 'DEXUSEU', name: 'EUR/USD', desc: 'EUR/USD exchange rate, US dollars per euro (DEXUSEU)' },
  '/v1/forex/gbp-usd':  { code: 'DEXUSUK', name: 'GBP/USD', desc: 'GBP/USD exchange rate, US dollars per British pound (DEXUSUK)' },
  '/v1/forex/usd-jpy':  { code: 'DEXJPUS', name: 'USD/JPY', desc: 'USD/JPY exchange rate, Japanese yen per US dollar (DEXJPUS)' },
  '/v1/forex/usd-cny':  { code: 'DEXCHUS', name: 'USD/CNY', desc: 'USD/CNY exchange rate, Chinese yuan per US dollar (DEXCHUS)' },
};

// ============================================================
// YIELD CURVE SPREAD DEFINITIONS (computed from FRED)
// ============================================================

const SPREAD_ENDPOINTS = {
  '/v1/yield-spread/10y-2y':    { a: 'DGS10', b: 'DGS2',  name: '10Y-2Y Spread', desc: '10-year minus 2-year Treasury yield spread' },
  '/v1/yield-spread/10y-3m':    { a: 'DGS10', b: 'DGS3MO', name: '10Y-3M Spread', desc: '10-year minus 3-month Treasury yield spread' },
  '/v1/yield-spread/5y-2y':     { a: 'DGS5',  b: 'DGS2',  name: '5Y-2Y Spread', desc: '5-year minus 2-year Treasury yield spread' },
  '/v1/yield-spread/30y-5y':    { a: 'DGS30', b: 'DGS5',  name: '30Y-5Y Spread', desc: '30-year minus 5-year Treasury yield spread' },
  '/v1/yield-spread/10y-5y':    { a: 'DGS10', b: 'DGS5',  name: '10Y-5Y Spread', desc: '10-year minus 5-year Treasury yield spread' },
};

// ============================================================
// BREAKEVEN INFLATION DEFINITIONS (FRED TIPS series)
// ============================================================

const BREAKEVEN_ENDPOINTS = {
  '/v1/breakeven/5y':   { code: 'T5YIE', name: '5Y Breakeven Inflation', desc: '5-year breakeven inflation rate (TIPS)' },
  '/v1/breakeven/10y':  { code: 'T10YIE', name: '10Y Breakeven Inflation', desc: '10-year breakeven inflation rate (TIPS)' },
  '/v1/breakeven/2y':   { code: 'T2YIE', name: '2Y Breakeven Inflation', desc: '2-year breakeven inflation rate (TIPS)' },
  '/v1/breakeven/5y5y': { code: 'T5YIFR', name: '5Y5Y Forward Inflation', desc: '5-year, 5-year forward inflation expectation rate' },
};

// ============================================================
// MACRO BUNDLE & COMPOSITE ENDPOINTS
// ============================================================

const BUNDLE_SERIES = {
  treasury_10y:   { code: 'DGS10',  name: '10Y Treasury Yield' },
  treasury_2y:    { code: 'DGS2',   name: '2Y Treasury Yield' },
  cpi_yoy:        { code: 'CPIAUCSL', name: 'CPI, year over year', transform: 'yoy_change' },
  gdp:            { code: 'GDP',    name: 'Gross Domestic Product' },
  unemployment:   { code: 'UNRATE', name: 'Unemployment Rate' },
  fed_funds:      { code: 'FEDFUNDS', name: 'Fed Funds Rate' },
  payrolls:       { code: 'PAYEMS', name: 'Nonfarm Payrolls' },
  m2:             { code: 'M2SL',   name: 'M2 Money Stock' },
  trade_balance:  { code: 'BOPGSTB', name: 'Trade Balance' },
};

// ============================================================
// ENDPOINT METADATA MAP (pricing + description + method)
// ============================================================

function buildEndpointMeta() {
  const meta = {};

  // Individual FRED series
  for (const [path, def] of Object.entries(FRED_SERIES)) {
    meta[path] = { price: 0.01, desc: def.desc, method: 'GET', type: 'fred-series', seriesId: def.code };
  }

  // Forex cross-rates
  for (const [path, def] of Object.entries(FOREX_SERIES)) {
    meta[path] = { price: 0.01, desc: def.desc, method: 'GET', type: 'forex', seriesId: def.code };
  }

  // Yield curve spreads
  for (const [path, def] of Object.entries(SPREAD_ENDPOINTS)) {
    meta[path] = { price: 0.01, desc: def.desc, method: 'GET', type: 'spread', seriesA: def.a, seriesB: def.b };
  }

  // Breakeven inflation
  for (const [path, def] of Object.entries(BREAKEVEN_ENDPOINTS)) {
    meta[path] = { price: 0.01, desc: def.desc, method: 'GET', type: 'breakeven', seriesId: def.code };
  }

  // Premium endpoints
  meta['/v1/macro/bundle'] = {
    price: 0.10, desc: 'Macro Bundle: US economic data in one call. Treasury yields, CPI inflation, GDP, unemployment, payrolls, Fed funds rate, M2 money supply and trade balance',
    method: 'GET', type: 'bundle'
  };
  meta['/v1/macro/recession-probability'] = {
    price: 0.10, desc: 'US recession probability 12 months ahead, from the 10-year minus 3-month Treasury yield curve spread (published New York Fed probit model, Estrella and Trubin 2006)',
    method: 'GET', type: 'recession'
  };

  return meta;
}

// ============================================================
// REGISTER FUNCTION — mounts all routes on Express app
// ============================================================

function registerNewRoutes(app, deps) {
  const {
    require402Payment,
    getPrice: getPricingFn,
    fetchFredData,
    generateProvenance,
    getCacheKey,
    getCached,
    setCache,
    CACHE_TTL,
    cacheStats
  } = deps;

  const ENDPOINT_META = buildEndpointMeta();

  // ── Helper: fetch latest value for a FRED series ──
  async function fetchLatestFred(seriesId) {
    const result = await fetchFredData(seriesId, { sort_order: 'desc', limit: 1 });
    const obs = (result.observations || []).find(isReported);
    if (!obs) return null;
    return { date: obs.date, value: parseFloat(obs.value), seriesId };
  }

  // ── Helper: latest date reported by both series ──
  async function fetchLatestCommon(seriesA, seriesB) {
    const [a, b] = await Promise.all([seriesA, seriesB].map((id) => fetchFredData(id, { sort_order: 'desc', limit: LOOKBACK })));
    return latestCommon(a.observations, b.observations);
  }

  // ── Helper: standard error handler ──
  function handleError(res, error, endpointName) {
    console.error(`${endpointName} error:`, error.message);
    if (error.message.includes('No data') || error.message.includes('NOT_FOUND')) {
      return res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: `No data for ${endpointName}` } });
    }
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: `Failed to fetch ${endpointName}` } });
  }

  // ── Helper: set price header ──
  function setPriceHeader(res, endpoint) {
    const price = getPricingFn(endpoint);
    res.setHeader('X-Mercury-Price', `$${price.toFixed(2)}`);
  }

  // ── Helper: check cache and return if hit ──
  function tryCache(res, cacheKey) {
    const cached = getCached(cacheKey);
    if (cached && !cached.stale) {
      res.setHeader('X-Data-Age', cached.age.toString());
      res.locals.cacheHit = true;
      res.json(cached.data);
      return true;
    }
    if (cached && cached.stale) {
      cacheStats.staleHits++;
    }
    cacheStats.misses++;
    return false;
  }

  // ── Simple FRED series routes ──
  for (const [endpoint, meta] of Object.entries(FRED_SERIES)) {
    app.get(endpoint, require402Payment(endpoint, getPricingFn(endpoint)), async (req, res) => {
      try {
        const cacheKey = getCacheKey(`fred:${meta.code}`, {});
        if (tryCache(res, cacheKey)) return;

        const data = await fetchLatestFred(meta.code);
        if (!data) return res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: `No data for ${meta.name}` } });

        const responseData = {
          series_id: meta.code,
          name: meta.name,
          date: data.date,
          value: data.value,
          source: 'FRED'
        };
        const provenance = generateProvenance(responseData, meta.code, {});
        const response = { data: responseData, provenance };

        setCache(cacheKey, response, CACHE_TTL.FRED);
        setPriceHeader(res, endpoint);
        res.json(response);
      } catch (error) {
        handleError(res, error, meta.name);
      }
    });
  }

  // ── Forex cross-rate routes ──
  for (const [endpoint, meta] of Object.entries(FOREX_SERIES)) {
    app.get(endpoint, require402Payment(endpoint, getPricingFn(endpoint)), async (req, res) => {
      try {
        const cacheKey = getCacheKey(`forex:${meta.code}`, {});
        if (tryCache(res, cacheKey)) return;

        const data = await fetchLatestFred(meta.code);
        if (!data) return res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: `No data for ${meta.name}` } });

        // FRED already quotes each series in the named pair's direction
        const responseData = {
          pair: meta.name,
          date: data.date,
          rate: data.value,
          source_fred_series: meta.code,
          source: 'FRED'
        };
        const provenance = generateProvenance(responseData, meta.code, {});
        const response = { data: responseData, provenance };

        setCache(cacheKey, response, CACHE_TTL.FRED);
        setPriceHeader(res, endpoint);
        res.json(response);
      } catch (error) {
        handleError(res, error, meta.name);
      }
    });
  }

  // ── Yield curve spread routes ──
  for (const [endpoint, meta] of Object.entries(SPREAD_ENDPOINTS)) {
    app.get(endpoint, require402Payment(endpoint, getPricingFn(endpoint)), async (req, res) => {
      try {
        const cacheKey = getCacheKey(`spread:${meta.a}-${meta.b}`, {});
        if (tryCache(res, cacheKey)) return;

        const pair = await fetchLatestCommon(meta.a, meta.b);
        if (!pair) {
          return res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: `Insufficient data for ${meta.name}` } });
        }

        const responseData = {
          name: meta.name,
          date: pair.date,
          spread_pct: parseFloat((pair.a - pair.b).toFixed(3)),
          components: {
            series_a: { series_id: meta.a, name: `${meta.a} yield`, value: pair.a, date: pair.date },
            series_b: { series_id: meta.b, name: `${meta.b} yield`, value: pair.b, date: pair.date },
          },
          source: 'FRED'
        };
        const provenance = generateProvenance(responseData, `${meta.a}-${meta.b}`, {});
        const response = { data: responseData, provenance };

        setCache(cacheKey, response, CACHE_TTL.FRED);
        setPriceHeader(res, endpoint);
        res.json(response);
      } catch (error) {
        handleError(res, error, meta.name);
      }
    });
  }

  // ── Breakeven inflation routes ──
  for (const [endpoint, meta] of Object.entries(BREAKEVEN_ENDPOINTS)) {
    app.get(endpoint, require402Payment(endpoint, getPricingFn(endpoint)), async (req, res) => {
      try {
        const cacheKey = getCacheKey(`breakeven:${meta.code}`, {});
        if (tryCache(res, cacheKey)) return;

        const data = await fetchLatestFred(meta.code);
        if (!data) return res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: `No data for ${meta.name}` } });

        const responseData = {
          series_id: meta.code,
          name: meta.name,
          date: data.date,
          value_pct: data.value,
          source: 'FRED'
        };
        const provenance = generateProvenance(responseData, meta.code, {});
        const response = { data: responseData, provenance };

        setCache(cacheKey, response, CACHE_TTL.FRED);
        setPriceHeader(res, endpoint);
        res.json(response);
      } catch (error) {
        handleError(res, error, meta.name);
      }
    });
  }

  // ── Macro Bundle (premium, $0.10) ──
  app.get('/v1/macro/bundle', require402Payment('/v1/macro/bundle', getPricingFn('/v1/macro/bundle')), async (req, res) => {
    try {
      const cacheKey = getCacheKey('macro:bundle', {});
      if (tryCache(res, cacheKey)) return;

      const seriesIds = Object.values(BUNDLE_SERIES).map(s => s.code);
      const uniqueSeries = [...new Set(seriesIds)];

      const results = await Promise.all(
        uniqueSeries.map(id => fetchLatestFred(id).catch(err => {
          console.error(`Bundle fetch ${id}:`, err.message);
          return null;
        }))
      );

      const dataBySeries = {};
      uniqueSeries.forEach((id, i) => { dataBySeries[id] = results[i]; });

      // Never sell (or cache) a bundle with a hole in it; a 404 is not charged
      const missing = uniqueSeries.filter((id) => !dataBySeries[id]);
      if (missing.length > 0) {
        return res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: `No current data for ${missing.join(', ')}` } });
      }

      const indicators = {};
      const unavailable = []; // derived figures the source months or days cannot support
      for (const [key, series] of Object.entries(BUNDLE_SERIES)) {
        const d = dataBySeries[series.code];
        if (d) {
          if (series.transform === 'yoy_change') {
            // Same month a year earlier; 14 rows covers it
            const history = await fetchFredData(series.code, { sort_order: 'desc', limit: 14 }).catch(() => ({}));
            const yoy = yearOverYear(history.observations);
            if (yoy) indicators[key] = { name: series.name, value: yoy.value, unit: 'percent_yoy', date: yoy.date };
            else unavailable.push(key);
          } else {
            indicators[key] = {
              name: series.name,
              value: d.value,
              date: d.date
            };
          }
        }
      }

      // Spread on the latest date both yields were reported, like /v1/yield-spread/10y-2y
      const pair = await fetchLatestCommon('DGS10', 'DGS2').catch(() => null);
      if (pair) {
        indicators.yield_spread_10y_2y = {
          name: '10Y-2Y Yield Spread',
          value: parseFloat((pair.a - pair.b).toFixed(3)),
          unit: 'percent',
          date: pair.date
        };
      } else {
        unavailable.push('yield_spread_10y_2y');
      }

      const responseData = {
        bundle: 'macro',
        snapshot_date: new Date().toISOString().split('T')[0],
        source: 'FRED',
        indicators,
        unavailable,
        deterministic: true
      };
      const provenance = generateProvenance(responseData, 'macro-bundle', {});
      const response = { data: responseData, provenance };

      setCache(cacheKey, response, CACHE_TTL.FRED);
      setPriceHeader(res, '/v1/macro/bundle');
      res.json(response);
    } catch (error) {
      handleError(res, error, 'Macro Bundle');
    }
  });

  // ── Recession Probability Index ($0.10) ──
  app.get('/v1/macro/recession-probability', require402Payment('/v1/macro/recession-probability', getPricingFn('/v1/macro/recession-probability')), async (req, res) => {
    try {
      const cacheKey = getCacheKey('macro:recession', {});
      if (tryCache(res, cacheKey)) return;

      // Model inputs are monthly averages; unemployment is context only
      const [rates, unemployment] = await Promise.all([
        fetchLatestCommon('GS10', 'TB3MS'),
        fetchLatestFred('UNRATE')
      ]);

      if (!rates || !unemployment) {
        return res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: 'Insufficient data for recession probability' } });
      }

      const treasury3m = bondEquivalent(rates.b);
      const spread10y3m = rates.a - treasury3m;
      const probabilityPct = recessionProbabilityPct(spread10y3m);

      const responseData = {
        probability_pct: probabilityPct,
        risk_level: riskLevel(probabilityPct),
        horizon_months: 12,
        data_month: rates.date.slice(0, 7),
        components: {
          spread_10y_3m_pct: parseFloat(spread10y3m.toFixed(3)),
          treasury_10y_pct: rates.a,
          treasury_3m_pct: parseFloat(treasury3m.toFixed(3)),
          unemployment_pct: unemployment.value
        },
        model: 'estrella_trubin_2006_probit',
        model_source: CITATION,
        source: 'FRED',
        note: 'Probability of a US recession 12 months after data_month. Uses only the 10Y-3M spread; unemployment is context, not an input. risk_level cut-offs (30, 60) are set by Mercury402. Not affiliated with or endorsed by the New York Fed. Not investment advice.'
      };
      const provenance = generateProvenance(responseData, 'recession-probability', {});
      const response = { data: responseData, provenance };

      setCache(cacheKey, response, CACHE_TTL.FRED);
      setPriceHeader(res, '/v1/macro/recession-probability');
      res.json(response);
    } catch (error) {
      handleError(res, error, 'Recession Probability');
    }
  });

  // Return endpoint metadata for manifest builder
  return ENDPOINT_META;
}

module.exports = { registerNewRoutes, FRED_SERIES, FOREX_SERIES, SPREAD_ENDPOINTS, BREAKEVEN_ENDPOINTS, BUNDLE_SERIES, buildEndpointMeta };
