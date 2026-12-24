const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { ethers } = require('ethers');
const fs = require('fs');
const dns = require('dns');
const path = require('path');
require('dotenv').config();

const { getPrice } = require('./pricing');
const { isRestrictedSeries, isRetiredFredSlug } = require('./restricted-series');
const { getCatalog } = require('./catalog');
const { loadOpenApi, buildBazaarIndex } = require('./bazaar-discovery');
const { isReported, isLatestQuery, widenLatestQuery, keepLatestReported } = require('./fred-latest');
const { preValidateTreasuryHistorical } = require('./treasury-historical-validate');
const { paymentHeaderOf, bearerTokenOf } = require('./x402-headers');
const { errorHandler, installProcessGuards } = require('./error-guards');

installProcessGuards();

const app = express();
const PORT = process.env.PORT || 4020;

// Simple concurrency limiter for FRED API (max 10 concurrent requests)
class ConcurrencyLimiter {
  constructor(limit) {
    this.limit = limit;
    this.running = 0;
    this.queue = [];
  }

  async run(fn) {
    while (this.running >= this.limit) {
      await new Promise(resolve => this.queue.push(resolve));
    }
    
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const fredLimit = new ConcurrencyLimiter(10);

// TTL Cache
const cache = new Map();
const cacheStats = {
  hits: 0,
  misses: 0,
  staleHits: 0
};

const CACHE_TTL = {
  FRED: 6 * 60 * 60 * 1000,      // 6 hours
  TREASURY: 6 * 60 * 60 * 1000,  // 6 hours
  COMPOSITE: 6 * 60 * 60 * 1000  // 6 hours — paid composite dashboards
};

function getCacheKey(endpoint, params = {}) {
  return `${endpoint}:${JSON.stringify(params)}`;
}

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  
  const now = Date.now();
  if (now < entry.expiresAt) {
    // Fresh cache hit
    cacheStats.hits++;
    return { data: entry.data, age: Math.floor((now - entry.cachedAt) / 1000), stale: false };
  }
  
  // Expired but keep for fallback
  return { data: entry.data, age: Math.floor((now - entry.cachedAt) / 1000), stale: true };
}

function setCache(key, data, ttl) {
  const now = Date.now();
  cache.set(key, {
    data: data,
    cachedAt: now,
    expiresAt: now + ttl
  });
}

function getCacheMetrics() {
  const total = cacheStats.hits + cacheStats.misses;
  const hitRate = total > 0 ? ((cacheStats.hits / total) * 100).toFixed(1) : 0;
  
  // Find oldest entry
  let oldestAge = 0;
  const now = Date.now();
  for (const entry of cache.values()) {
    const age = Math.floor((now - entry.cachedAt) / 1000);
    if (age > oldestAge) oldestAge = age;
  }
  
  return {
    cache_size: cache.size,
    cache_hit_rate_pct: parseFloat(hitRate),
    oldest_entry_age_seconds: oldestAge
  };
}

// Browsers only let x402 clients read these response headers if CORS exposes them.
app.use(cors({ exposedHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-SIGNATURE', 'PAYMENT-RESPONSE', 'X-PAYMENT-RESPONSE'] }));
app.use(express.json());

// GET / content negotiation. Must run before express.static, which would
// otherwise answer every GET / with public/index.html. Agents (Accept without
// text/html, or preferring application/json) get the JSON manifest; browsers
// fall through to static and keep getting public/index.html.
// JSON_MANIFEST is defined further down; it is only read at request time.
app.get('/', (req, res, next) => {
  res.vary('Accept');
  const accept = req.headers.accept || '';
  const wantsJson = !accept.includes('text/html') ||
    req.accepts(['text/html', 'application/json']) === 'application/json';
  if (wantsJson) return res.json(JSON_MANIFEST);
  next();
});

// Serve static files from public directory
app.use(express.static(path.join(__dirname, '../public')));

// Configuration
const FRED_API_KEY = process.env.FRED_API_KEY;
const SERVER_PRIVATE_KEY = process.env.SERVER_PRIVATE_KEY;
const MERCHANT_WALLET = process.env.MERCHANT_WALLET;

if (!MERCHANT_WALLET) {
  console.error('❌ MERCHANT_WALLET not set in environment — refusing to start (no valid payTo)');
  process.exit(1);
}

// The dev-only `Bearer x402_test` token serves paid data without any payment.
// Refuse to start rather than run production with it switched on.
if (process.env.NODE_ENV === 'production' && process.env.ALLOW_TEST_TOKEN === 'true') {
  console.error('❌ ALLOW_TEST_TOKEN=true with NODE_ENV=production — refusing to start (test tokens would serve paid data for free)');
  process.exit(1);
}

// Bazaar discovery extension (extensions.bazaar) for priced routes.
// Shape per the x402 v2 bazaar spec (coinbase/x402 specs/extensions/bazaar.md):
// - info.input: { type: 'http', method, queryParams?, headers? } for GET, or
//   { type: 'http', method, bodyType, body, queryParams?, headers? } for POST.
//   queryParams / body hold EXAMPLE VALUES (scalars), not JSON-schema fragments.
// - info.output: { type: 'json', example }.
// - schema: JSON Schema (draft 2020-12) that `info` must validate against;
//   facilitators (CDP, x402scan) reject the extension if it does not.
// Path params are not declared: resource.url already carries the concrete path.

const BAZAAR_SCHEMAS = {
  '/v1/fred/{series_id}': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: { date: '2026-01-01', observation_start: '2020-01-01', observation_end: '2023-12-31', limit: 5 } },
      output: { type: 'json', example: { series_id: 'UNRATE', realtime_start: '2026-03-11', realtime_end: '2026-03-11', observations: [{ date: '2024-01-01', value: '3.7' }] } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: {
              type: 'object',
              properties: {
                date: { type: 'string', description: 'Single date observation (YYYY-MM-DD)' },
                observation_start: { type: 'string', description: 'Range start date (YYYY-MM-DD)' },
                observation_end: { type: 'string', description: 'Range end date (YYYY-MM-DD)' },
                limit: { type: 'integer', description: 'Max observations to return, 1-1000 (default 1; limit > 1 costs 2x; ignored with date or a range)' }
              }
            }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                series_id: { type: 'string' },
                realtime_start: { type: 'string' },
                realtime_end: { type: 'string' },
                observations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      date: { type: 'string' },
                      value: { type: 'string' }
                    }
                  }
                }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/treasury/yield-curve/daily-snapshot': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: { date: '2026-03-01' } },
      output: { type: 'json', example: { date: '2026-03-11', rates: { '1_MONTH': 5.42, '3_MONTH': 5.38 } } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: {
              type: 'object',
              properties: {
                date: { type: 'string', description: 'Specific date for yield curve (YYYY-MM-DD)' }
              }
            }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                date: { type: 'string' },
                rates: { type: 'object' }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/composite/economic-dashboard': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: {} },
      output: { type: 'json', example: { timestamp: '2026-03-11T01:00:00Z', gdp: { value: 22000.5 } } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: { type: 'object', description: 'No query parameters required', properties: {} }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                timestamp: { type: 'string' },
                gdp: { type: 'object' },
                unemployment: { type: 'object' },
                inflation: { type: 'object' }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/composite/inflation-tracker': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: {} },
      output: { type: 'json', example: { timestamp: '2026-03-11T01:00:00Z', cpi: { value: 315.2 } } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: { type: 'object', description: 'No query parameters required', properties: {} }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                timestamp: { type: 'string' },
                cpi: { type: 'object' },
                core_cpi: { type: 'object' }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/composite/labor-market': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: {} },
      output: { type: 'json', example: { timestamp: '2026-03-11T01:00:00Z', unemployment_rate: { value: 3.7 } } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: { type: 'object', description: 'No query parameters required', properties: {} }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                timestamp: { type: 'string' },
                unemployment_rate: { type: 'object' },
                labor_force_participation: { type: 'object' }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/macro/snapshot/all': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: {} },
      output: { type: 'json', example: { data: { snapshot_date: '2026-03-10', source: 'FRED', indicators: { gdp: { value: 22000.5, date: '2025-10-01', unit: 'Billions of Dollars' } }, deterministic: true } } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: { type: 'object', description: 'No query parameters required', properties: {} }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                data: {
                  type: 'object',
                  properties: {
                    snapshot_date: { type: 'string' },
                    source: { type: 'string' },
                    indicators: { type: 'object' },
                    deterministic: { type: 'boolean' }
                  }
                }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/treasury/yield-curve/historical': {
    info: {
      input: { type: 'http', method: 'POST', bodyType: 'json', body: { start_date: '2024-01-01', end_date: '2024-03-31' } },
      output: { type: 'json', example: { start_date: '2024-01-01', end_date: '2024-03-31', data: [] } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'POST' },
            bodyType: { type: 'string', const: 'json' },
            body: {
              type: 'object',
              properties: {
                start_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Start date (YYYY-MM-DD)' },
                end_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'End date (YYYY-MM-DD)' }
              },
              required: ['start_date', 'end_date'],
              additionalProperties: false
            }
          },
          required: ['type', 'method', 'bodyType', 'body'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                start_date: { type: 'string' },
                end_date: { type: 'string' },
                data: { type: 'array' }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/treasury/auction-results/recent': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: {} },
      output: { type: 'json', example: { timestamp: '2026-03-11T01:00:00Z', auctions: [] } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: { type: 'object', description: 'No query parameters required', properties: {} }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                timestamp: { type: 'string' },
                auctions: { type: 'array' }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  },
  '/v1/treasury/tips-rates/current': {
    info: {
      input: { type: 'http', method: 'GET', queryParams: {} },
      output: { type: 'json', example: { date: '2026-03-11', rates: { '5_YEAR': 2.15 } } }
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', const: 'GET' },
            queryParams: { type: 'object', description: 'No query parameters required', properties: {} }
          },
          required: ['type', 'method'],
          additionalProperties: false
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string' },
            example: {
              type: 'object',
              properties: {
                date: { type: 'string' },
                rates: { type: 'object' }
              }
            }
          },
          required: ['type']
        }
      },
      required: ['input', 'output']
    }
  }
};

// Every other priced route gets its bazaar block generated from its
// docs/openapi.yaml operation (src/bazaar-discovery.js). The spec is loaded
// once at startup; a route missing from it gets the empty-properties shape.
const BAZAAR_INDEX = (() => {
  let doc = {};
  try {
    doc = loadOpenApi();
  } catch (e) {
    console.warn(`⚠️  bazaar: could not load docs/openapi.yaml (${e.message}); every non-explicit route gets the empty-properties shape`);
  }
  const index = buildBazaarIndex(getCatalog().endpoints, BAZAAR_SCHEMAS, doc);
  if (index.missing.length) {
    console.warn(`⚠️  bazaar: no OpenAPI operation for ${index.missing.length} priced route(s), using the empty-properties shape: ${index.missing.join(', ')}`);
  }
  return index.byKey;
})();

// The bazaar extension for an endpoint, as emitted on the wire. A deep copy so
// callers can't mutate the index; info and schema pass through unchanged.
// Explicit BAZAAR_SCHEMAS entries are method-agnostic.
function bazaarForEndpoint(endpointPath, method) {
  const bz = BAZAAR_SCHEMAS[endpointPath]
    || BAZAAR_INDEX.get(`${String(method || 'GET').toUpperCase()} ${endpointPath}`);
  if (!bz) return null;
  return JSON.parse(JSON.stringify(bz));
}


if (!FRED_API_KEY) {
  console.warn('⚠️  FRED_API_KEY not set - FRED endpoint will fail');
}

if (!SERVER_PRIVATE_KEY) {
  console.warn('⚠️  SERVER_PRIVATE_KEY not set - provenance signatures will be unavailable');
}

// Signing wallet for provenance
let signingWallet;
if (SERVER_PRIVATE_KEY) {
  try {
    signingWallet = new ethers.Wallet(SERVER_PRIVATE_KEY);
    console.log(`✅ Signing wallet initialized: ${signingWallet.address}`);
  } catch (e) {
    console.error('❌ Failed to initialize signing wallet:', e.message);
  }
}

// ============================================
// SHARED RPC PROVIDER (staticNetwork: true)
// ============================================
// Single persistent provider avoids the per-call chainId detection
// that ethers runs on every new JsonRpcProvider construction.
// staticNetwork: true + pre-pinned network skips the eth_chainId probe
// and makes the provider immune to the immortal _start() bootstrap loop.
// DNS gate: resolve the RPC hostname before initializing. The 30s
// deadline limits when the gate stops checking (evaluated at the top
// of each iteration — a check passing at the deadline may run one more
// full iteration). Non-blocking: server starts immediately; the
// provider init runs in the background and retries on failure (60s).

let sharedProvider = null;
let initRetryTimer = null;
let initInProgress = false;
const INIT_RETRY_MS = 60000;
const DNS_GATE_DEADLINE_MS = 30000;

let RPC_HOSTNAME;
try {
  RPC_HOSTNAME = new URL(process.env.BASE_RPC_URL || 'https://mainnet.base.org').hostname;
} catch {
  RPC_HOSTNAME = 'mainnet.base.org';
}

async function initSharedProvider() {
  if (initInProgress) return;
  initInProgress = true;

  // DNS gate — verify resolver is alive within a wall-clock deadline
  const gateStart = Date.now();
  let resolved = false;
  for (let attempt = 1; !resolved; attempt++) {
    if (Date.now() - gateStart >= DNS_GATE_DEADLINE_MS) {
      console.error(`⚠️  DNS gate: ${RPC_HOSTNAME} still unresolved after ${DNS_GATE_DEADLINE_MS / 1000}s deadline — scheduling retry in ${INIT_RETRY_MS / 1000}s`);
      scheduleInitRetry();
      initInProgress = false;
      return;
    }
    try {
      await new Promise((resolve, reject) => {
        dns.lookup(RPC_HOSTNAME, (err, addr) => {
          if (err) return reject(err);
          resolve(addr);
        });
      });
      resolved = true;
    } catch (e) {
      console.error(`DNS gate attempt ${attempt} for ${RPC_HOSTNAME}: ${e.message}`);
      await new Promise(r => setTimeout(r, 5000));
    }
  }

  try {
    sharedProvider = new ethers.JsonRpcProvider(
      process.env.BASE_RPC_URL,
      { chainId: parseInt(process.env.CHAIN_ID || '8453'), name: 'base' },
      { staticNetwork: true }
    );
    // Smoke test with timeout — confirms the provider actually works
    const RPC_SMOKE_TIMEOUT_MS = 8000;
    const blockNumber = await Promise.race([
      sharedProvider.getBlockNumber(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('RPC_SMOKE_TIMEOUT')), RPC_SMOKE_TIMEOUT_MS))
    ]);
    console.log(`✅ Shared provider connected (block ${blockNumber})`);

    // Run startup facilitator balance check now that the provider is alive
    if (signingWallet) {
      await refreshFacilitatorEthBalance();
      const { balance, low } = facilitatorEthCache;
      if (balance !== null) {
        console.log(`✅ Facilitator ETH balance: ${balance} ETH`);
        if (low) {
          console.warn(
            `⚠️  WARNING: Facilitator ETH balance ${balance} ETH is below ` +
            `${FACILITATOR_ETH_LOW_THRESHOLD} ETH threshold — refill required ` +
            `to prevent settlement failures.`
          );
        }
      }
    }
  } catch (e) {
    console.error(`⚠️  Shared provider init failed: ${e.message} — scheduling retry in ${INIT_RETRY_MS / 1000}s`);
    if (sharedProvider) { try { sharedProvider.destroy(); } catch {} }
    sharedProvider = null;
    scheduleInitRetry();
  }
  initInProgress = false;
}

function scheduleInitRetry() {
  if (initRetryTimer) clearTimeout(initRetryTimer);
  initRetryTimer = setTimeout(initSharedProvider, INIT_RETRY_MS);
}

// Kick off provider init in background; server starts immediately
initSharedProvider();

// ============================================
// PAYMENT REDEMPTION LEDGER (anti-replay)
// ============================================
// Added 2026-04-20 — defends against payment-artifact replay.
// Every accepted payment is bound to a one-time redemption key:
//   - x402 signature settlements → `sig:<from_lower>:<nonce_lower>`
//     (EIP-3009 from+nonce pair is unique per authorization)
//   - Settled-tx bearer tokens   → `tx:<tx_hash_lower>`
// Ledger is in-memory (Map) + append-only JSONL so replay protection
// survives process restarts. TTL is long enough that expired entries
// can never come back within any realistic reorg window.

// Base dir for ledgers (LEDGER/) and logs (LOGS/). Override with MERCURY402_LOG_DIR.
const LOG_BASE_DIR = process.env.MERCURY402_LOG_DIR || '/Users/openclaw/.openclaw';

const REDEMPTION_LEDGER = path.join(LOG_BASE_DIR, 'LEDGER', 'mercury402-redemptions.jsonl');
const REDEMPTION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const redemptions = new Map(); // key -> { ts, endpoint }

function loadRedemptions() {
  try {
    if (!fs.existsSync(REDEMPTION_LEDGER)) return;
    const lines = fs.readFileSync(REDEMPTION_LEDGER, 'utf8').split('\n');
    const cutoff = Date.now() - REDEMPTION_TTL_MS;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && entry.key && entry.ts > cutoff) {
          redemptions.set(entry.key, { ts: entry.ts, endpoint: entry.endpoint });
        }
      } catch (_) { /* skip malformed line */ }
    }
    if (redemptions.size > 0) {
      console.log(`✅ Loaded ${redemptions.size} prior payment redemptions (anti-replay)`);
    }
  } catch (e) {
    console.error('Failed to load redemption ledger:', e.message);
  }
}

function isRedeemed(key) {
  if (!key) return false;
  const entry = redemptions.get(key);
  if (!entry) return false;
  if (Date.now() - entry.ts > REDEMPTION_TTL_MS) {
    redemptions.delete(key);
    return false;
  }
  return true;
}

function markRedeemed(key, endpoint) {
  if (!key) return;
  const ts = Date.now();
  redemptions.set(key, { ts, endpoint });
  try {
    const dir = path.dirname(REDEMPTION_LEDGER);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(REDEMPTION_LEDGER, JSON.stringify({ key, ts, endpoint }) + '\n');
  } catch (e) {
    console.error('Failed to persist redemption:', e.message);
  }
}

loadRedemptions();

// ============================================
// REVENUE LOGGING
// ============================================

const REVENUE_LEDGER = path.join(LOG_BASE_DIR, 'LEDGER', 'mercury402-revenue.jsonl');
const ACCESS_LOG = path.join(LOG_BASE_DIR, 'LOGS', 'mercury402-access.jsonl');
const MAX_LOG_SIZE = 50 * 1024 * 1024; // 50MB
const MAX_ROTATED_FILES = 7;

// EIP-712 domain + types of USDC's EIP-3009 transferWithAuthorization on Base.
// Used to recover the signer locally before anything touches the chain.
const USDC_DOMAIN_NAME = 'USD Coin';
const USDC_DOMAIN_VERSION = '2';
const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
};
// Standard x402 clients sign validBefore = now + the advertised
// maxTimeoutSeconds (120 above), so the window must stay generous: an
// authorization is rejected only when validBefore is within this many
// seconds of now, and that check is repeated right before broadcast.
const VALIDITY_SLACK_SECONDS = 5;
// validAfter may sit this far in the future to absorb client clock skew.
const CLOCK_SKEW_SECONDS = 10;
const SETTLE_WAIT_MS = 30000;
const RECEIPT_RETRIES = 3;
const RECEIPT_RETRY_MS = 1000;
const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');

function usdcDomain() {
  return {
    name: USDC_DOMAIN_NAME,
    version: USDC_DOMAIN_VERSION,
    chainId: parseInt(process.env.CHAIN_ID || '8453'),
    verifyingContract: process.env.USDC_CONTRACT_BASE,
  };
}

function getProvider() {
  return sharedProvider || new ethers.JsonRpcProvider(
    process.env.BASE_RPC_URL,
    { chainId: parseInt(process.env.CHAIN_ID || '8453'), name: 'base' },
    { staticNetwork: true }
  );
}

// One facilitator signer per provider, instead of a fresh ethers.Wallet for
// every call.
let facilitatorSigner = null; // { provider, wallet }
function facilitatorWallet(provider) {
  if (!facilitatorSigner || facilitatorSigner.provider !== provider) {
    const key = process.env.SERVER_PRIVATE_KEY;
    facilitatorSigner = { provider, wallet: new ethers.Wallet(key.startsWith('0x') ? key : '0x' + key, provider) };
  }
  return facilitatorSigner.wallet;
}

function facilitatorUsdc(provider) {
  return new ethers.Contract(
    process.env.USDC_CONTRACT_BASE,
    [
      'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
      'function balanceOf(address account) view returns (uint256)',
    ],
    facilitatorWallet(provider)
  );
}

// ---- Facilitator nonce source ----------------------------------------------
// Every settlement broadcast goes through this one in-process queue, one at a
// time, with an explicit facilitator nonce. Left to ethers, each settlement
// reads the pending nonce on its own, so two settlements in the same instant
// pick the same one: the second is refused, or replaces the first.
//
// The nonce is the chain's pending count, or the one after our last broadcast
// when the RPC has not caught up with it yet. That local value is trusted
// only for a short time after the chain count last agreed with it: the clock
// is not restarted by later broadcasts made on trust, so a broadcast that was
// accepted and then dropped cannot keep every later settlement on a gapped
// nonce. Once the window passes the chain count wins and the gap is refilled.
//
// A slot has two bounded phases:
//   prepare  populate + sign. Nothing leaves this process, so a timeout here
//            is a clean failure: nothing was sent.
//   submit   eth_sendRawTransaction of the signed transaction, whose hash is
//            already known. A timeout here is an UNKNOWN outcome: the node may
//            have taken the transaction, or may still take it.
// Either timeout frees the queue for the next settlement.
const FACILITATOR_NONCE_TRUST_MS = (() => {
  const n = Number(process.env.FACILITATOR_NONCE_TRUST_MS);
  return Number.isFinite(n) && n > 0 ? n : 60000;
})();
const FACILITATOR_NONCE_READ_TIMEOUT_MS = 10000;
// Bound for each of the two phases. Fee data + gas estimate, and the submit,
// normally take well under a second. Override with SETTLE_BROADCAST_TIMEOUT_MS.
const SETTLE_BROADCAST_TIMEOUT_MS = (() => {
  const n = Number(process.env.SETTLE_BROADCAST_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 15000;
})();
const RECEIPT_FETCH_TIMEOUT_MS = 5000;
let settlementQueue = Promise.resolve();
// { next, at }: the nonce after our last broadcast, and when the chain's
// pending count last agreed with the nonce we used.
let facilitatorNonceHint = null;

// Rejects with `makeError()` when `promise` has not settled within `ms`. The
// underlying call is not cancelled; its late outcome is ignored here.
function withTimeout(promise, ms, makeError) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(makeError()), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function settleTimeoutError(code, message, txHash) {
  const err = new Error(message);
  err.code = code;
  if (txHash) err.txHash = txHash;
  return err;
}

// Runs one settlement broadcast once every earlier one has been handed to the
// RPC, failed, or timed out.
//   prepare(nonce) -> { signed, hash }   populate + sign, nothing sent
//   submit(prepared) -> tx               send the signed transaction
// Rejects with code SETTLE_PREPARE_TIMEOUT (nothing was sent) or
// SETTLE_SUBMIT_TIMEOUT (outcome unknown; err.txHash is the transaction that
// may be out). A submit that still completes after its timeout calls
// `onLateBroadcast(tx)`.
//
// A failed or timed-out broadcast leaves the nonce unused, so the next
// settlement takes the same one: if a timed-out submit did reach the node,
// only one of the two transactions can ever be mined.
function broadcastInOrder(provider, { prepare, submit, onLateBroadcast }) {
  const slot = settlementQueue.then(async () => {
    const address = facilitatorWallet(provider).address;
    const chainNonce = Number(await withTimeout(
      provider.getTransactionCount(address, 'pending'),
      FACILITATOR_NONCE_READ_TIMEOUT_MS,
      () => new Error('facilitator nonce read timed out')
    ));
    const hint = facilitatorNonceHint;
    const onTrust = Boolean(hint && hint.next > chainNonce && Date.now() - hint.at < FACILITATOR_NONCE_TRUST_MS);
    const nonce = onTrust ? hint.next : chainNonce;
    // The chain count is still behind our last broadcast: keep the original
    // timestamp. Otherwise this broadcast starts a new window.
    const advanceHint = () => {
      facilitatorNonceHint = { next: nonce + 1, at: onTrust ? hint.at : Date.now() };
    };

    // Phase 1: populate + sign.
    const prepared = await withTimeout(
      Promise.resolve().then(() => prepare(nonce)),
      SETTLE_BROADCAST_TIMEOUT_MS,
      () => settleTimeoutError('SETTLE_PREPARE_TIMEOUT', `settlement transaction was not prepared within ${SETTLE_BROADCAST_TIMEOUT_MS}ms; nothing was sent`)
    );

    // Phase 2: submit. From here the transaction may be out.
    const submitting = Promise.resolve().then(() => submit(prepared));
    let timedOut = false;
    let tx;
    try {
      tx = await withTimeout(submitting, SETTLE_BROADCAST_TIMEOUT_MS, () => {
        timedOut = true;
        return settleTimeoutError('SETTLE_SUBMIT_TIMEOUT', `submit of ${prepared.hash} did not complete within ${SETTLE_BROADCAST_TIMEOUT_MS}ms; outcome unknown`, prepared.hash);
      });
    } catch (err) {
      if (timedOut) {
        submitting.then((lateTx) => {
          if (!facilitatorNonceHint || facilitatorNonceHint.next <= nonce) {
            facilitatorNonceHint = { next: nonce + 1, at: Date.now() };
          }
          try { if (onLateBroadcast) onLateBroadcast(lateTx); } catch (e) { console.error(`x402: late-broadcast handler failed: ${e.message}`); }
        }, () => {});
      }
      throw err;
    }
    advanceHint();
    return tx;
  });
  settlementQueue = slot.then(() => {}, () => {});
  return slot;
}

// Maps an ethers / USDC error to a machine-readable rejection_reason.
// `phase` is 'simulate' (eth_call before the handler) or 'settle' (broadcast).
function classifyChainError(err, phase) {
  const text = String((err && (err.reason || err.shortMessage || err.message)) || '').toLowerCase();
  const isRevert = (err && err.code === 'CALL_EXCEPTION') ||
    /exceeds balance|authorization is|not yet valid|invalid signature|execution reverted/.test(text);
  if ((err && err.code === 'INSUFFICIENT_FUNDS') || /insufficient funds/.test(text)) return 'facilitator_insufficient_gas';
  // A revert at broadcast time (after the simulation passed, e.g. the payer's
  // balance moved in between) is always settle_reverted; the USDC reason
  // string stays in the console detail.
  if (phase === 'settle') return isRevert ? 'settle_reverted' : 'rpc_error';
  if (/exceeds balance/.test(text)) return 'insufficient_balance';
  if (/authorization is used|used or canceled/.test(text)) return 'nonce_used';
  if (/authorization is expired/.test(text)) return 'expired';
  if (/not yet valid/.test(text)) return 'not_yet_valid';
  if (/invalid signature/.test(text)) return 'sig_invalid';
  if (isRevert) return 'simulation_reverted';
  return 'rpc_error';
}

// True when the mined receipt carries a USDC Transfer(from -> merchant) of at
// least `requiredUnits`. Blocking: a status-1 receipt without it releases no
// data (502, charged "unknown").
function receiptHasMerchantTransfer(receipt, from, requiredUnits) {
  const usdc = String(process.env.USDC_CONTRACT_BASE || '').toLowerCase();
  const merchant = String(MERCHANT_WALLET).toLowerCase();
  const payer = String(from).toLowerCase();
  for (const log of (receipt && receipt.logs) || []) {
    if (!log || String(log.address).toLowerCase() !== usdc) continue;
    if (!log.topics || log.topics[0] !== TRANSFER_TOPIC || log.topics.length < 3) continue;
    const logFrom = '0x' + log.topics[1].slice(26).toLowerCase();
    const logTo = '0x' + log.topics[2].slice(26).toLowerCase();
    let value;
    try { value = BigInt(log.data); } catch (_) { continue; }
    if (logFrom === payer && logTo === merchant && value >= requiredUnits) return true;
  }
  return false;
}

// Revenue-ledger row. `reason` is the machine-readable rejection reason for a
// failed or uncharged attempt and null on a settled payment; the settlement
// transaction, when there is one, goes in `tx_hash` (settled payments,
// reverted or unconfirmed broadcasts), never in rejection_reason.
function logPayment(endpoint, amount, customerId = 'anon', verified = false, reason = null, txHash = null) {
  const entry = {
    timestamp: Date.now(),
    date: new Date().toISOString(),
    endpoint,
    amount,
    customer: customerId,
    success: true,
    verified: verified,
    rejection_reason: reason,
    tx_hash: txHash || null
  };
  
  try {
    const dir = path.dirname(REVENUE_LEDGER);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.appendFileSync(REVENUE_LEDGER, JSON.stringify(entry) + '\n');
  } catch (e) {
    console.error('Failed to log payment:', e.message);
  }
}

// Log rotation helper
function rotateAccessLog() {
  try {
    if (!fs.existsSync(ACCESS_LOG)) return;
    
    const stats = fs.statSync(ACCESS_LOG);
    if (stats.size < MAX_LOG_SIZE) return;
    
    // Rotate: rename to mercury402-access.YYYY-MM-DD.jsonl
    const now = new Date();
    const dateStr = now.toISOString().split('T')[0]; // YYYY-MM-DD
    const rotatedPath = path.join(
      path.dirname(ACCESS_LOG),
      `mercury402-access.${dateStr}.jsonl`
    );
    
    // If file for today already exists, append timestamp to make unique
    let finalPath = rotatedPath;
    if (fs.existsSync(finalPath)) {
      const timestamp = now.toISOString().replace(/[:.]/g, '-');
      finalPath = path.join(
        path.dirname(ACCESS_LOG),
        `mercury402-access.${dateStr}.${timestamp}.jsonl`
      );
    }
    
    fs.renameSync(ACCESS_LOG, finalPath);
    console.log(`✅ Log rotated: ${finalPath} (${(stats.size / 1024 / 1024).toFixed(2)} MB)`);
    
    // Cleanup old rotated files (keep last MAX_ROTATED_FILES)
    const logDir = path.dirname(ACCESS_LOG);
    const files = fs.readdirSync(logDir)
      .filter(f => f.startsWith('mercury402-access.') && f.endsWith('.jsonl'))
      .map(f => ({
        name: f,
        path: path.join(logDir, f),
        mtime: fs.statSync(path.join(logDir, f)).mtime.getTime()
      }))
      .sort((a, b) => b.mtime - a.mtime); // Newest first
    
    // Delete files beyond MAX_ROTATED_FILES
    if (files.length > MAX_ROTATED_FILES) {
      files.slice(MAX_ROTATED_FILES).forEach(file => {
        fs.unlinkSync(file.path);
        console.log(`🗑️  Deleted old log: ${file.name}`);
      });
    }
  } catch (e) {
    console.error('Log rotation failed:', e.message);
  }
}

// Structured access logging with payment metadata
function logAccess(req, res, startTime, paymentMeta = null) {
  const duration = Date.now() - startTime;
  const entry = {
    timestamp: Date.now(),
    endpoint: req.path,
    wallet_address: paymentMeta?.wallet_address || null,
    tx_hash: paymentMeta?.tx_hash || null,
    nonce: paymentMeta?.nonce || null,
    wallet_source: paymentMeta?.wallet_source || null,
    verified: paymentMeta?.verified || false,
    status: res.statusCode,
    duration_ms: duration,
    price_usd: paymentMeta?.price_usd || 0,
    // null for requests that carried no payment artifact (probes); a
    // machine-readable reason for every rejected or uncharged payment attempt.
    rejection_reason: paymentMeta?.rejection_reason || null,
    cache_hit: res.locals.cacheHit || false
  };
  
  try {
    const dir = path.dirname(ACCESS_LOG);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    
    // Check for log rotation before writing
    rotateAccessLog();
    
    fs.appendFileSync(ACCESS_LOG, JSON.stringify(entry) + '\n');
  } catch (e) {
    console.error('Failed to log access:', e.message);
  }
}

// Fire-and-forget Convex webhook for verified payments
function emitToConvex(endpoint, revenue_usd, wallet_address) {
  if (revenue_usd <= 0) return; // Only emit successful paid calls
  
  const payload = {
    endpoint,
    revenue_usd,
    wallet_address: wallet_address || 'unknown',
    timestamp: Date.now()
  };
  
  axios.post('https://rapid-hummingbird-980.convex.cloud/api/mutation', {
    path: 'api/metrics:recordMercuryCall',
    args: payload
  }, {
    timeout: 5000,
    headers: { 'Content-Type': 'application/json' }
  }).catch(err => {
    // Fire-and-forget: log failure but don't block
    console.error('Convex emit failed:', err.message);
  });
}

// ============================================
// x402 PAYMENT VALIDATION
// ============================================

const ENDPOINT_DESCRIPTIONS = {
  '/v1/fred/{series_id}': 'Federal Reserve Economic Data (FRED) series',
  '/v1/treasury/yield-curve/daily-snapshot': 'U.S. Treasury yield curve (FRED-sourced, 11 maturities)',
  '/v1/composite/economic-dashboard': 'Economic overview: GDP, CPI, and Unemployment in one call',
  '/v1/composite/inflation-tracker': 'Inflation metrics: CPI, PCE, and Core CPI',
  '/v1/composite/labor-market': 'Labor market health: Unemployment, Jobless Claims, Nonfarm Payrolls',
  '/v1/macro/snapshot/all': 'Complete macro snapshot: GDP, CPI, UNRATE, fed funds, yields, dollar index',
  '/v1/treasury/yield-curve/historical': 'Historical yield curve data (max 90-day range)',
  '/v1/treasury/auction-results/recent': 'High Quality Market (HQM) corporate bond yields by maturity, 1 to 30 years. A proxy, not Treasury auction results',
  '/v1/treasury/tips-rates/current': 'Current TIPS rates (5, 7, 10, 20, 30-year)'
};

// Buyer-facing description for a route, used by both 402 formats. Directories
// index and search this text, so it must name what the route returns. Falls back
// to the catalog, which has an entry for every priced route.
function describeEndpoint(endpointPath) {
  const entry = getCatalog().endpoints.find((e) => e.path === endpointPath);
  return ENDPOINT_DESCRIPTIONS[endpointPath] || (entry && entry.description) || 'Deterministic financial data from official sources';
}

// Helper: Encode x402 payment info for the PAYMENT-REQUIRED header (v2 format).
// Standard base64 (RFC 4648 §4) with padding: the x402 v2 HTTP transport and
// CDP's validator decode it strictly, so no base64url alphabet, no '=' strip.
function encodePaymentRequired(price, endpointPath, resolvedPath, method) {
  const paymentRequiredV2 = {
    x402Version: 2,
    accepts: [{
      scheme: 'exact',
      network: 'eip155:8453',
      amount: String(Math.floor(price * 1000000)),
      payTo: MERCHANT_WALLET,
      maxTimeoutSeconds: 120,
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      extra: {
        name: 'USD Coin',
        version: '2'
      }
    }],
    resource: {
      url: `https://api.mercury402.com${resolvedPath}`,
      method: method.toUpperCase(),
      description: describeEndpoint(endpointPath),
      mimeType: 'application/json'
    }
  };

  // Add Bazaar extensions if schema exists for this endpoint
  const bazaarSchema = bazaarForEndpoint(endpointPath, method);
  if (bazaarSchema) {
    paymentRequiredV2.extensions = {
      bazaar: bazaarSchema
    };
  }
  
  return Buffer.from(JSON.stringify(paymentRequiredV2)).toString('base64');
}

function buildV1PaymentRequiredBody(price, endpointPath, resolvedPath, method) {
  const amount = String(Math.floor(price * 1000000));
  const description = describeEndpoint(endpointPath);
  const normalizedMethod = method.toUpperCase();

  return {
    x402Version: 1,
    error: 'payment required',
    accepts: [{
      scheme: 'exact',
      network: 'base',
      maxAmountRequired: amount,
      resource: `https://api.mercury402.com${resolvedPath}`,
      description,
      mimeType: 'application/json',
      payTo: MERCHANT_WALLET,
      maxTimeoutSeconds: 120,
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      outputSchema: (() => {
        const bz = bazaarForEndpoint(endpointPath, normalizedMethod);
        const exampleVal = bz && bz.info && bz.info.output && bz.info.output.example ? bz.info.output.example : {};
        return {
          input: bz && bz.info ? bz.info.input : { type: 'http', method: normalizedMethod, discoverable: true },
          output: { properties: { example: exampleVal } }
        };
      })(),
      extra: {
        name: 'USD Coin',
        version: '2'
      }
    }],
    ...(bazaarForEndpoint(endpointPath, normalizedMethod) ? { extensions: { bazaar: bazaarForEndpoint(endpointPath, normalizedMethod) } } : {})
  };
}

// Authorizations that passed pre-checks and are waiting for their handler or
// settlement. Keyed like the redemption ledger so two concurrent requests
// carrying the same authorization cannot both reach the chain.
const pendingRedemptions = new Set();
// USDC units reserved per payer (lowercase address) by requests between
// pre-check and release, so N concurrent authorizations from one wallet with
// funds for one call cannot all pass the balance check against the same money.
const inFlightValue = new Map();
function getInFlight(from) { return inFlightValue.get(from.toLowerCase()) || 0n; }
function addInFlight(from, units) {
  const k = from.toLowerCase();
  inFlightValue.set(k, (inFlightValue.get(k) || 0n) + units);
}
function subInFlight(from, units) {
  const k = from.toLowerCase();
  const left = (inFlightValue.get(k) || 0n) - units;
  if (left > 0n) inFlightValue.set(k, left); else inFlightValue.delete(k);
}

// Authorizations whose settlement transaction may have been submitted but
// whose submit timed out: redemption key -> tx hash. A retry carrying the same
// authorization is answered 502 with that hash: no fresh challenge (the payer
// may already be charged) and no second broadcast. In memory only.
const inDoubtSettlements = new Map();
const IN_DOUBT_MAX = 1000;
function markInDoubt(key, txHash) {
  inDoubtSettlements.delete(key);
  inDoubtSettlements.set(key, txHash);
  while (inDoubtSettlements.size > IN_DOUBT_MAX) inDoubtSettlements.delete(inDoubtSettlements.keys().next().value);
}

class PaymentRejection extends Error {
  constructor(reason, detail) {
    super(detail || reason);
    this.reason = reason;
  }
}

// Payment gate for every priced route.
//
//   1. Pre-checks (cheap, no broadcast): shape, payTo, value, validity window,
//      local EIP-712 signature recovery, redemption ledger, then an eth_call
//      simulation of transferWithAuthorization so an empty wallet or a used
//      nonce is rejected before the handler spends any upstream money.
//   2. The handler runs with its response intercepted. A non-2xx answer is
//      sent unchanged and nothing is charged. A 2xx answer is held back,
//      the authorization is settled on-chain, and only a mined status-1
//      receipt for the transaction this request broadcast, carrying the
//      USDC Transfer(payer -> merchant) log, releases the body. A settlement
//      failure discards the body and answers 402 with the reason.
//   3. A failure before the signed transaction is submitted (including a
//      timeout while preparing it) is a 402: nothing was sent. Once the
//      submit has started, the payer is never told "not charged" unless that
//      is known: a tx that reverted, or was replaced by a different call, is
//      a 402 carrying its reason and hash; everything else is a 502
//      {charged:"unknown", tx_hash} with no fresh challenge — a submit that
//      timed out (the tx may still be mined), an unreadable receipt, a tx
//      repriced with the same call, or a mined receipt without the merchant
//      transfer log. A retry of an authorization whose submit timed out gets
//      the same 502 and is not broadcast again.
//
// Every rejected or uncharged payment attempt is logged with the payer's
// address, nonce and a rejection_reason. Requests with no payment artifact
// keep logging null wallet and no reason, so probes stay distinguishable.
function require402Payment(endpointPath, priceOrFn, routeMethod = 'GET') {
  return async (req, res, next) => {
    const startTime = Date.now();

    // SECURITY (2026-04-20): price may be a function of req so that range/tier
    // pricing (e.g. FRED observation_start/observation_end) is enforced at
    // payment time rather than silently applied in the handler.
    const price = (typeof priceOrFn === 'function') ? priceOrFn(req) : priceOrFn;
    const requiredUnits = BigInt(Math.floor(price * 1000000));

    // gate.state: 'prechecks' -> 'handler' -> 'settling' -> 'releasing' -> 'done'
    const gate = { state: 'prechecks', payment: null };
    // What this request holds while in flight: its redemption key and the
    // payer's USDC units. Released exactly once on every exit path.
    const reservation = { key: null, from: null, units: 0n };
    const releaseReservation = () => {
      if (!reservation.key) return;
      pendingRedemptions.delete(reservation.key);
      subInFlight(reservation.from, reservation.units);
      reservation.key = null;
    };
    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);
    const originalEnd = res.end.bind(res);

    // Every response funnels through res.end; log the access row exactly once,
    // with the final status and whatever paymentMeta the path set.
    let accessLogged = false;
    res.end = function (...args) {
      if (!accessLogged) {
        accessLogged = true;
        logAccess(req, res, startTime, res.locals.paymentMeta || { verified: false, price_usd: 0 });
      }
      return originalEnd(...args);
    };

    const sendChallenge = (reason) => {
      const paymentRequired = encodePaymentRequired(price, endpointPath, req.path, routeMethod);
      const paymentRequiredBody = buildV1PaymentRequiredBody(price, endpointPath, req.path, routeMethod);
      res.status(402).set('Payment-Required', paymentRequired);
      if (reason) res.set('X-Payment-Error', reason);
      return originalJson(paymentRequiredBody);
    };

    // meta: { from, nonce, tx_hash }
    const rejectPayment = (reason, detail, meta = {}) => {
      gate.state = 'done';
      releaseReservation();
      console.error(`x402 payment-signature error: ${detail} [${reason}]`);
      logPayment(endpointPath, 0, meta.from || 'anon', false, reason, meta.tx_hash || null);
      res.locals.paymentMeta = {
        wallet_address: meta.from || null,
        nonce: meta.nonce || null,
        tx_hash: meta.tx_hash || null,
        wallet_source: 'x402_eip3009',
        verified: false,
        price_usd: 0,
        rejection_reason: reason
      };
      return sendChallenge(reason);
    };

    // The handler answered non-2xx (or used a response path that cannot be
    // settled): send it as is, charge nothing, record why.
    const releaseUncharged = (reason) => {
      const { from, nonce } = gate.payment;
      gate.state = 'done';
      releaseReservation();
      logPayment(endpointPath, 0, from, false, reason);
      res.locals.paymentMeta = {
        wallet_address: from,
        nonce,
        tx_hash: null,
        wallet_source: 'x402_eip3009',
        verified: false,
        price_usd: 0,
        rejection_reason: reason
      };
    };

    // A paid handler must answer through res.json; a 2xx through any other
    // path cannot be held back for settlement, so it fails closed.
    const unsettledResponsePath = (how) => {
      console.error(`x402: paid handler for ${endpointPath} answered via ${how} with ${res.statusCode}; refusing to serve unsettled`);
      releaseUncharged('handler_unsettled_response_path');
      if (res.headersSent) return null;
      res.status(500);
      return originalJson({ error: { code: 'INTERNAL_ERROR', message: 'response path cannot settle payment' } });
    };

    res.json = function (body) {
      if (gate.state !== 'handler') return originalJson(body);
      const status = res.statusCode;
      if (status < 200 || status >= 300) {
        releaseUncharged(`handler_${status}_not_charged`);
        return originalJson(body);
      }
      gate.state = 'settling';
      const settlement = settleAndRelease(body).catch((err) => {
        // Defensive: settleAndRelease handles its own failures; anything that
        // escapes must still end the request without serving the body.
        console.error(`x402: settlement path threw for ${endpointPath}: ${err && err.stack ? err.stack : err}`);
        if (!res.headersSent) rejectPayment('internal_error', err && err.message ? err.message : String(err), { from: gate.payment.from, nonce: gate.payment.nonce });
      });
      inFlightSettlements.add(settlement);
      settlement.finally(() => inFlightSettlements.delete(settlement));
      return res;
    };
    res.send = function (body) {
      if (gate.state === 'handler') {
        if (res.statusCode >= 200 && res.statusCode < 300) return unsettledResponsePath('res.send');
        releaseUncharged(`handler_${res.statusCode}_not_charged`);
      }
      return originalSend(body);
    };
    const gatedEnd = res.end;
    res.end = function (...args) {
      if (gate.state === 'handler') {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const replaced = unsettledResponsePath('res.end'); // null once headers are already out
          if (replaced !== null) return replaced;
        } else {
          releaseUncharged(`handler_${res.statusCode}_not_charged`);
        }
      }
      return gatedEnd(...args);
    };

    async function settleAndRelease(body) {
      const { authorization, signature, from, nonce, redemptionKey } = gate.payment;
      const meta = { from, nonce };

      // The handler may have taken a while: an authorization that is about to
      // expire would only revert on-chain, so reject it instead of broadcasting.
      const nowAtSettle = Math.floor(Date.now() / 1000);
      if (Number(authorization.validBefore) <= nowAtSettle + VALIDITY_SLACK_SECONDS) {
        return rejectPayment('expired_before_settle', `validBefore ${authorization.validBefore} reached before settlement (now ${nowAtSettle})`, meta);
      }

      // The transaction may be out, but the payer may or may not have been
      // charged: 502, no data, no fresh challenge.
      const unknownOutcome = (reason, code, message, txHash) => {
        gate.state = 'done';
        releaseReservation();
        console.error(`x402: ${reason} for ${txHash} (payer ${from}) [${reason}]`);
        logPayment(endpointPath, 0, from, false, reason, txHash);
        res.locals.paymentMeta = {
          wallet_address: from,
          nonce,
          tx_hash: txHash,
          wallet_source: 'x402_eip3009',
          verified: false,
          price_usd: 0,
          rejection_reason: reason
        };
        res.status(502).set('X-Payment-Error', reason);
        return originalJson({
          error: { code, message },
          charged: 'unknown',
          tx_hash: txHash
        });
      };

      let provider;
      let tx;
      try {
        provider = getProvider();
        const USDC = facilitatorUsdc(provider);
        const wallet = facilitatorWallet(provider);
        tx = await broadcastInOrder(provider, {
          // Populate + sign only. Nothing is sent from here.
          prepare: async (facilitatorNonce) => {
            // This request may have queued behind other settlements.
            const nowAtBroadcast = Math.floor(Date.now() / 1000);
            if (Number(authorization.validBefore) <= nowAtBroadcast + VALIDITY_SLACK_SECONDS) {
              throw new PaymentRejection('expired_before_settle', `validBefore ${authorization.validBefore} reached before settlement (now ${nowAtBroadcast})`);
            }
            const request = await USDC.transferWithAuthorization.populateTransaction(
              authorization.from,
              authorization.to,
              authorization.value,
              authorization.validAfter,
              authorization.validBefore,
              authorization.nonce,
              signature.v, signature.r, signature.s,
              { nonce: facilitatorNonce }
            );
            // Gas estimate (reverts surface here), chain id and fees.
            const populated = await wallet.populateTransaction(request);
            const signed = await wallet.signTransaction(populated);
            return { signed, hash: ethers.keccak256(signed) };
          },
          submit: (prepared) => provider.broadcastTransaction(prepared.signed),
          onLateBroadcast: (lateTx) => {
            // The submit timed out, this request was answered 502
            // submit_timeout, and the submit completed afterwards. If the
            // transaction is mined the payer was charged without data: leave
            // a ledger row with the hash so it can be found and refunded.
            const lateHash = (lateTx && lateTx.hash) || null;
            console.error(`x402: settlement submit for payer ${from} completed after its timeout as ${lateHash}; the request was already answered 502 [late_broadcast_after_timeout]`);
            logPayment(endpointPath, 0, from, false, 'late_broadcast_after_timeout', lateHash);
          },
        });
      } catch (err) {
        if (err instanceof PaymentRejection) return rejectPayment(err.reason, err.message, meta);
        // Timed out before anything was sent: fail this settlement cleanly.
        if (err && err.code === 'SETTLE_PREPARE_TIMEOUT') return rejectPayment('settle_timeout', err.message, meta);
        // Timed out during the submit: the signed transaction may be out and
        // may still be mined. Unknown outcome, never a fresh challenge; the
        // authorization is remembered so a retry is not broadcast again.
        if (err && err.code === 'SETTLE_SUBMIT_TIMEOUT') {
          markInDoubt(redemptionKey, err.txHash);
          return unknownOutcome(
            'submit_timeout',
            'SETTLEMENT_UNCONFIRMED',
            `Payment transaction ${err.txHash} was signed and its submit timed out. It may still be mined. Check the transaction on-chain before retrying.`,
            err.txHash
          );
        }
        // The RPC refused the transaction, or preparing it failed: nothing
        // was broadcast and the authorization is still unspent.
        return rejectPayment(classifyChainError(err, 'settle'), err.message, meta);
      }

      // Broadcast happened. From here on the client never gets a fresh challenge.
      meta.tx_hash = tx.hash;

      // Only a receipt for the transaction this request broadcast counts.
      const isOurReceipt = (r) => Boolean(r && r.hash && String(r.hash).toLowerCase() === String(tx.hash).toLowerCase());

      let receipt = null;
      let replacedBy = null; // { hash, reason } when another facilitator tx took this one's nonce
      try {
        const mined = await tx.wait(1, SETTLE_WAIT_MS);
        if (isOurReceipt(mined)) receipt = mined;
        else console.error(`x402: tx.wait for ${tx.hash} returned a receipt for ${mined && mined.hash}; ignoring it`);
      } catch (err) {
        if (isOurReceipt(err && err.receipt)) {
          receipt = err.receipt; // ethers throws on status 0 and attaches the receipt
        } else if (err && err.code === 'TRANSACTION_REPLACED') {
          // ethers attaches the REPLACEMENT's receipt here. It says nothing
          // about this request's transaction, which was never mined.
          replacedBy = { hash: (err.receipt && err.receipt.hash) || null, reason: err.reason || 'replaced' };
        } else {
          // Includes any other error carrying a receipt for a different hash:
          // ignored, the receipt is re-fetched by hash below.
          console.error(`x402: tx.wait failed for ${tx.hash}: ${err && err.message}`);
        }
      }

      if (replacedBy) {
        if (replacedBy.reason === 'repriced') {
          // Same call re-sent at a higher fee (the server never does this; a
          // manual speed-up would): this authorization may have been spent by
          // the replacement, so the payer is not told "not charged".
          return unknownOutcome(
            'tx_repriced',
            'SETTLEMENT_UNCONFIRMED',
            `Payment transaction ${tx.hash} was replaced by ${replacedBy.hash} carrying the same call. Check that transaction on-chain before retrying.`,
            replacedBy.hash || tx.hash
          );
        }
        // Replaced by a different transaction: this authorization was never
        // submitted on-chain. Not settled, nothing charged, no data.
        return rejectPayment('tx_replaced', `tx ${tx.hash} was replaced by ${replacedBy.hash} (${replacedBy.reason}); authorization not settled`, meta);
      }

      for (let attempt = 0; !receipt && attempt < RECEIPT_RETRIES; attempt++) {
        await new Promise((r) => setTimeout(r, RECEIPT_RETRY_MS));
        try {
          const fetched = await withTimeout(
            provider.getTransactionReceipt(tx.hash),
            RECEIPT_FETCH_TIMEOUT_MS,
            () => new Error(`receipt fetch timed out after ${RECEIPT_FETCH_TIMEOUT_MS}ms`)
          );
          if (isOurReceipt(fetched)) receipt = fetched;
        } catch (err) {
          console.error(`x402: receipt fetch ${attempt + 1}/${RECEIPT_RETRIES} failed for ${tx.hash}: ${err.message}`);
        }
      }

      if (!receipt) {
        return unknownOutcome(
          'receipt_unknown',
          'SETTLEMENT_UNCONFIRMED',
          `Payment transaction ${tx.hash} was broadcast but its receipt could not be read. Check the transaction on-chain before retrying.`,
          tx.hash
        );
      }

      if (receipt.status !== 1) {
        return rejectPayment('settle_reverted', `tx ${tx.hash} reverted on-chain`, meta);
      }

      // Mined with status 1, but the body is released only when the receipt
      // shows the USDC transfer from the payer to the merchant.
      if (!receiptHasMerchantTransfer(receipt, from, requiredUnits)) {
        return unknownOutcome(
          'transfer_log_mismatch',
          'SETTLEMENT_UNVERIFIED',
          `Payment transaction ${tx.hash} was mined without the expected USDC transfer to the merchant. Check the transaction on-chain before retrying.`,
          tx.hash
        );
      }

      // The payer is charged. Record it before anything else.
      markRedeemed(redemptionKey, endpointPath);
      markRedeemed(`tx:${String(tx.hash).toLowerCase()}`, endpointPath);
      releaseReservation();
      logPayment(endpointPath, price, from, true, null, tx.hash);
      res.locals.paymentMeta = {
        wallet_address: from,
        nonce,
        tx_hash: tx.hash,
        wallet_source: 'x402_eip3009',
        verified: true,
        price_usd: price
      };
      const settleResponse = Buffer.from(JSON.stringify({
        success: true,
        transaction: tx.hash,
        network: 'eip155:8453',
        payer: from
      })).toString('base64');
      res.set('PAYMENT-RESPONSE', settleResponse);
      gate.state = 'releasing';
      return originalJson(body);
    }

    // ---- Bearer tokens -------------------------------------------------------
    const token = bearerTokenOf(req);

    if (token) {
      // The only token the server recognises is the dev-only `x402_test`. The
      // unsigned claim token (`x402_<base64 {wallet, tx}>`) was removed: it
      // bound no payer to the request. Paid requests use PAYMENT-SIGNATURE /
      // X-PAYMENT below.
      const customerId = req.headers['x-customer-id'] || req.ip || 'anon';
      const isTestToken = token === 'x402_test' || token.startsWith('x402_test');
      const allowTestTokens = process.env.ALLOW_TEST_TOKEN === 'true';

      if (isTestToken && allowTestTokens) {
        // Test token in dev mode - log as unverified
        logPayment(endpointPath, price, customerId, false, 'test_token_dev_mode');
        res.locals.paymentMeta = {
          wallet_address: null,
          tx_hash: null,
          wallet_source: 'test_token',
          verified: false,
          price_usd: price
        };
        return next();
      }

      logPayment(endpointPath, 0, customerId, false,
        isTestToken ? 'test_token_rejected_in_production' : 'legacy_bearer_rejected');
      res.locals.paymentMeta = { verified: false, price_usd: 0 };
      return sendChallenge();
    }

    // ---- x402 payment header -------------------------------------------------
    // v2 clients send PAYMENT-SIGNATURE, v1 clients (which follow the v1 402
    // body) send X-PAYMENT. Same base64 JSON envelope; v2 wins if both present
    // (PAYMENT_HEADERS order, src/x402-headers.js).
    const paymentSig = paymentHeaderOf(req);
    if (!paymentSig) {
      // No payment artifact at all: a probe. No reason, no wallet.
      res.locals.paymentMeta = { verified: false, price_usd: 0 };
      return sendChallenge();
    }

    const meta = {};
    const fail = (reason, detail) => { throw new PaymentRejection(reason, detail); };
    try {
      if (!process.env.USDC_CONTRACT_BASE || !process.env.SERVER_PRIVATE_KEY) {
        fail('server_misconfigured', 'USDC_CONTRACT_BASE / SERVER_PRIVATE_KEY not set');
      }

      let paymentPayload;
      try {
        paymentPayload = JSON.parse(Buffer.from(String(paymentSig), 'base64').toString('utf8'));
      } catch (e) {
        fail('malformed_payment', `payment header is not base64 JSON: ${e.message}`);
      }
      if (!paymentPayload || typeof paymentPayload !== 'object') fail('malformed_payment', 'payment payload is not an object');

      // x402 v2 wraps the scheme payload inside .payload
      const schemePayload = paymentPayload.payload || paymentPayload;
      const authorization = schemePayload && schemePayload.authorization;
      if (!authorization || typeof authorization !== 'object') fail('malformed_payment', 'missing authorization in payment payload');
      if (!ethers.isAddress(authorization.from)) fail('malformed_payment', 'authorization.from is not an address');
      meta.from = ethers.getAddress(authorization.from);

      if (!/^0x[0-9a-fA-F]{64}$/.test(String(authorization.nonce))) fail('invalid_nonce', 'authorization.nonce must be 32-byte hex');
      meta.nonce = String(authorization.nonce).toLowerCase();

      if (!ethers.isAddress(authorization.to) || authorization.to.toLowerCase() !== MERCHANT_WALLET.toLowerCase()) {
        fail('wrong_payto', `authorization.to must be ${MERCHANT_WALLET}, got ${authorization.to}`);
      }
      const accepted = paymentPayload.accepted;
      if (accepted && accepted.payTo && String(accepted.payTo).toLowerCase() !== MERCHANT_WALLET.toLowerCase()) {
        fail('wrong_payto', `accepted.payTo must be ${MERCHANT_WALLET}, got ${accepted.payTo}`);
      }

      // SECURITY (2026-04-20): amount must meet the *effective* price
      // (including range multipliers) computed above.
      let paidUnits;
      try { paidUnits = BigInt(authorization.value); } catch (_) { fail('malformed_payment', 'authorization.value is not an integer'); }
      if (paidUnits < requiredUnits) fail('insufficient_value', `required ${requiredUnits}, got ${paidUnits}`);

      const now = Math.floor(Date.now() / 1000);
      const validAfter = Number(authorization.validAfter);
      const validBefore = Number(authorization.validBefore);
      if (!Number.isFinite(validAfter) || !Number.isFinite(validBefore)) fail('malformed_payment', 'validAfter/validBefore are not numbers');
      if (validAfter > now + CLOCK_SKEW_SECONDS) fail('not_yet_valid', `validAfter ${validAfter} is more than ${CLOCK_SKEW_SECONDS}s in the future (now ${now})`);
      if (validBefore <= now + VALIDITY_SLACK_SECONDS) fail('expired', `validBefore ${validBefore} is within ${VALIDITY_SLACK_SECONDS}s of now (${now})`);

      // Signature: single hex string, or legacy split v/r/s.
      const rawSig = schemePayload.signature || authorization.signature;
      let signature;
      try {
        if (rawSig) signature = ethers.Signature.from(rawSig);
        else if (authorization.v !== undefined) signature = ethers.Signature.from({ v: Number(authorization.v), r: authorization.r, s: authorization.s });
        else fail('sig_invalid', 'no signature in payment payload');
      } catch (e) {
        if (e instanceof PaymentRejection) throw e;
        fail('sig_invalid', `unparseable signature: ${e.message}`);
      }
      let recovered;
      try {
        recovered = ethers.verifyTypedData(usdcDomain(), EIP3009_TYPES, {
          from: authorization.from,
          to: authorization.to,
          value: authorization.value,
          validAfter: authorization.validAfter,
          validBefore: authorization.validBefore,
          nonce: authorization.nonce,
        }, signature);
      } catch (e) {
        fail('sig_invalid', `signature does not recover: ${e.message}`);
      }
      if (recovered.toLowerCase() !== meta.from.toLowerCase()) {
        fail('sig_invalid', `signature recovers ${recovered}, not authorization.from ${meta.from}`);
      }

      // One-time redemption of this authorization: (from, nonce) is unique per
      // EIP-3009 authorization. Checked here cheaply, and again below in the
      // same synchronous step that reserves it.
      const redemptionKey = `sig:${meta.from.toLowerCase()}:${meta.nonce}`;
      // A settlement of this same authorization was submitted, timed out, and
      // may have been (or may still be) mined.
      const inDoubtTx = inDoubtSettlements.get(redemptionKey);
      if (inDoubtTx) {
        const inDoubt = new PaymentRejection('settlement_in_doubt', `authorization was already submitted as ${inDoubtTx}; outcome unknown`);
        inDoubt.txHash = inDoubtTx;
        throw inDoubt;
      }
      if (isRedeemed(redemptionKey) || pendingRedemptions.has(redemptionKey)) {
        fail('already_redeemed', 'authorization already redeemed (replay rejected)');
      }

      // Balance check against the payer's funds minus what other in-flight
      // requests from the same wallet already hold. No await between the
      // compare and the reservation, so concurrent requests see each other.
      const USDC = facilitatorUsdc(getProvider());
      let balance;
      try {
        balance = BigInt(await USDC.balanceOf(authorization.from));
      } catch (e) {
        fail('rpc_error', `balanceOf failed: ${e.message}`);
      }
      if (isRedeemed(redemptionKey) || pendingRedemptions.has(redemptionKey)) {
        fail('already_redeemed', 'authorization already redeemed (replay rejected)');
      }
      const held = getInFlight(meta.from);
      if (balance < held + paidUnits) {
        fail('insufficient_balance', `balance ${balance} < in-flight ${held} + value ${paidUnits}`);
      }
      pendingRedemptions.add(redemptionKey);
      addInFlight(meta.from, paidUnits);
      reservation.key = redemptionKey;
      reservation.from = meta.from;
      reservation.units = paidUnits;

      // Simulate the transfer (eth_call, no gas, no broadcast) so a used nonce
      // or anything else the contract rejects is caught before the handler
      // does any work.
      try {
        await USDC.transferWithAuthorization.staticCall(
          authorization.from,
          authorization.to,
          authorization.value,
          authorization.validAfter,
          authorization.validBefore,
          authorization.nonce,
          signature.v, signature.r, signature.s
        );
      } catch (e) {
        fail(classifyChainError(e, 'simulate'), `${e.message} (simulation)`);
      }

      gate.payment = { authorization, signature, from: meta.from, nonce: meta.nonce, redemptionKey };
      gate.state = 'handler';
      return next();
    } catch (err) {
      if (err instanceof PaymentRejection) {
        if (err.reason === 'settlement_in_doubt') {
          // No challenge, no handler, no second broadcast.
          gate.state = 'done';
          releaseReservation();
          console.error(`x402 payment-signature error: ${err.message} [${err.reason}]`);
          logPayment(endpointPath, 0, meta.from, false, err.reason, err.txHash);
          res.locals.paymentMeta = {
            wallet_address: meta.from, nonce: meta.nonce, tx_hash: err.txHash,
            wallet_source: 'x402_eip3009', verified: false, price_usd: 0, rejection_reason: err.reason
          };
          return res.status(502).set('X-Payment-Error', err.reason).json({
            error: {
              code: 'SETTLEMENT_UNCONFIRMED',
              message: `This authorization was already submitted as ${err.txHash} and its outcome is unknown. Check the transaction on-chain before paying again.`
            },
            charged: 'unknown',
            tx_hash: err.txHash
          });
        }
        if (err.reason === 'server_misconfigured') {
          gate.state = 'done';
          console.error(`x402 payment-signature error: ${err.message} [${err.reason}]`);
          res.locals.paymentMeta = {
            wallet_address: meta.from || null, nonce: meta.nonce || null, tx_hash: null,
            wallet_source: 'x402_eip3009', verified: false, price_usd: 0, rejection_reason: err.reason
          };
          return res.status(503).set('X-Payment-Error', err.reason).json({
            error: { code: 'SERVICE_UNAVAILABLE', message: 'payment verification is not configured on this server' }
          });
        }
        return rejectPayment(err.reason, err.message, meta);
      }
      return rejectPayment('internal_error', err && err.message ? err.message : String(err), meta);
    }
  };
}

// ============================================
// FRED ENDPOINT
// ============================================

// ---- Pre-payment FRED series validation ------------------------------------
// Prevents charging buyers for invalid series ids: the guard runs BEFORE the
// 402 challenge, so garbage requests get a clean 400 and no money moves.
const seriesValidationCache = new Map(); // seriesId -> { valid, expires }
const SERIES_CACHE_TTL = { valid: 24 * 60 * 60 * 1000, invalid: 60 * 60 * 1000 };

async function isValidFredSeries(seriesId) {
  // FRED ids are uppercase alphanumerics/underscores (e.g. CPIAUCSL, DGS10)
  if (!seriesId || !/^[A-Z0-9_]{1,20}$/.test(seriesId)) return false;
  const hit = seriesValidationCache.get(seriesId);
  const now = Date.now();
  if (hit && hit.expires > now) return hit.valid;
  try {
    const resp = await fredLimit.run(() => axios.get('https://api.stlouisfed.org/fred/series', {
      params: { api_key: FRED_API_KEY, series_id: seriesId, file_type: 'json' },
      timeout: 5000
    }));
    const valid = resp.status === 200 && Array.isArray(resp.data.seriess) && resp.data.seriess.length > 0;
    // FRED marks third-party copyrighted series with the word "Copyright" in
    // the series notes (https://fred.stlouisfed.org/legal/). Those are not sold.
    const copyrighted = valid && /copyright/i.test(String(resp.data.seriess[0].notes || ''));
    seriesValidationCache.set(seriesId, { valid, copyrighted, expires: now + (valid ? SERIES_CACHE_TTL.valid : SERIES_CACHE_TTL.invalid) });
    return valid;
  } catch (err) {
    if (err.response && err.response.status === 400) {
      // FRED explicitly rejected the id -> definitively invalid
      seriesValidationCache.set(seriesId, { valid: false, expires: now + SERIES_CACHE_TTL.invalid });
      return false;
    }
    // FRED outage/rate-limit: fail CLOSED so we never charge a buyer for a
    // request we can't validate. Guard translates this into a 503 with
    // Retry-After so no payment attempt is made.
    const e = new Error('FRED unreachable at guard time');
    e.code = 'FRED_UNREACHABLE';
    throw e;
  }
}

async function fredSeriesGuard(req, res, next) {
  try {
    const raw = req.params.series_id || '';
    // Template placeholders ({series_id}, %7B...%7D, <id>) are crawler probes,
    // not buyer typos -> let them through to the 402 paywall untouched.
    if (/[%{}<>]/.test(raw)) return next();
    // Retired named routes and third-party copyrighted series are refused here,
    // before the 402, so nothing can be charged for them and FRED is not called.
    if (isRetiredFredSlug(raw)) {
      return res.status(400).json({
        error: {
          code: 'ROUTE_RETIRED',
          message: `/v1/fred/${raw.toLowerCase()} was retired and is no longer served. No payment was requested. The current catalog is at /meta.json`,
          series_id: raw.toLowerCase(),
          charged: false
        }
      });
    }
    if (isRestrictedSeries(raw)) {
      return res.status(400).json({
        error: {
          code: 'SERIES_NOT_LICENSED',
          message: `FRED series "${raw.toUpperCase()}" is third-party copyrighted and is not served by Mercury402. No payment was requested.`,
          series_id: raw.toUpperCase(),
          charged: false
        }
      });
    }
    req.params.series_id = raw.toUpperCase(); // FRED ids are case-insensitive upstream
    if (!(await isValidFredSeries(req.params.series_id))) {
      return res.status(400).json({
        error: {
          code: 'INVALID_SERIES',
          message: `Unknown FRED series "${req.params.series_id}". No payment was requested. Browse valid series ids at https://fred.stlouisfed.org/`,
          series_id: req.params.series_id,
          charged: false
        }
      });
    }
    const checked = seriesValidationCache.get(req.params.series_id);
    if (checked && checked.copyrighted) {
      return res.status(400).json({
        error: {
          code: 'SERIES_NOT_LICENSED',
          message: `FRED series "${req.params.series_id}" is third-party copyrighted and is not served by Mercury402. No payment was requested.`,
          series_id: req.params.series_id,
          charged: false
        }
      });
    }
    next();
  } catch (e) {
    if (e && e.code === 'FRED_UNREACHABLE') {
      res.set('Retry-After', '30');
      return res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Unable to validate series against FRED right now. Retry shortly.',
          series_id: req.params.series_id,
          charged: false
        }
      });
    }
    next(); // guard must never take down the revenue path
  }
}

async function fetchFredData(seriesId, params) {
  // Generate cache key
  const cacheKey = getCacheKey(`fred:${seriesId}`, params);
  
  // Check cache
  const cached = getCached(cacheKey);
  if (cached && !cached.stale) {
    // Fresh cache hit
    return { ...cached.data, _cacheAge: cached.age, _cacheHit: true };
  }
  
  // Cache miss - fetch from FRED
  cacheStats.misses++;
  
  const fredUrl = 'https://api.stlouisfed.org/fred/series/observations';
  const query = {
    api_key: FRED_API_KEY,
    series_id: seriesId,
    file_type: 'json',
    ...widenLatestQuery(params)
  };

  try {
    // Apply concurrency limit
    const response = await fredLimit.run(() => axios.get(fredUrl, { params: query }));
    
    // Latest-value requests skip FRED's "." rows (market holidays)
    const data = isLatestQuery(params) ? keepLatestReported(response.data) : response.data;

    // Cache successful response
    setCache(cacheKey, data, CACHE_TTL.FRED);
    
    return { ...data, _cacheAge: 0, _cacheHit: false };
  } catch (error) {
    // Graceful degradation: serve stale cache on error
    if ((error.response?.status === 429 || error.response?.status === 503) && cached) {
      console.warn(`FRED error ${error.response.status}, serving stale cache for ${seriesId}`);
      cacheStats.staleHits++;
      return { ...cached.data, _cacheAge: cached.age, _cacheHit: true, _stale: true };
    }
    throw error;
  }
}

function generateProvenance(data, seriesId, params) {
  const provenance = {
    source: 'Federal Reserve Economic Data (FRED)',
    source_url: `https://fred.stlouisfed.org/series/${seriesId}`,
    fetched_at: new Date().toISOString(),
    mercury_version: 'v1.0',
    deterministic: true
  };

  if (params.date) {
    provenance.requested_date = params.date;
  }
  if (params.observation_start && params.observation_end) {
    provenance.observation_start = params.observation_start;
    provenance.observation_end = params.observation_end;
  }

  // Generate signature if signing wallet is available
  if (signingWallet) {
    try {
      const canonical = JSON.stringify({
        series_id: seriesId,
        observations: data.observations,
        fetched_at: provenance.fetched_at
      });
      const messageHash = ethers.id(canonical);
      const signature = signingWallet.signMessageSync(ethers.getBytes(messageHash));
      provenance.signature = signature;
    } catch (e) {
      console.error('Signature generation failed:', e.message);
    }
  }

  return provenance;
}

// Named FRED endpoints (/v1/fred/cpi-core, /v1/fred/gdp, ...) are registered
// later by registerNewRoutes(). This generic route is registered first, so it
// must hand those slugs on with next('route') instead of shadowing them.
// Exact (lowercase) match only: /v1/fred/GDP stays a raw FRED id request.
const NAMED_FRED_SLUGS = new Set(
  Object.keys(require('./new-routes').FRED_SERIES).map((p) => p.slice('/v1/fred/'.length))
);
function skipNamedFredSeries(req, res, next) {
  if (NAMED_FRED_SLUGS.has(req.params.series_id)) return next('route');
  next();
}

// ---- FRED query shape and pricing ------------------------------------------
// Two tiers, matching the catalog / openapi: a single observation costs the
// base price; a multi-observation response (observation_start + observation_end,
// or limit > 1 on a latest-first query) costs 2x. `limit` is bounded to the
// openapi maximum of 1000 and is ignored when `date` or a range is given, which
// is how the handler has always treated it.
const FRED_MAX_LIMIT = 1000;

// Shape of a /v1/fred/:series_id request, decided once and used by the price
// function, the pre-payment guard and the handler so they cannot disagree.
function fredRequestShape(query) {
  const q = query || {};
  const hasRange = Boolean(q.observation_start && q.observation_end);
  const hasDate = Boolean(q.date);
  let limit = 1;
  let limitValid = true;
  if (q.limit !== undefined) {
    const raw = String(q.limit);
    limitValid = typeof q.limit === 'string' && /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= FRED_MAX_LIMIT;
    limit = limitValid ? Number(raw) : 1;
  }
  const multi = hasRange || (!hasDate && limit > 1);
  return { hasRange, hasDate, limit, limitValid, multi };
}

function fredPrice(req) {
  const basePrice = getPrice('/v1/fred/{series_id}');
  return fredRequestShape(req.query).multi ? basePrice * 2 : basePrice;
}

// Free 400 for a malformed `limit` or a non-string date parameter, before the
// 402 challenge: no payment is requested for a request the handler could not
// serve as priced.
const FRED_DATE_PARAMS = ['date', 'observation_start', 'observation_end'];
function fredQueryGuard(req, res, next) {
  // A repeated or bracketed date param (?date=a&date=b, ?date[x]=1) parses to
  // an array/object: never quote it.
  const q = req.query || {};
  const badDateParam = FRED_DATE_PARAMS.find((name) => q[name] !== undefined && typeof q[name] !== 'string');
  if (badDateParam) {
    return res.status(400).json({
      error: {
        code: 'INVALID_DATE_PARAM',
        message: `${badDateParam} must be a single YYYY-MM-DD value. No payment was requested.`,
        charged: false
      }
    });
  }
  const shape = fredRequestShape(req.query);
  if (!shape.limitValid) {
    return res.status(400).json({
      error: {
        code: 'INVALID_LIMIT',
        message: `limit must be an integer between 1 and ${FRED_MAX_LIMIT}. No payment was requested.`,
        charged: false
      }
    });
  }
  next();
}

// SECURITY (2026-04-20): pass a dynamic price resolver so range queries
// (observation_start + observation_end) are actually charged at 2× the
// single-point price. Previously the middleware charged the base price
// while the handler internally computed 2×, letting callers pay for 1
// observation and receive an unbounded window.
// SECURITY (2026-10-10): `limit` is now part of the same tier (limit > 1 is a
// multi-observation response, priced 2x) and bounded; previously it was
// forwarded to FRED unbounded at the single-point price.
app.get('/v1/fred/:series_id', skipNamedFredSeries, fredQueryGuard, fredSeriesGuard, require402Payment('/v1/fred/{series_id}', fredPrice), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'FRED API key not configured'
        }
      });
    }

    const { series_id } = req.params;
    const { date, observation_start, observation_end } = req.query;
    const shape = fredRequestShape(req.query);
    const price = fredPrice(req);

    // Build FRED API params
    const fredParams = {};
    if (date) {
      fredParams.observation_start = date;
      fredParams.observation_end = date;
    } else if (observation_start && observation_end) {
      fredParams.observation_start = observation_start;
      fredParams.observation_end = observation_end;
    } else {
      // Latest observation(s); shape.limit is validated (1..FRED_MAX_LIMIT)
      fredParams.sort_order = 'desc';
      fredParams.limit = shape.limit;
    }

    // Fetch from FRED (with caching)
    const fredData = await fetchFredData(series_id, fredParams);

    if (!fredData.observations || fredData.observations.length === 0) {
      return res.status(404).json({
        error: {
          code: 'NO_DATA_FOUND',
          message: `No observations found for series ${series_id}`,
          series_id
        }
      });
    }

    // Format response
    const responseData = {
      series_id: series_id,
      title: fredData.title || series_id,
      units: fredData.units || 'N/A',
      frequency: fredData.frequency || 'N/A',
      seasonal_adjustment: fredData.seasonal_adjustment || 'N/A',
      last_updated: fredData.last_updated || new Date().toISOString(),
      observation_count: fredData.observations.length,
      observations: fredData.observations.map(obs => ({
        date: obs.date,
        value: obs.value
      }))
    };

    const provenance = generateProvenance(responseData, series_id, { date, observation_start, observation_end });

    // Payment validation happens in middleware - only reached if payment valid
    res.setHeader('X-Mercury-Price', `$${price.toFixed(2)}`);
    
    // Add cache headers and mark for access log
    if (fredData._cacheHit) {
      res.setHeader('X-Data-Age', fredData._cacheAge.toString());
      if (fredData._stale) {
        res.setHeader('X-Cache-Status', 'stale');
      }
      res.locals.cacheHit = true;
    }
    
    res.json({
      data: responseData,
      provenance
    });

  } catch (error) {
    console.error('FRED endpoint error:', error.message);

    const upstreamStatus = error.response?.status;
    const series_id = req.params.series_id;
    const charged = res.locals.paymentMeta?.verified === true;

    // FRED returns 400 for unknown series ids (e.g. "CPI" instead of "CPIAUCSL").
    // If we reach here it means the pre-payment guard let it through (FRED was
    // unreachable at guard time and it failed open). Surface as 404 to the client.
    if (upstreamStatus === 404 || upstreamStatus === 400) {
      return res.status(404).json({
        error: {
          code: 'SERIES_NOT_FOUND',
          message: `Series '${series_id}' not found in FRED database`,
          series_id,
          charged
        }
      });
    }

    if (upstreamStatus === 429) {
      return res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'FRED API rate limit exceeded, try again in 60 seconds',
          retry_after: 60,
          charged
        }
      });
    }

    // Upstream FRED failure (5xx, timeout, network error) after payment was
    // verified. Return 502 so the client knows this was a gateway issue and
    // the paid resource is temporarily unavailable — not a bug in their request.
    // Constrained to axios-originating errors so bugs inside the handler still
    // surface as 500 INTERNAL_ERROR instead of being masked as gateway failures.
    const isUpstreamFailure =
      (upstreamStatus && upstreamStatus >= 500) ||
      (error.isAxiosError && !error.response) ||
      ['ECONNABORTED', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(error.code);

    if (isUpstreamFailure) {
      return res.status(502).json({
        error: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: `FRED upstream is currently unavailable. Please retry.`,
          series_id,
          upstream_status: upstreamStatus || null,
          upstream_error_code: error.code || null,
          charged
        }
      });
    }

    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: error.message,
        series_id,
        charged
      }
    });
  }
});

// ============================================
// TREASURY ENDPOINT (Hardened)
// ============================================

// ============================================
// TREASURY ENDPOINT (FRED-based implementation)
// ============================================

async function fetchTreasuryYieldCurve(date) {
  if (!FRED_API_KEY) {
    throw new Error('FRED_API_KEY not configured');
  }

  // Treasury rate series from FRED
  const seriesMap = {
    '1_MONTH': 'DGS1MO',
    '3_MONTH': 'DGS3MO',
    '6_MONTH': 'DGS6MO',
    '1_YEAR': 'DGS1',
    '2_YEAR': 'DGS2',
    '3_YEAR': 'DGS3',
    '5_YEAR': 'DGS5',
    '7_YEAR': 'DGS7',
    '10_YEAR': 'DGS10',
    '20_YEAR': 'DGS20',
    '30_YEAR': 'DGS30'
  };

  // Build params for FRED API
  const fredParams = {
    sort_order: 'desc',
    limit: 1
  };

  if (date) {
    fredParams.observation_start = date;
    fredParams.observation_end = date;
  }

  // Fetch all series in parallel
  const seriesIds = Object.values(seriesMap);
  const results = await Promise.all(
    seriesIds.map(id => fetchFredData(id, fredParams).catch(err => {
      console.error(`Failed to fetch ${id}:`, err.message);
      return { observations: [] };
    }))
  );

  // Map results back to yield curve format
  const rates = {};
  const recordDates = [];
  
  Object.entries(seriesMap).forEach(([label, seriesId], index) => {
    const result = results[index];
    if (result.observations && result.observations.length > 0) {
      const obs = result.observations[0];
      // FRED returns "." for missing values
      if (obs.value && obs.value !== '.') {
        rates[label] = parseFloat(obs.value);
        recordDates.push(obs.date);
      }
    }
  });

  // Sanity checks
  if (Object.keys(rates).length === 0) {
    throw new Error('No valid Treasury rate data available for requested date');
  }

  // Use most common date as record_date (should all be same for daily snapshot)
  const dateCounts = {};
  recordDates.forEach(d => dateCounts[d] = (dateCounts[d] || 0) + 1);
  const record_date = Object.keys(dateCounts).sort((a, b) => dateCounts[b] - dateCounts[a])[0];

  // Validate: all rates are numeric
  const invalidRates = Object.entries(rates).filter(([_, v]) => isNaN(v));
  if (invalidRates.length > 0) {
    throw new Error(`Invalid rate values: ${invalidRates.map(([k]) => k).join(', ')}`);
  }

  return {
    record_date: record_date || (date || new Date().toISOString().split('T')[0]),
    rates,
    source: 'FRED (Federal Reserve Economic Data)',
    series_fetched: Object.keys(rates).length,
    total_series: Object.keys(seriesMap).length
  };
}

function buildTreasuryProvenance(data, fetchedAt) {
  const provenance = {
    source: 'Federal Reserve Economic Data (FRED) - U.S. Treasury rates',
    source_url: 'https://fred.stlouisfed.org',
    fetched_at: fetchedAt,
    mercury_version: 'v1.0',
    deterministic: true,
    cache_until: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    series_coverage: `${data.series_fetched}/${data.total_series} maturities`,
    record_date: data.record_date
  };

  // Generate signature
  if (signingWallet) {
    try {
      const canonical = JSON.stringify({
        record_date: data.record_date,
        rates: data.rates,
        source: data.source
      });
      const messageHash = ethers.id(canonical);
      const signature = signingWallet.signMessageSync(ethers.getBytes(messageHash));
      provenance.signature = signature;
    } catch (e) {
      console.error('Treasury signature generation failed:', e.message);
    }
  }

  return provenance;
}

app.get('/v1/treasury/yield-curve/daily-snapshot', require402Payment('/v1/treasury/yield-curve/daily-snapshot', getPrice('/v1/treasury/yield-curve/daily-snapshot')), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'FRED API key not configured'
        }
      });
    }

    const { v, date } = req.query;

    // Fetch real treasury data from FRED
    const treasuryData = await fetchTreasuryYieldCurve(date);
    const fetchedAt = new Date().toISOString();

    // Sanity check: verify data quality
    if (treasuryData.series_fetched < 5) {
      console.warn(`Low series coverage: ${treasuryData.series_fetched}/11 series available`);
    }

    // Legacy format (v0.9) - just rates
    if (v === '0.9') {
      return res.json({
        record_date: treasuryData.record_date,
        rates: treasuryData.rates
      });
    }

    // New format with provenance (v1.0 default)
    const provenance = buildTreasuryProvenance(treasuryData, fetchedAt);

    res.setHeader('X-Mercury-Price', `$${getPrice('/v1/treasury/yield-curve/daily-snapshot').toFixed(2)}`);
    res.json({
      data: {
        record_date: treasuryData.record_date,
        rates: treasuryData.rates
      },
      provenance
    });

  } catch (error) {
    console.error('Treasury endpoint error:', error.message);
    
    if (error.message.includes('No valid Treasury rate data')) {
      return res.status(404).json({
        error: {
          code: 'NO_DATA_AVAILABLE',
          message: error.message,
          alternatives: ['/v1/fred/DGS10', '/v1/fred/DGS2', '/v1/fred/DGS30']
        }
      });
    }

    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: error.message
      }
    });
  }
});

// ============================================
// PREMIUM COMPOSITE ENDPOINTS
// ============================================

// A multi-series response with a missing value is never sold or cached: it
// answers 404, which is not charged. Returns true when it answered.
function refuseIncomplete(res, seriesIds, results) {
  const missing = seriesIds.filter((id, i) => !isReported((results[i].observations || [])[0]));
  if (missing.length === 0) return false;
  res.status(404).json({ error: { code: 'NO_DATA_FOUND', message: `No current data for ${missing.join(', ')}` } });
  return true;
}

// Economic Dashboard - GDP + CPI + Unemployment - $0.50
app.get('/v1/composite/economic-dashboard', require402Payment('/v1/composite/economic-dashboard', getPrice('/v1/composite/economic-dashboard')), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'FRED API key not configured' } });
    }

    const cacheKey = getCacheKey('composite:economic-dashboard', {});
    const cached = getCached(cacheKey);
    if (cached && !cached.stale) {
      const endpointPrice = getPrice('/v1/composite/economic-dashboard');
      const customerId = req.headers['x-customer-id'] || req.ip || 'anon';
      logPayment('/v1/composite/economic-dashboard', endpointPrice, customerId);
      const paymentMeta = res.locals.paymentMeta || {};
      if (paymentMeta.price_usd > 0) {
        emitToConvex('/v1/composite/economic-dashboard', endpointPrice, paymentMeta.wallet_address);
      }
      res.setHeader('X-Mercury-Price', `$${endpointPrice.toFixed(2)}`);
      res.setHeader('X-Data-Age', cached.age.toString());
      res.setHeader('X-Cache-Status', 'HIT');
      res.locals.cacheHit = true;
      return res.json(cached.data);
    }
    cacheStats.misses++;

    const series = ['GDP', 'CPIAUCSL', 'UNRATE'];
    const results = await Promise.all(series.map(id => fetchFredData(id, { sort_order: 'desc', limit: 1 })));
    if (refuseIncomplete(res, series, results)) return;

    const responseData = {
      dashboard: 'economic-overview',
      timestamp: new Date().toISOString(),
      indicators: [
        { series_id: 'GDP', title: 'Gross Domestic Product', value: results[0].observations[0]?.value, date: results[0].observations[0]?.date, units: results[0].units },
        { series_id: 'CPIAUCSL', title: 'Consumer Price Index', value: results[1].observations[0]?.value, date: results[1].observations[0]?.date, units: results[1].units },
        { series_id: 'UNRATE', title: 'Unemployment Rate', value: results[2].observations[0]?.value, date: results[2].observations[0]?.date, units: results[2].units }
      ]
    };

    const provenance = generateProvenance(responseData, 'composite/economic-dashboard', {});

    const endpointPrice = getPrice('/v1/composite/economic-dashboard');
    const customerId = req.headers['x-customer-id'] || req.ip || 'anon';
    logPayment('/v1/composite/economic-dashboard', endpointPrice, customerId);
    
    // Emit to Convex (fire-and-forget)
    const paymentMeta = res.locals.paymentMeta || {};
    if (paymentMeta.price_usd > 0) {
      emitToConvex('/v1/composite/economic-dashboard', endpointPrice, paymentMeta.wallet_address);
    }
    
    const payload = { data: responseData, provenance };
    setCache(cacheKey, payload, CACHE_TTL.COMPOSITE);
    res.setHeader('X-Mercury-Price', `$${endpointPrice.toFixed(2)}`);
    res.setHeader('X-Cache-Status', 'MISS');
    res.json(payload);

  } catch (error) {
    console.error('Economic dashboard error:', error.message);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: error.message } });
  }
});

// Inflation Tracker - CPI + PCE + Core CPI - $0.40
app.get('/v1/composite/inflation-tracker', require402Payment('/v1/composite/inflation-tracker', getPrice('/v1/composite/inflation-tracker')), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'FRED API key not configured' } });
    }

    const cacheKey = getCacheKey('composite:inflation-tracker', {});
    const cached = getCached(cacheKey);
    if (cached && !cached.stale) {
      const endpointPrice = getPrice('/v1/composite/inflation-tracker');
      const customerId = req.headers['x-customer-id'] || req.ip || 'anon';
      logPayment('/v1/composite/inflation-tracker', endpointPrice, customerId);
      const paymentMeta = res.locals.paymentMeta || {};
      if (paymentMeta.price_usd > 0) {
        emitToConvex('/v1/composite/inflation-tracker', endpointPrice, paymentMeta.wallet_address);
      }
      res.setHeader('X-Mercury-Price', `$${endpointPrice.toFixed(2)}`);
      res.setHeader('X-Data-Age', cached.age.toString());
      res.setHeader('X-Cache-Status', 'HIT');
      res.locals.cacheHit = true;
      return res.json(cached.data);
    }
    cacheStats.misses++;

    const series = ['CPIAUCSL', 'PCEPI', 'CPILFESL'];
    const results = await Promise.all(series.map(id => fetchFredData(id, { sort_order: 'desc', limit: 1 })));
    if (refuseIncomplete(res, series, results)) return;

    const responseData = {
      dashboard: 'inflation-tracker',
      timestamp: new Date().toISOString(),
      indicators: [
        { series_id: 'CPIAUCSL', title: 'Consumer Price Index (All Items)', value: results[0].observations[0]?.value, date: results[0].observations[0]?.date, units: results[0].units },
        { series_id: 'PCEPI', title: 'Personal Consumption Expenditures Price Index', value: results[1].observations[0]?.value, date: results[1].observations[0]?.date, units: results[1].units },
        { series_id: 'CPILFESL', title: 'Core CPI (Less Food & Energy)', value: results[2].observations[0]?.value, date: results[2].observations[0]?.date, units: results[2].units }
      ]
    };

    const provenance = generateProvenance(responseData, 'composite/inflation-tracker', {});

    const endpointPrice = getPrice('/v1/composite/inflation-tracker');
    const customerId = req.headers['x-customer-id'] || req.ip || 'anon';
    logPayment('/v1/composite/inflation-tracker', endpointPrice, customerId);
    
    // Emit to Convex (fire-and-forget)
    const paymentMeta = res.locals.paymentMeta || {};
    if (paymentMeta.price_usd > 0) {
      emitToConvex('/v1/composite/inflation-tracker', endpointPrice, paymentMeta.wallet_address);
    }
    
    const payload = { data: responseData, provenance };
    setCache(cacheKey, payload, CACHE_TTL.COMPOSITE);
    res.setHeader('X-Mercury-Price', `$${endpointPrice.toFixed(2)}`);
    res.setHeader('X-Cache-Status', 'MISS');
    res.json(payload);

  } catch (error) {
    console.error('Inflation tracker error:', error.message);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: error.message } });
  }
});

// Labor Market Health - Unemployment + Initial Claims + Nonfarm Payrolls - $0.40
app.get('/v1/composite/labor-market', require402Payment('/v1/composite/labor-market', getPrice('/v1/composite/labor-market')), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'FRED API key not configured' } });
    }

    const cacheKey = getCacheKey('composite:labor-market', {});
    const cached = getCached(cacheKey);
    if (cached && !cached.stale) {
      const endpointPrice = getPrice('/v1/composite/labor-market');
      const customerId = req.headers['x-customer-id'] || req.ip || 'anon';
      logPayment('/v1/composite/labor-market', endpointPrice, customerId);
      const paymentMeta = res.locals.paymentMeta || {};
      if (paymentMeta.price_usd > 0) {
        emitToConvex('/v1/composite/labor-market', endpointPrice, paymentMeta.wallet_address);
      }
      res.setHeader('X-Mercury-Price', `$${endpointPrice.toFixed(2)}`);
      res.setHeader('X-Data-Age', cached.age.toString());
      res.setHeader('X-Cache-Status', 'HIT');
      res.locals.cacheHit = true;
      return res.json(cached.data);
    }
    cacheStats.misses++;

    const series = ['UNRATE', 'ICSA', 'PAYEMS'];
    const results = await Promise.all(series.map(id => fetchFredData(id, { sort_order: 'desc', limit: 1 })));
    if (refuseIncomplete(res, series, results)) return;

    const responseData = {
      dashboard: 'labor-market',
      timestamp: new Date().toISOString(),
      indicators: [
        { series_id: 'UNRATE', title: 'Unemployment Rate', value: results[0].observations[0]?.value, date: results[0].observations[0]?.date, units: results[0].units },
        { series_id: 'ICSA', title: 'Initial Jobless Claims', value: results[1].observations[0]?.value, date: results[1].observations[0]?.date, units: results[1].units },
        { series_id: 'PAYEMS', title: 'Total Nonfarm Payrolls', value: results[2].observations[0]?.value, date: results[2].observations[0]?.date, units: results[2].units }
      ]
    };

    const provenance = generateProvenance(responseData, 'composite/labor-market', {});

    const endpointPrice = getPrice('/v1/composite/labor-market');
    const customerId = req.headers['x-customer-id'] || req.ip || 'anon';
    logPayment('/v1/composite/labor-market', endpointPrice, customerId);
    
    // Emit to Convex (fire-and-forget)
    const paymentMeta = res.locals.paymentMeta || {};
    if (paymentMeta.price_usd > 0) {
      emitToConvex('/v1/composite/labor-market', endpointPrice, paymentMeta.wallet_address);
    }
    
    const payload = { data: responseData, provenance };
    setCache(cacheKey, payload, CACHE_TTL.COMPOSITE);
    res.setHeader('X-Mercury-Price', `$${endpointPrice.toFixed(2)}`);
    res.setHeader('X-Cache-Status', 'MISS');
    res.json(payload);

  } catch (error) {
    console.error('Labor market error:', error.message);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: error.message } });
  }
});

// ============================================
// STUB ROUTES (UNDER CONSTRUCTION)
// ============================================

// Macro snapshot (all indicators in one call)
// ============================================
// MACRO SNAPSHOT — ALL MAJOR INDICATORS
// ============================================

app.get('/v1/macro/snapshot/all', require402Payment('/v1/macro/snapshot/all', getPrice('/v1/macro/snapshot/all')), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'FRED API key not configured' }
      });
    }

    const seriesConfig = [
      { id: 'GDP', key: 'gdp', label: 'GDP', unit: 'Billions of Dollars' },
      { id: 'UNRATE', key: 'unemployment_rate', label: 'Unemployment Rate', unit: 'Percent' },
      { id: 'CPIAUCSL', key: 'cpi', label: 'Consumer Price Index', unit: 'Index 1982-1984=100' },
      { id: 'FEDFUNDS', key: 'fed_funds_rate', label: 'Federal Funds Rate', unit: 'Percent' },
      { id: 'DGS10', key: 'yield_10y', label: '10-Year Treasury Yield', unit: 'Percent' },
      { id: 'DGS2', key: 'yield_2y', label: '2-Year Treasury Yield', unit: 'Percent' },
      { id: 'T10Y2Y', key: 'yield_spread_10y2y', label: '10Y-2Y Spread', unit: 'Percent' },
      { id: 'DTWEXBGS', key: 'dollar_index', label: 'Dollar Index', unit: 'Index' }
    ];

    // Generate cache key
    const cacheKey = getCacheKey('macro:snapshot:all', {});
    const cached = getCached(cacheKey);
    
    if (cached && !cached.stale) {
      res.setHeader('X-Data-Age', cached.age.toString());
      res.locals.cacheHit = true;
      return res.json(cached.data);
    }

    // Fetch all series in parallel (with caching)
    cacheStats.misses++;
    const results = await Promise.all(
      seriesConfig.map(s => 
        fetchFredData(s.id, { sort_order: 'desc', limit: 1 })
          .catch(err => {
            console.error(`Failed to fetch ${s.id}:`, err.message);
            return { observations: [] };
          })
      )
    );

    if (refuseIncomplete(res, seriesConfig.map(s => s.id), results)) return;

    const indicators = {};
    let snapshotDate = null;

    seriesConfig.forEach((series, idx) => {
      const result = results[idx];
      if (result.observations && result.observations.length > 0) {
        const obs = result.observations[0];
        if (obs.value && obs.value !== '.') {
          indicators[series.key] = {
            value: parseFloat(obs.value),
            date: obs.date,
            unit: series.unit
          };
          // Use most recent date as snapshot_date
          if (!snapshotDate || obs.date > snapshotDate) {
            snapshotDate = obs.date;
          }
        }
      }
    });

    if (Object.keys(indicators).length === 0) {
      return res.status(404).json({
        error: { code: 'NO_DATA', message: 'No indicators available' }
      });
    }

    const responseData = {
      snapshot_date: snapshotDate || new Date().toISOString().split('T')[0],
      source: 'FRED',
      indicators,
      deterministic: true
    };

    const provenance = generateProvenance(responseData, 'macro-snapshot', {});
    // 'macro-snapshot' is not a FRED series, so the per-series URL would 404
    provenance.source_url = 'https://fred.stlouisfed.org';
    
    const response = {
      data: responseData,
      provenance
    };

    // Cache for 6 hours
    setCache(cacheKey, response, CACHE_TTL.FRED);

    res.setHeader('X-Mercury-Price', `$${getPrice('/v1/macro/snapshot/all').toFixed(2)}`);
    res.json(response);

  } catch (error) {
    console.error('Macro snapshot error:', error.message);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch macro snapshot' }
    });
  }
});

// ============================================
// TREASURY YIELD CURVE — HISTORICAL
// ============================================

// SECURITY (2026-04-20): wrong-method GET no longer runs the payment
// middleware — previously a caller could be charged before the 405 was
// emitted. Method validation is free and must precede settlement.
app.get('/v1/treasury/yield-curve/historical', (req, res) => {
  return res.status(405).json({
    error: {
      code: 'METHOD_NOT_ALLOWED',
      message: 'Use POST for this endpoint'
    }
  });
});

// SECURITY (2026-04-20): preValidateTreasuryHistorical runs BEFORE
// require402Payment so a paid request with missing/invalid dates gets a free
// 400 before verify/settle — the caller's payment is never consumed.
// An unpaid request (no PAYMENT-SIGNATURE / X-PAYMENT / x402 bearer) skips
// validation and gets the 402 challenge, so x402 probes see a 402 here too.
app.post('/v1/treasury/yield-curve/historical', preValidateTreasuryHistorical, require402Payment('/v1/treasury/yield-curve/historical', getPrice('/v1/treasury/yield-curve/historical'), 'POST'), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'FRED API key not configured' }
      });
    }

    const { start_date, end_date } = req.body || {};

    // Generate cache key
    const cacheKey = getCacheKey('treasury:historical', { start_date, end_date });
    const cached = getCached(cacheKey);
    
    if (cached && !cached.stale) {
      res.setHeader('X-Data-Age', cached.age.toString());
      res.locals.cacheHit = true;
      return res.json(cached.data);
    }

    cacheStats.misses++;

    const seriesMap = {
      '1_MONTH': 'DGS1MO',
      '3_MONTH': 'DGS3MO',
      '6_MONTH': 'DGS6MO',
      '1_YEAR': 'DGS1',
      '2_YEAR': 'DGS2',
      '3_YEAR': 'DGS3',
      '5_YEAR': 'DGS5',
      '7_YEAR': 'DGS7',
      '10_YEAR': 'DGS10',
      '20_YEAR': 'DGS20',
      '30_YEAR': 'DGS30'
    };

    // Fetch all series for date range
    const seriesIds = Object.values(seriesMap);
    const results = await Promise.all(
      seriesIds.map(id => 
        fetchFredData(id, { observation_start: start_date, observation_end: end_date })
          .catch(err => {
            console.error(`Failed to fetch ${id}:`, err.message);
            return { observations: [] };
          })
      )
    );

    // Build daily snapshots
    const snapshotsByDate = {};

    Object.entries(seriesMap).forEach(([label, seriesId], index) => {
      const result = results[index];
      if (result.observations) {
        result.observations.forEach(obs => {
          if (obs.value && obs.value !== '.') {
            if (!snapshotsByDate[obs.date]) {
              snapshotsByDate[obs.date] = { record_date: obs.date, rates: {} };
            }
            snapshotsByDate[obs.date].rates[label] = parseFloat(obs.value);
          }
        });
      }
    });

    const snapshots = Object.values(snapshotsByDate).sort((a, b) => 
      a.record_date.localeCompare(b.record_date)
    );

    if (snapshots.length === 0) {
      return res.status(404).json({
        error: { code: 'NO_DATA', message: 'No yield curve data available for date range' }
      });
    }

    const responseData = {
      start_date,
      end_date,
      source: 'FRED (Federal Reserve Economic Data)',
      snapshots
    };

    const provenance = generateProvenance(responseData, 'treasury-historical', { start_date, end_date });

    const response = {
      data: responseData,
      provenance
    };

    // Cache for 6 hours
    setCache(cacheKey, response, CACHE_TTL.TREASURY);

    res.setHeader('X-Mercury-Price', `$${getPrice('/v1/treasury/yield-curve/historical').toFixed(2)}`);
    res.json(response);

  } catch (error) {
    console.error('Treasury historical error:', error.message);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch treasury historical data' }
    });
  }
});

// ============================================
// TREASURY AUCTION RESULTS — RECENT
// ============================================

app.get('/v1/treasury/auction-results/recent', require402Payment('/v1/treasury/auction-results/recent', getPrice('/v1/treasury/auction-results/recent')), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'FRED API key not configured' }
      });
    }

    // Generate cache key
    const cacheKey = getCacheKey('treasury:auction:recent', {});
    const cached = getCached(cacheKey);
    
    if (cached && !cached.stale) {
      res.setHeader('X-Data-Age', cached.age.toString());
      res.locals.cacheHit = true;
      return res.json(cached.data);
    }

    cacheStats.misses++;

    // Use HQM (High Quality Market Corporate Bond) yields as proxy
    const seriesConfig = [
      { id: 'HQMCB1YR', label: '1-Year', maturity: '1Y' },
      { id: 'HQMCB5YR', label: '5-Year', maturity: '5Y' },
      { id: 'HQMCB10YR', label: '10-Year', maturity: '10Y' },
      { id: 'HQMCB20YR', label: '20-Year', maturity: '20Y' },
      { id: 'HQMCB30YR', label: '30-Year', maturity: '30Y' }
    ];

    // Fetch last 10 observations for each series
    const results = await Promise.all(
      seriesConfig.map(s => 
        fetchFredData(s.id, { sort_order: 'desc', limit: 10 })
          .catch(err => {
            console.error(`Failed to fetch ${s.id}:`, err.message);
            return { observations: [] };
          })
      )
    );

    const auctions = [];

    seriesConfig.forEach((series, idx) => {
      const result = results[idx];
      if (result.observations && result.observations.length > 0) {
        const observations = result.observations
          .filter(obs => obs.value && obs.value !== '.')
          .map(obs => ({
            date: obs.date,
            yield: parseFloat(obs.value),
            maturity: series.maturity
          }));
        
        auctions.push({
          maturity: series.maturity,
          label: series.label,
          recent_yields: observations
        });
      }
    });

    if (auctions.length === 0) {
      return res.status(404).json({
        error: { code: 'NO_DATA', message: 'No auction data available' }
      });
    }

    const responseData = {
      source: 'FRED/HQM',
      note: 'Corporate bond yield proxy (High Quality Market rates)',
      auctions
    };

    const provenance = generateProvenance(responseData, 'treasury-auctions', {});

    const response = {
      data: responseData,
      provenance
    };

    // Cache for 6 hours
    setCache(cacheKey, response, CACHE_TTL.TREASURY);

    res.setHeader('X-Mercury-Price', `$${getPrice('/v1/treasury/auction-results/recent').toFixed(2)}`);
    res.json(response);

  } catch (error) {
    console.error('Treasury auction error:', error.message);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch auction data' }
    });
  }
});

// ============================================
// TREASURY TIPS RATES — CURRENT
// ============================================

app.get('/v1/treasury/tips-rates/current', require402Payment('/v1/treasury/tips-rates/current', getPrice('/v1/treasury/tips-rates/current')), async (req, res) => {
  try {
    if (!FRED_API_KEY) {
      return res.status(503).json({
        error: { code: 'SERVICE_UNAVAILABLE', message: 'FRED API key not configured' }
      });
    }

    // Generate cache key
    const cacheKey = getCacheKey('treasury:tips:current', {});
    const cached = getCached(cacheKey);
    
    if (cached && !cached.stale) {
      res.setHeader('X-Data-Age', cached.age.toString());
      res.locals.cacheHit = true;
      return res.json(cached.data);
    }

    cacheStats.misses++;

    // TIPS series from FRED
    const seriesMap = {
      '5_YEAR': 'DFII5',
      '7_YEAR': 'DFII7',
      '10_YEAR': 'DFII10',
      '20_YEAR': 'DFII20',
      '30_YEAR': 'DFII30'
    };

    // Fetch current rates (latest observation)
    const seriesIds = Object.values(seriesMap);
    const results = await Promise.all(
      seriesIds.map(id => 
        fetchFredData(id, { sort_order: 'desc', limit: 1 })
          .catch(err => {
            console.error(`Failed to fetch ${id}:`, err.message);
            return { observations: [] };
          })
      )
    );

    const rates = {};
    let recordDate = null;

    Object.entries(seriesMap).forEach(([label, seriesId], index) => {
      const result = results[index];
      if (result.observations && result.observations.length > 0) {
        const obs = result.observations[0];
        if (obs.value && obs.value !== '.') {
          rates[label] = parseFloat(obs.value);
          if (!recordDate || obs.date > recordDate) {
            recordDate = obs.date;
          }
        }
      }
    });

    if (Object.keys(rates).length === 0) {
      return res.status(404).json({
        error: { code: 'NO_DATA', message: 'No TIPS rates available' }
      });
    }

    const responseData = {
      record_date: recordDate || new Date().toISOString().split('T')[0],
      rates,
      source: 'FRED (Federal Reserve Economic Data)',
      note: 'Treasury Inflation-Protected Securities (TIPS) yields'
    };

    const provenance = generateProvenance(responseData, 'treasury-tips', {});

    const response = {
      data: responseData,
      provenance
    };

    // Cache for 6 hours
    setCache(cacheKey, response, CACHE_TTL.TREASURY);

    res.setHeader('X-Mercury-Price', `$${getPrice('/v1/treasury/tips-rates/current').toFixed(2)}`);
    res.json(response);

  } catch (error) {
    console.error('Treasury TIPS error:', error.message);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to fetch TIPS rates' }
    });
  }
});

// ============================================
// FRED EXPANSION — Named series, forex, spreads, breakeven, bundle, recession
// ============================================

const { registerNewRoutes, FRED_SERIES, FOREX_SERIES, SPREAD_ENDPOINTS, BREAKEVEN_ENDPOINTS, BUNDLE_SERIES, buildEndpointMeta } = require('./new-routes');
const NEW_ENDPOINT_META = registerNewRoutes(app, {
  require402Payment,
  getPrice,
  fetchFredData,
  generateProvenance,
  getCacheKey,
  getCached,
  setCache,
  CACHE_TTL,
  cacheStats
});

// ============================================
// AI ROUTES (2026-08-22)
// ============================================
const { registerAiRoutes } = require("./ai-routes");
const AI_ENDPOINT_META = registerAiRoutes(app, {
  require402Payment,
  getPrice,
  fetchFredData,
  generateProvenance,
  getCacheKey,
  getCached,
  setCache,
  CACHE_TTL,
  FRED_SERIES
});
Object.assign(NEW_ENDPOINT_META, AI_ENDPOINT_META);

// ============================================
// DISCOVERY & HEALTH
// ============================================

app.get('/.well-known/x402', (req, res) => {
  const { PRICING } = require('./pricing');
  
  // Build accepts array — one entry per endpoint for correct per-resource price display
  // Static descriptions for original endpoints (shared with src/catalog.js so the
  // manifest and the descriptors cannot disagree), dynamic from NEW_ENDPOINT_META
  // for the expansion routes.
  const { BASE_DESCRIPTIONS } = require('./catalog');
  // Merge with expansion endpoints
  const ENDPOINT_DESCRIPTIONS = { ...BASE_DESCRIPTIONS };
  for (const [path, meta] of Object.entries(NEW_ENDPOINT_META)) {
    ENDPOINT_DESCRIPTIONS[path] = meta.desc;
  }

  const accepts = Object.entries(PRICING)
    .filter(([endpoint]) => endpoint !== 'default')
    .sort((a, b) => parseFloat(a[1]) - parseFloat(b[1]))
    .map(([endpoint, price]) => {
      // Determine HTTP method: POST for Historical, GET for everything else
      const meta = NEW_ENDPOINT_META[endpoint];
      const method = endpoint === '/v1/treasury/yield-curve/historical' ? 'POST' : (meta ? meta.method : 'GET');
      return {
        scheme: 'exact',
        method: method, // x402scan reads this for HTTP method
        network: 'eip155:8453', // Base mainnet
        amount: String(Math.floor(parseFloat(price) * 1000000)), // Convert to USDC units (6 decimals)
        payTo: MERCHANT_WALLET,
        maxTimeoutSeconds: 120,
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC on Base
        extra: {
          name: ENDPOINT_DESCRIPTIONS[endpoint] || endpoint,
          path: endpoint,
          method: method,
          price_usd: price
        },
        // Bazaar discovery metadata — required by x402scan/Bazaar validators
        ...(bazaarForEndpoint(endpoint, method) ? { extensions: { bazaar: bazaarForEndpoint(endpoint, method) } } : {})
      };
    });
  
  // Build resources array for x402scan v1 compatibility
  const BASE_URL = 'https://api.mercury402.com';
  const resources = Object.keys(PRICING)
    .filter(endpoint => endpoint !== 'default')
    .sort((a, b) => parseFloat(PRICING[a]) - parseFloat(PRICING[b]))
    .map(endpoint => {
      // Use concrete URL for FRED endpoint (x402scan may skip path params)
      if (endpoint === '/v1/fred/{series_id}') {
        return `${BASE_URL}/v1/fred/UNRATE`;
      }
      return `${BASE_URL}${endpoint}`;
    });
  
  res.json({
    x402Version: 2,
    accepts: accepts,
    resources: resources, // v1 compatibility for x402scan
    extensions: {
      bazaar: {
        info: {
          input: {
            example: 'No input parameters required; query string optional',
            properties: {
              limit: {
                type: 'integer',
                description: 'Number of observations to return, 1-1000 (FRED only; limit > 1 costs 2x)'
              },
              observation_start: {
                type: 'string',
                description: 'Start date for observation range YYYY-MM-DD (FRED only)'
              },
              observation_end: {
                type: 'string',
                description: 'End date for observation range YYYY-MM-DD (FRED only)'
              }
            }
          },
          output: {
            example: {
              data: {
                series_id: 'UNRATE',
                observations: [
                  { date: '2026-01-01', value: '4.3' }
                ]
              },
              provenance: {
                source: 'Federal Reserve Economic Data (FRED)',
                source_url: 'https://fred.stlouisfed.org/series/UNRATE',
                fetched_at: '2026-02-18T15:43:29.335Z',
                signature: '0x...'
              }
            }
          }
        },
        schema: {
          type: 'object',
          properties: {
            data: {
              type: 'object',
              properties: {
                series_id: { type: 'string' },
                observations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      date: { type: 'string' },
                      value: { type: 'string' }
                    }
                  }
                }
              }
            },
            provenance: {
              type: 'object',
              properties: {
                source: { type: 'string' },
                source_url: { type: 'string' },
                fetched_at: { type: 'string' },
                signature: { type: 'string' }
              }
            }
          }
        }
      },
      repository: {
        url: "https://github.com/dudman1/mercury402",
        type: "git"
      }
    }
  });
});

// ============================================
// AgentCash v1-compatible manifest
// ============================================

app.get('/.well-known/x402-agentcash', (req, res) => {
  const { PRICING } = require('./pricing');
  
  // Build resources array (v1 format) — flat list of full URLs
  const BASE_URL = 'https://api.mercury402.com';
  const resources = Object.keys(PRICING)
    .filter(endpoint => endpoint !== 'default')
    .sort((a, b) => parseFloat(PRICING[a]) - parseFloat(PRICING[b]))
    .map(endpoint => {
      // Replace template path with literal example for FRED endpoint
      if (endpoint === '/v1/fred/{series_id}') {
        return `${BASE_URL}/v1/fred/UNRATE`;
      }
      return `${BASE_URL}${endpoint}`;
    });
  
  res.json({
    version: 1,
    resources: resources,
    mppResources: resources, // All endpoints require payment
    description: "Deterministic financial data (FRED, Treasury rates, macro indicators) with cryptographic provenance via x402 micropayments on Base.",
    instructions: `# Mercury402 API - Agent Usage Guide

## Overview

Mercury402 provides deterministic financial data via x402 micropayments (USDC on Base). All endpoints require payment via HTTP 402 + x402 protocol.

## Authentication

No API keys required. Payment flow:
1. Call endpoint without auth → receive 402 with Payment-Required header
2. Use an x402-compatible client to build a signed payment payload
3. Retry with payment-signature → receive 200 + data

## Base URL

https://api.mercury402.com

All endpoints are relative to this base URL.

## Agent Workflow

1. Use \`mcp__agentcash__discover_api_endpoints("https://api.mercury402.com")\` to see available endpoints and pricing.
2. For POST/PUT/PATCH endpoints, call \`mcp__agentcash__check_endpoint_schema\` to confirm request schema before first fetch.
3. Execute with \`mcp__agentcash__fetch(url, method="GET")\`.

AgentCash handles x402 payment automatically. Payments settle on success only (non-2xx responses don't cost anything).

## Available Endpoints

### GET /v1/fred/{series_id}
**Price:** $0.01
**Description:** Fetch any FRED economic series by ID — accepts any valid FRED series_id as path parameter (800k+ series available)
**Common series_id examples:**
- UNRATE — Unemployment Rate
- DGS10 — 10-Year Treasury Constant Maturity Rate
- CPIAUCSL — Consumer Price Index for All Urban Consumers
- GDP — Gross Domestic Product
- FEDFUNDS — Federal Funds Effective Rate
- DGS2 — 2-Year Treasury Constant Maturity Rate

**Named endpoints:** CPI, PCE, unemployment-rate, nonfarm-payrolls, fed-funds-rate, housing-starts, m2-money-stock, retail-sales, trade-balance, and 33 more. See /v1/fred/{series_id} in API discovery.

**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/fred/UNRATE", method="GET")\`
**Response:** JSON with series data, observations, and cryptographic signature

### GET /v1/treasury/auction-results/recent
**Price:** $0.01
**Description:** High Quality Market (HQM) corporate bond yields by maturity, 1 to 30 years. A proxy, not Treasury auction results
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/treasury/auction-results/recent", method="GET")\`

### GET /v1/treasury/tips-rates/current
**Price:** $0.01
**Description:** Current TIPS rates (5, 7, 10, 20, 30-year)
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/treasury/tips-rates/current", method="GET")\`

### GET /v1/treasury/yield-curve/daily-snapshot
**Price:** $0.01
**Description:** U.S. Treasury yield curve snapshot (11 maturities, FRED-sourced)
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/treasury/yield-curve/daily-snapshot", method="GET")\`
**Response:** Yields for 1M, 3M, 6M, 1Y, 2Y, 3Y, 5Y, 7Y, 10Y, 20Y, 30Y

### POST /v1/treasury/yield-curve/historical
**Price:** $0.01
**Description:** Historical yield curve data (max 90-day range)
**JSON body:** \`start_date\` (YYYY-MM-DD), \`end_date\` (YYYY-MM-DD)
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/treasury/yield-curve/historical", method="POST", body={"start_date":"2026-01-01","end_date":"2026-03-01"})\`

### GET /v1/macro/snapshot/all
**Price:** $0.01
**Description:** Complete macro snapshot (GDP, CPI, UNRATE, fed funds, yields, dollar index)
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/macro/snapshot/all", method="GET")\`
**Response:** Multi-series bundle with provenance

### GET /v1/composite/inflation-tracker
**Price:** $0.40
**Description:** Inflation metrics bundle (CPI, PCE, Core CPI)
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/composite/inflation-tracker", method="GET")\`

### GET /v1/composite/labor-market
**Price:** $0.40
**Description:** Labor market health (Unemployment, Jobless Claims, Nonfarm Payrolls)
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/composite/labor-market", method="GET")\`

### GET /v1/composite/economic-dashboard
**Price:** $0.50
**Description:** Economic overview (GDP, CPI, Unemployment in one call)
**Example:** \`mcp__agentcash__fetch("https://api.mercury402.com/v1/composite/economic-dashboard", method="GET")\`

## Data Provenance

All responses include cryptographic signatures for data verification:
- \`provenance.source\` — Data source (e.g., "Federal Reserve Economic Data (FRED)")
- \`provenance.source_url\` — Original data URL
- \`provenance.fetched_at\` — ISO 8601 timestamp
- \`provenance.signature\` — ECDSA signature over response data

## Response Format

All endpoints return JSON:
\`\`\`json
{
  "data": { /* endpoint-specific data */ },
  "provenance": {
    "source": "Federal Reserve Economic Data (FRED)",
    "source_url": "https://fred.stlouisfed.org/series/UNRATE",
    "fetched_at": "2026-03-11T18:53:00.000Z",
    "signature": "0x..."
  }
}
\`\`\`

## Error Handling

- **400 Bad Request** — Invalid parameters (e.g., missing series_id, invalid date range)
- **402 Payment Required** — Initial request; includes x402 payment challenge
- **404 Not Found** — Endpoint or series doesn't exist
- **500 Internal Server Error** — Server error (payment not settled)

Payments settle on success (2xx) only. Failed requests don't cost anything.

## Pricing Summary

| Endpoint | Price |
|----------|-------|
| FRED series (named + {series_id}) | $0.01 |
| Forex cross-rates (EUR/USD, GBP/USD, USD/JPY, USD/CNY) | $0.01 |
| Yield curve spreads (10Y-2Y, 10Y-3M, 5Y-2Y, etc.) | $0.01 |
| Breakeven inflation (2Y, 5Y, 10Y, 5Y5Y) | $0.01 |
| Treasury endpoints (yield curve, auctions, TIPS) | $0.01 |
| /v1/macro/bundle | $0.10 |
| /v1/macro/recession-probability | $0.10 |
| /v1/macro/snapshot/all | $0.01 |
| /v1/composite/inflation-tracker | $0.40 |
| /v1/composite/labor-market | $0.40 |
| /v1/composite/economic-dashboard | $0.50 |

**Total: 68 endpoints** (61 standard at $0.01, 2 premium at $0.10, 2 AI at $0.10–$0.15, 3 composite at $0.40–$0.50)

## Use Cases

- **Economic research:** Access 800k+ FRED series (GDP, inflation, employment, etc.)
- **Fixed income analysis:** Real-time Treasury yield curves and TIPS rates
- **Macro dashboards:** Bundle multiple indicators in single calls
- **Automated trading:** Deterministic data with cryptographic proof
- **Agent-to-agent payments:** No API keys, pay-per-call via USDC

## Network

- **Blockchain:** Base (eip155:8453)
- **Currency:** USDC (0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913)
- **Merchant wallet:** 0xF8d59270cBC746a7593D25b6569812eF1681C6D2

## Documentation

- Swagger UI: https://api.mercury402.com/docs
- GitHub: https://github.com/dudman1/mercury402
- x402scan: https://x402scan.com/server/mercury402
`
  });
});

// ---- Facilitator wallet ETH balance monitoring -----------------------------
// Cached because /metrics is polled frequently; refreshed on a 5-minute timer
// so a scrape never hits the RPC. On startup we log once + WARN if below the
// 0.0005 ETH threshold. On RPC failure we return null (no throw).

// Track in-flight settlements for graceful SIGTERM drain.
// Each entry is the settlement promise — the SIGTERM handler awaits them.
const inFlightSettlements = new Set();

let facilitatorEthCache = { balance: null, low: null, ts: 0 };
const FACILITATOR_ETH_LOW_THRESHOLD = 0.0005;

async function refreshFacilitatorEthBalance() {
  if (!signingWallet) return;
  try {
    const provider = sharedProvider || new ethers.JsonRpcProvider(
      process.env.BASE_RPC_URL,
      { chainId: parseInt(process.env.CHAIN_ID || '8453'), name: 'base' },
      { staticNetwork: true }
    );
    const balanceWei = await provider.getBalance(signingWallet.address);
    const balanceEth = parseFloat(ethers.formatEther(balanceWei));
    facilitatorEthCache = {
      balance: balanceEth.toFixed(6),
      low: balanceEth < FACILITATOR_ETH_LOW_THRESHOLD,
      ts: Date.now()
    };
  } catch (e) {
    console.error('Facilitator ETH balance check failed:', e.message);
    facilitatorEthCache = { balance: null, low: null, ts: Date.now() };
  }
}

// Aggregate metrics from access log
function getMetricsFromLog() {
  try {
    if (!fs.existsSync(ACCESS_LOG)) {
      return {
        total_revenue_usd: 0,
        total_calls: 0,
        unique_buyers: 0,
        calls_last_24h: 0,
        revenue_last_24h_usd: 0,
        top_endpoints: [],
        verified_payment_rate_pct: 0
      };
    }

    const logData = fs.readFileSync(ACCESS_LOG, 'utf8');
    const lines = logData.trim().split('\n').filter(l => l);
    
    if (lines.length === 0) {
      return {
        total_revenue_usd: 0,
        total_calls: 0,
        unique_buyers: 0,
        calls_last_24h: 0,
        revenue_last_24h_usd: 0,
        top_endpoints: [],
        verified_payment_rate_pct: 0
      };
    }

    const entries = lines.map(line => {
      try {
        return JSON.parse(line);
      } catch (e) {
        return null;
      }
    }).filter(e => e !== null);

    const now = Date.now();
    const last24h = now - (24 * 60 * 60 * 1000);

    // Totals (raw — includes unauthenticated 402 probes)
    const total_revenue_usd = entries.reduce((sum, e) => sum + (e.price_usd || 0), 0);
    const total_calls = entries.length;

    // Breakdown: separate real paid traffic from bot probes so revenue-vs-noise
    // is visible at a glance. A "paid" call is one where the payment middleware
    // set verified: true — meaning USDC transfer to the merchant was confirmed
    // on-chain. Everything else with status 402 is an unauthenticated probe.
    const paid_calls = entries.filter(e => e.verified === true).length;
    const paid_success_200 = entries.filter(e => e.verified === true && e.status === 200).length;
    const paid_error_4xx = entries.filter(e => e.verified === true && e.status >= 400 && e.status < 500).length;
    const paid_error_5xx = entries.filter(e => e.verified === true && e.status >= 500 && e.status < 600).length;
    const unauthenticated_402 = entries.filter(e => e.status === 402).length;

    // Revenue is only counted on verified paid calls. price_usd is 0 for 402s
    // already, but be explicit so the number isn't sensitive to future logging
    // changes.
    const revenue_usd = entries
      .filter(e => e.verified === true)
      .reduce((sum, e) => sum + (e.price_usd || 0), 0);

    // Unique buyers (non-null wallet addresses)
    const uniqueWallets = new Set(
      entries.filter(e => e.wallet_address).map(e => e.wallet_address)
    );
    const unique_buyers = uniqueWallets.size;

    // Last 24h (raw + paid breakdown)
    const recent = entries.filter(e => e.timestamp >= last24h);
    const calls_last_24h = recent.length;
    const revenue_last_24h_usd = recent.reduce((sum, e) => sum + (e.price_usd || 0), 0);
    const paid_calls_last_24h = recent.filter(e => e.verified === true).length;
    const unauthenticated_402_last_24h = recent.filter(e => e.status === 402).length;

    // Top endpoints
    const endpointStats = {};
    entries.forEach(e => {
      if (!endpointStats[e.endpoint]) {
        endpointStats[e.endpoint] = { calls: 0, revenue_usd: 0 };
      }
      endpointStats[e.endpoint].calls++;
      endpointStats[e.endpoint].revenue_usd += (e.price_usd || 0);
    });

    const top_endpoints = Object.entries(endpointStats)
      .map(([endpoint, stats]) => ({
        endpoint,
        calls: stats.calls,
        revenue_usd: parseFloat(stats.revenue_usd.toFixed(2))
      }))
      .sort((a, b) => b.revenue_usd - a.revenue_usd)
      .slice(0, 10);

    // Verified payment rate
    const verifiedCount = entries.filter(e => e.verified === true).length;
    const verified_payment_rate_pct = total_calls > 0 
      ? parseFloat(((verifiedCount / total_calls) * 100).toFixed(1))
      : 0;

    // Wallet tracking
    const unique_wallets = uniqueWallets.size; // Same as unique_buyers, renamed for clarity
    
    // Bridge verification rate (payments with wallet_source indicating verification)
    const bridgeVerifiedSources = ['bridge_verified', 'rpc_verified'];
    const bridgeVerifiedCount = entries.filter(e => 
      e.wallet_source && bridgeVerifiedSources.includes(e.wallet_source)
    ).length;
    const bridge_verified_pct = total_calls > 0
      ? parseFloat(((bridgeVerifiedCount / total_calls) * 100).toFixed(1))
      : 0;
    
    // Wallet source breakdown
    const walletSourceCounts = {};
    entries.forEach(e => {
      const source = e.wallet_source || 'none';
      walletSourceCounts[source] = (walletSourceCounts[source] || 0) + 1;
    });

    return {
      total_revenue_usd: parseFloat(total_revenue_usd.toFixed(2)),
      total_calls, // includes 402 rejections; kept for backward compat
      // Breakdown of total_calls into real paid traffic vs. unauthenticated probes.
      paid_calls,
      paid_success_200,
      paid_error_4xx,
      paid_error_5xx,
      unauthenticated_402,
      revenue_usd: parseFloat(revenue_usd.toFixed(2)),
      unique_buyers, // Legacy field (IP-based from old implementation)
      unique_wallets, // New field (wallet_address-based)
      calls_last_24h,
      paid_calls_last_24h,
      unauthenticated_402_last_24h,
      revenue_last_24h_usd: parseFloat(revenue_last_24h_usd.toFixed(2)),
      top_endpoints,
      verified_payment_rate_pct,
      bridge_verified_pct,
      wallet_source_breakdown: walletSourceCounts,
      facilitator_eth_balance: facilitatorEthCache.balance,
      facilitator_eth_low: facilitatorEthCache.low
    };
  } catch (e) {
    console.error('Failed to read metrics from log:', e.message);
    return {
      total_revenue_usd: 0,
      total_calls: 0,
      unique_buyers: 0,
      calls_last_24h: 0,
      revenue_last_24h_usd: 0,
      top_endpoints: [],
      verified_payment_rate_pct: 0,
      facilitator_eth_balance: facilitatorEthCache.balance,
      facilitator_eth_low: facilitatorEthCache.low,
      error: e.message
    };
  }
}

// GET /metrics — live revenue and usage statistics
// /metrics rate limiting + caching
const metricsRateLimit = new Map(); // IP -> [timestamps]
const METRICS_RATE_LIMIT = 60; // Max 60 requests per minute
const METRICS_RATE_WINDOW = 60 * 1000; // 1 minute in ms
const METRICS_CACHE_TTL = 60 * 1000; // 1 minute cache
let metricsCached = null;
let metricsCachedAt = 0;

app.get('/metrics', (req, res) => {
  const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
  const now = Date.now();
  
  // Rate limiting (60 req/min per IP)
  if (!metricsRateLimit.has(clientIP)) {
    metricsRateLimit.set(clientIP, []);
  }
  
  const timestamps = metricsRateLimit.get(clientIP);
  // Remove timestamps older than 1 minute
  const recentTimestamps = timestamps.filter(ts => now - ts < METRICS_RATE_WINDOW);
  
  if (recentTimestamps.length >= METRICS_RATE_LIMIT) {
    return res.status(429).json({
      error: 'rate_limited',
      retry_after_seconds: 60
    });
  }
  
  // Record this request
  recentTimestamps.push(now);
  metricsRateLimit.set(clientIP, recentTimestamps);
  
  // Check cache (refresh every 60 seconds)
  if (metricsCached && (now - metricsCachedAt) < METRICS_CACHE_TTL) {
    return res.json(metricsCached);
  }
  
  // Recompute metrics
  const metrics = getMetricsFromLog();
  const cacheMetrics = getCacheMetrics();
  
  const result = {
    ...metrics,
    ...cacheMetrics
  };
  
  // Update cache
  metricsCached = result;
  metricsCachedAt = now;
  
  res.json(result);
});

// Serve payment instructions page
app.get('/pay', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/pay.html'));
});

// Provider connectivity cache for /health — 30s TTL, in-flight promise dedup.
// sharedProvider is populated on merge with provider-hardening branch;
// standalone, it stays null and the fallback path is always taken.
let providerStatusCache = { status: 'unknown', ts: 0 };
let inFlightCheck = null;

async function getProviderStatus() {
  const now = Date.now();
  if (now - providerStatusCache.ts <= 30000) return providerStatusCache.status;
  if (inFlightCheck) return await inFlightCheck;  // join the in-flight probe

  inFlightCheck = (async () => {
    let timer;
    let throwawayProvider = null;
    try {
      const provider = sharedProvider || (throwawayProvider = new ethers.JsonRpcProvider(
        process.env.BASE_RPC_URL,
        { chainId: parseInt(process.env.CHAIN_ID || '8453'), name: 'base' },
        { staticNetwork: true }
      ));
      await Promise.race([
        provider.getBlockNumber(),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('RPC_TIMEOUT')), 5000); })
      ]);
      providerStatusCache = {
        status: sharedProvider ? 'connected' : 'fallback',
        ts: Date.now()
      };
    } catch {
      providerStatusCache = { status: 'degraded', ts: Date.now() };
    } finally {
      inFlightCheck = null;
      if (timer) clearTimeout(timer);
      if (throwawayProvider) throwawayProvider.destroy();
    }
    return providerStatusCache.status;
  })();

  return await inFlightCheck;
}

app.get('/health', async (req, res) => {
  const metrics = getMetricsFromLog();
  const cacheMetrics = getCacheMetrics();
  const providerStatus = await getProviderStatus();

  res.json({
    status: providerStatus === 'connected' ? 'healthy' : 'degraded',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    signing_address: signingWallet ? signingWallet.address : null,
    fred_configured: !!FRED_API_KEY,
    provider_status: providerStatus,
    revenue_last_24h_usd: metrics.revenue_last_24h_usd,
    calls_last_24h: metrics.calls_last_24h,
    verified_payment_rate_pct: metrics.verified_payment_rate_pct,
    cache_size: cacheMetrics.cache_size,
    cache_hit_rate_pct: cacheMetrics.cache_hit_rate_pct,
    oldest_entry_age_seconds: cacheMetrics.oldest_entry_age_seconds
  });
});

// Agent-facing JSON manifest. The endpoint list is generated from
// src/catalog.js (which reads src/pricing.js plus the route modules), so this
// document cannot fall behind the API surface. `featured` keeps the short,
// stable keys that earlier consumers of this manifest read.
const CATALOG = getCatalog();
const JSON_MANIFEST = {
  name: 'Mercury x402',
  tagline: 'Deterministic financial data with cryptographic provenance',
  version: '1.3.0',
  count: CATALOG.count,
  payment: CATALOG.payment,
  endpoints: CATALOG.endpoints,
  featured: {
    fred: {
      path: '/v1/fred/{series_id}',
      price: getPrice('/v1/fred/{series_id}'),
      description: 'Federal Reserve Economic Data (FRED) series',
      available: true
    },
    treasury: {
      path: '/v1/treasury/yield-curve/daily-snapshot',
      price: getPrice('/v1/treasury/yield-curve/daily-snapshot'),
      description: 'U.S. Treasury yield curve (11 maturities)',
      available: true
    },
    macroSnapshot: {
      path: '/v1/macro/snapshot/all',
      method: 'GET',
      price: getPrice('/v1/macro/snapshot/all'),
      description: 'Complete macro snapshot: GDP, UNRATE, CPI, FEDFUNDS, yields, dollar index',
      available: true
    },
    treasuryHistorical: {
      path: '/v1/treasury/yield-curve/historical',
      method: 'POST',
      price: getPrice('/v1/treasury/yield-curve/historical'),
      description: 'Historical yield curve data (max 90-day range)',
      available: true
    },
    treasuryAuctions: {
      path: '/v1/treasury/auction-results/recent',
      method: 'GET',
      price: getPrice('/v1/treasury/auction-results/recent'),
      description: 'Recent auction results (HQM corporate bond yield proxy)',
      available: true
    },
    treasuryTIPS: {
      path: '/v1/treasury/tips-rates/current',
      method: 'GET',
      price: getPrice('/v1/treasury/tips-rates/current'),
      description: 'Current TIPS rates (5, 7, 10, 20, 30-year)',
      available: true
    },
    economicDashboard: {
      path: '/v1/composite/economic-dashboard',
      price: getPrice('/v1/composite/economic-dashboard'),
      description: 'Economic overview: GDP, CPI, Unemployment',
      available: true
    },
    inflationTracker: {
      path: '/v1/composite/inflation-tracker',
      price: getPrice('/v1/composite/inflation-tracker'),
      description: 'Inflation metrics: CPI, PCE, Core CPI',
      available: true
    },
    laborMarket: {
      path: '/v1/composite/labor-market',
      price: getPrice('/v1/composite/labor-market'),
      description: 'Labor market: Unemployment, Claims, Payrolls',
      available: true
    }
  },
  discovery: {
    manifest: '/',
    meta: '/meta.json',
    x402: '/.well-known/x402',
    openapi: '/openapi.json',
    llms: '/llms.txt',
    docs: '/docs'
  },
  docs: {
    quickstart: 'https://api.mercury402.com/docs',
    apiReference: 'https://api.mercury402.com/docs/api',
    openapi: 'https://api.mercury402.com/openapi.json'
  },
  // MCP server package (mcp-server/ in this repo, published to npm).
  mcp: {
    package: 'mercury402-mcp',
    install: 'npx -y mercury402-mcp',
    npm: 'https://www.npmjs.com/package/mercury402-mcp',
    tools: ['list_endpoints', 'get_endpoint_data']
  }
};

const DOCS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Mercury x402 — Quickstart</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0d1117;color:#e6edf3;min-height:100vh;padding:3rem 1rem}
  .container{max-width:760px;margin:0 auto}
  h1{font-size:2rem;font-weight:700;margin-bottom:.4rem}
  .sub{color:#8b949e;margin-bottom:2.5rem;font-size:1rem}
  h2{font-size:1.1rem;font-weight:600;color:#58a6ff;margin:2rem 0 .8rem}
  p{color:#c9d1d9;line-height:1.65;margin-bottom:.8rem}
  pre{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:1rem 1.2rem;overflow-x:auto;margin-bottom:1.2rem}
  code{font-family:"SF Mono",Menlo,monospace;font-size:.85rem;color:#79c0ff}
  a{color:#58a6ff;text-decoration:none}
  a:hover{text-decoration:underline}
  .addr{font-family:"SF Mono",Menlo,monospace;font-size:.8rem;color:#8b949e;word-break:break-all}
  footer{margin-top:3rem;padding-top:1.5rem;border-top:1px solid #21262d;font-size:.8rem;color:#484f58}
</style>
</head>
<body>
<div class="container">
  <h1>Mercury x402 — Quickstart</h1>
  <p class="sub">Deterministic financial data API with pay-per-call via the <a href="https://x402.org">x402 protocol</a>.</p>

  <h2>What is Mercury?</h2>
  <p>Mercury exposes financial time-series data (FRED, U.S. Treasury) via HTTP endpoints protected by the x402 micropayment standard. Each call costs a small amount of USDC on Base (chain 8453). No API keys. No subscriptions. Every response carries a cryptographic provenance signature.</p>

  <h2>Step 1 — Make an unpaid request (see the 402)</h2>
  <pre><code>curl -i https://api.mercury402.com/v1/fred/UNRATE</code></pre>
  <p>You will get back <code>HTTP 402 Payment Required</code> with a <code>Payment-Required</code> header containing a base64-encoded payment descriptor:</p>
  <pre><code>HTTP/2 402
Payment-Required: eyJ4NDAyVmVyc2lvbiI6MiwgImFjY2VwdHMiOlt7Li4ufV19

{
  "x402Version": 1,
  "error": "payment required",
  "accepts": [
    {
      "scheme": "exact",
      "network": "base",
      "maxAmountRequired": "10000",
      "payTo": "0xF8d59270cBC746a7593D25b6569812eF1681C6D2"
    }
  ]
}</code></pre>

  <h2>Step 2 — Pay with an x402-compatible client</h2>
  <p>Use the descriptor from <code>Payment-Required</code> to create a signed x402 payment payload. Mercury production now expects that payload in the <code>payment-signature</code> header. Legacy manually generated bearer tokens are deprecated.</p>

  <h2>Step 3 — Retry with <code>payment-signature</code></h2>
  <pre><code>curl https://api.mercury402.com/v1/fred/UNRATE \\
  -H "payment-signature: &lt;base64_x402_payment_payload&gt;"</code></pre>
  <pre><code>curl https://api.mercury402.com/v1/treasury/yield-curve/daily-snapshot \\
  -H "payment-signature: &lt;base64_x402_payment_payload&gt;"</code></pre>

  <h2>Payment details</h2>
  <p>USDC contract on Base:</p>
  <p class="addr">0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913</p>
  <p>Mercury payment recipient (<code>payTo</code>):</p>
  <p class="addr">0xF8d59270cBC746a7593D25b6569812eF1681C6D2</p>

  <h2>Pricing</h2>
  <p>FRED series (<code>/v1/fred/{series_id}</code>) — <strong>$0.01</strong> (amount: 10000 &mu;USDC)<br>
  Treasury yield curve (<code>/v1/treasury/yield-curve/daily-snapshot</code>) — <strong>$0.01</strong> (amount: 10000 &mu;USDC)<br>
  Treasury yield curve historical (<code>/v1/treasury/yield-curve/historical</code>) — <strong>$0.01</strong> (amount: 10000 &mu;USDC)<br>
  Treasury auction results, TIPS rates (<code>/v1/treasury/auction-results/recent</code>, <code>/v1/treasury/tips-rates/current</code>) — <strong>$0.01</strong> each<br>
  Macro snapshot (<code>/v1/macro/snapshot/all</code>) — <strong>$0.01</strong> (amount: 10000 &mu;USDC)<br>
  Composite dashboards (economic, inflation, labor) — <strong>$0.40–$0.50</strong></p>

  <h2>Discovery</h2>
  <pre><code>curl https://api.mercury402.com/.well-known/x402 | jq .</code></pre>

  <h2>SDK Examples</h2>
  <p>Full copy-paste examples for Node.js and Python: <a href="/sdk-examples">SDK Examples</a></p>

  <footer><a href="/">&#8592; Back</a> &nbsp;&middot;&nbsp; Mercury x402</footer>
</div>
</body>
</html>`;

app.get('/meta.json', (req, res) => {
  res.json(JSON_MANIFEST);
});

// llms.txt — plain-text index for LLM crawlers and agent frameworks that read
// the llms.txt convention. Built from the same catalog as the JSON manifest, so
// the two documents always list the same endpoints.
let llmsTxtCache = null;
function buildLlmsTxt() {
  if (llmsTxtCache) return llmsTxtCache;
  const byCategory = new Map();
  for (const e of CATALOG.endpoints) {
    if (!byCategory.has(e.category)) byCategory.set(e.category, []);
    byCategory.get(e.category).push(e);
  }
  const lines = [
    '# Mercury402',
    '',
    '> Deterministic financial data for AI agents: FRED macro series, US Treasury yields,',
    '> forex cross-rates, yield-curve spreads, breakeven inflation and macro composites.',
    '> Pay per call in USDC on Base via x402 (HTTP 402) — no API keys, no subscription.',
    '',
    'Base URL: https://api.mercury402.com',
    `Paid endpoints: ${CATALOG.count} (prices in USD, settled in USDC on Base)`,
    '',
    '## Discovery',
    '- x402 payment descriptors: https://api.mercury402.com/.well-known/x402',
    '- OpenAPI 3.1 spec: https://api.mercury402.com/openapi.json',
    '- JSON manifest: https://api.mercury402.com/meta.json',
    '- Quickstart: https://api.mercury402.com/docs/quickstart',
    '- MCP server (stdio): npx -y mercury402-mcp',
    '',
    '## How to call a paid endpoint',
    '1. Call the endpoint without payment: HTTP 402 with a Payment-Required header carrying the price and payTo address.',
    '2. Sign an EIP-3009 transferWithAuthorization for the quoted amount and retry the same request with a PAYMENT-SIGNATURE header.',
    '3. Success returns the data plus signed provenance. Requests that fail upstream are not charged.',
    '',
    '## Endpoints',
  ];
  for (const [category, list] of byCategory) {
    lines.push('', `### ${category}`, '');
    for (const e of list) {
      lines.push(`- ${e.method} ${e.path} — $${e.price_usd.toFixed(2)} — ${e.description}${e.price_note ? ` (${e.price_note})` : ''}`);
    }
  }
  lines.push('');
  llmsTxtCache = lines.join('\n');
  return llmsTxtCache;
}

app.get('/llms.txt', (req, res) => {
  res.set('Content-Type', 'text/plain; charset=utf-8').send(buildLlmsTxt());
});

app.get('/docs', (req, res) => {
  res.set('Content-Type', 'text/html').send(DOCS_HTML);
});

app.get('/docs/quickstart', (req, res) => {
  const mdPath = path.join(__dirname, '..', 'docs', 'quickstart-x402-agents.md');
  let md;
  try {
    md = fs.readFileSync(mdPath, 'utf8');
  } catch (e) {
    return res.status(404).send('Quickstart guide not found');
  }
  res.set('Content-Type', 'text/markdown').send(md);
});

app.get('/sdk-examples', (req, res) => {
  const fs = require('fs');
  const path = require('path');
  const mdPath = path.join(__dirname, '..', 'docs', 'SDK_EXAMPLES.md');
  let md;
  try {
    md = fs.readFileSync(mdPath, 'utf8');
  } catch (e) {
    return res.status(404).send('SDK_EXAMPLES.md not found');
  }
  // Escape HTML then wrap in a minimal styled page — no markdown parser needed
  const escaped = md
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Mercury x402 — SDK Examples</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:"SF Mono",Menlo,monospace;background:#0d1117;color:#c9d1d9;padding:3rem 1rem;line-height:1.7}
  .container{max-width:860px;margin:0 auto}
  pre{white-space:pre-wrap;word-break:break-word}
  a{color:#58a6ff}
  footer{margin-top:2rem;padding-top:1rem;border-top:1px solid #21262d;font-size:.8rem;color:#484f58}
</style>
</head>
<body>
<div class="container">
<pre>${escaped}</pre>
<footer><a href="/docs">&#8592; Quickstart</a> &nbsp;&middot;&nbsp; <a href="/">Home</a></footer>
</div>
</body>
</html>`;
  res.set('Content-Type', 'text/html').send(html);
});

app.get(['/demo', '/demo/'], (req, res) => {
  const fs = require('fs');
  const path = require('path');
  const demoPath = path.join(__dirname, '..', 'public', 'demo.html');
  let html;
  try {
    html = fs.readFileSync(demoPath, 'utf8');
  } catch (e) {
    return res.status(404).send('demo.html not found');
  }
  res.set('Content-Type', 'text/html').send(html);
});

// OpenAPI spec as JSON
app.get('/openapi.json', (req, res) => {
  const yaml = require('js-yaml');
  const fs = require('fs');
  const path = require('path');
  const yamlPath = path.join(__dirname, '..', 'docs', 'openapi.yaml');
  
  try {
    const yamlContent = fs.readFileSync(yamlPath, 'utf8');
    const jsonSpec = yaml.load(yamlContent);
    res.set('Content-Type', 'application/json');
    res.json(jsonSpec);
  } catch (e) {
    console.error('Failed to load OpenAPI spec:', e.message);
    res.status(500).json({
      error: {
        code: 'SPEC_LOAD_ERROR',
        message: 'Failed to load OpenAPI specification'
      }
    });
  }
});

// Swagger UI (CDN-based, no npm install required)
app.get('/docs/api', (req, res) => {
  const swaggerHTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mercury x402 API Documentation</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.11.0/swagger-ui.css">
  <style>
    body { margin: 0; padding: 0; }
    .topbar { display: none; }
    .swagger-ui .info .title { color: #58a6ff; }
    .swagger-ui { max-width: 1400px; margin: 0 auto; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.11.0/swagger-ui-bundle.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.11.0/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = function() {
      const ui = SwaggerUIBundle({
        url: '/openapi.json',
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIStandalonePreset
        ],
        plugins: [
          SwaggerUIBundle.plugins.DownloadUrl
        ],
        layout: "StandaloneLayout",
        defaultModelsExpandDepth: 1,
        defaultModelExpandDepth: 1,
        docExpansion: "list",
        filter: true,
        tryItOutEnabled: true
      });
      window.ui = ui;
    };
  </script>
</body>
</html>`;
  res.set('Content-Type', 'text/html').send(swaggerHTML);
});

// Error handler: must stay after every route registration.
app.use(errorHandler);

// Startup: ensure log directory exists
const logDir = path.dirname(ACCESS_LOG);
try {
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  console.log(`✅ Log directory ready: ${logDir}`);
} catch (e) {
  console.error(`❌ Failed to create log directory: ${e.message}`);
  process.exit(1);
}

// Start server
// Assigned to a variable so SIGTERM handler can call server.close().
const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`\n🚀 Mercury x402 Service`);
  console.log(`   Port: ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health`);
  console.log(`   Discovery: http://localhost:${PORT}/.well-known/x402`);
  console.log(`   FRED API: ${FRED_API_KEY ? '✅' : '❌'} configured`);
  console.log(`   Signing: ${signingWallet ? '✅ ' + signingWallet.address : '❌ not configured'}`);
  console.log('');

  // 5-minute facilitator ETH balance refresh. Startup check now runs inside
  // initSharedProvider() after the shared provider connects.
  if (signingWallet) {
    setInterval(refreshFacilitatorEthBalance, 5 * 60 * 1000);
  }

  // Signal PM2 that startup is complete (wait_ready: true in ecosystem.config.js)
  if (typeof process.send === 'function') {
    process.send('ready');
  }
});

// ============================================
// GRACEFUL SHUTDOWN — drain in-flight settlements
// ============================================
// Registered for both SIGINT (what PM2 6.x sends) and SIGTERM (direct/systemd).
let shuttingDown = false;

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  const count = inFlightSettlements.size;
  console.log(`${signal} — draining ${count} in-flight settlement(s)`);
  server.close();  // stop accepting new connections

  if (count > 0) {
    await Promise.race([
      Promise.allSettled([...inFlightSettlements]),
      new Promise(r => setTimeout(r, 13000))  // inside kill_timeout (15s)
    ]);
  }
  console.log(`${signal} — drain complete, exiting`);
  process.exit(0);
}
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

module.exports = app;

// ---
// *Last updated: 2026-04-20 23:09 ET | Updated by: Forge*
