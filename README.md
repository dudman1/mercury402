# Mercury402

![Live](https://img.shields.io/badge/status-live-brightgreen) ![Endpoints](https://img.shields.io/badge/endpoints-68-blue) ![Base/USDC](https://img.shields.io/badge/chain-Base%20%2F%20USDC-blue) ![x402](https://img.shields.io/badge/protocol-x402-purple)

## Deterministic Finance Data for Autonomous Agents

Mercury402 provides pay-per-call economic data APIs for AI agents and autonomous systems. No API keys, no accounts—just pay in USDC on Base via the x402 protocol and get instant access to Federal Reserve data, Treasury yields, and macro indicators with cryptographic provenance.

**Live at:** https://api.mercury402.com

---

## Endpoints

| Endpoint | Data | Price (USDC) |
|----------|------|--------------|
| `GET /v1/fred/{series_id}` | Any FRED economic series | $0.01 |
| `GET /v1/treasury/yield-curve/daily-snapshot` | Current Treasury yield curve (11 maturities) | $0.01 |
| `GET /v1/macro/snapshot/all` | Complete macro snapshot (GDP, CPI, unemployment, fed funds, yields, dollar index) | $0.01 |
| `POST /v1/treasury/yield-curve/historical` | Historical yield curves (max 90-day range) | $0.01 |
| `GET /v1/treasury/auction-results/recent` | HQM corporate bond yields (proxy, not Treasury auction results) | $0.01 |
| `GET /v1/treasury/tips-rates/current` | Current TIPS rates (5, 7, 10, 20, 30-year) | $0.01 |
| `GET /v1/composite/economic-dashboard` | Economic overview (GDP, CPI, unemployment) | $0.50 |
| `GET /v1/composite/inflation-tracker` | Inflation metrics (CPI, PCE, Core CPI) | $0.40 |
| `GET /v1/composite/labor-market` | Labor market data (unemployment, claims, payrolls) | $0.40 |
| `GET /v1/ai/briefing` | Macro briefing (AI) | $0.10 |
| `POST /v1/ai/ask` | Macro Q&A (AI) | $0.15 |
| `GET /.well-known/x402` | x402 discovery document | Free |
| `GET /health` | Health check | Free |
| `GET /metrics` | Revenue and usage stats | Free |
| `GET /openapi.json` | OpenAPI 3.1 spec | Free |
| `GET /docs/api` | Interactive Swagger UI | Free |

**68 priced routes** in `/.well-known/x402` / `src/pricing.js` (FRED aliases, forex, spreads, breakeven, macro, composites, AI) plus free discovery/health/docs.

---

## Discovery

Every document below is generated from `src/pricing.js` (what is charged) and the route modules, so they list the same 68 paid endpoints at the same prices.

| URL | Format | For |
|-----|--------|-----|
| [`/.well-known/x402`](https://api.mercury402.com/.well-known/x402) | x402 v2 JSON | Payment descriptors (payTo, asset, amount) per endpoint: the payment source of truth |
| [`/openapi.json`](https://api.mercury402.com/openapi.json) | OpenAPI 3.1 | Code generators, API gateways, ChatGPT/agent tool importers |
| [`/llms.txt`](https://api.mercury402.com/llms.txt) | Plain text | LLM crawlers and agent frameworks that read the llms.txt convention |
| [`/meta.json`](https://api.mercury402.com/meta.json) (or `GET /` with a non-HTML `Accept`) | JSON | Full endpoint catalog with methods, params and prices |
| `npx -y mercury402-mcp` | MCP (stdio) | Claude Desktop, Claude Code, Cursor and other MCP clients ([`mcp-server/`](./mcp-server/)) |

```bash
curl -s https://api.mercury402.com/llms.txt
curl -s https://api.mercury402.com/meta.json | jq '.count, .endpoints[0]'
```

## Quick Start

```bash
# 1. Try a free health check
curl https://api.mercury402.com/health

# 2. Attempt to access data (returns 402 Payment Required)
curl https://api.mercury402.com/v1/fred/UNRATE

# 3. Pay via an x402-compatible client and retry with payment-signature
curl -H "payment-signature: <base64_x402_payment_payload>" \
  https://api.mercury402.com/v1/fred/UNRATE
```

See [`examples/`](./examples/) for agent integration code.

---

## Use with MCP

The [`mercury402-mcp`](./mcp-server/) server exposes two tools, `list_endpoints` and `get_endpoint_data`, over the same 68 endpoints.

```bash
npx -y mercury402-mcp
```

**Claude Code:**
```bash
claude mcp add mercury402 -- npx -y mercury402-mcp
```

**Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows):
```json
{
  "mcpServers": {
    "mercury402": {
      "command": "npx",
      "args": ["-y", "mercury402-mcp"]
    }
  }
}
```

**Hosted endpoint** (free discovery mode: lists endpoints and returns 402 quotes, never pays): `https://mcp.mercury402.com/mcp`

Other MCP clients can run the same `npx -y mercury402-mcp` command over stdio. Paid mode and all configuration options: [`mcp-server/README.md`](./mcp-server/README.md).

---

## x402 Payment Flow

1. **Request data** → Server returns `402 Payment Required` with `Payment-Required` details
2. **Pay in USDC** → Use an x402-compatible client on Base to build a signed payment payload
3. **Retry request** → Include `payment-signature: <base64_x402_payment_payload>`
4. **Receive data** → Server verifies and redeems the payment, then returns signed data

**Marketplace listing:** https://www.x402scan.com/server/c5a946b5-8cf9-41ef-944b-63137c0ee34e

---

## Documentation

- **Swagger UI:** https://api.mercury402.com/docs/api
- **OpenAPI Spec:** https://api.mercury402.com/openapi.json
- **x402scan Listing:** https://www.x402scan.com/server/c5a946b5-8cf9-41ef-944b-63137c0ee34e
- **Examples:** [`examples/README.md`](./examples/README.md)

---

## Features

✅ **No API keys or accounts** — Pay-per-call via USDC on Base  
✅ **Deterministic data** — All responses include FRED series metadata and provenance signatures  
✅ **Cryptographic provenance** — ECDSA signatures verify data authenticity  
✅ **Free discovery** — Health, catalog and docs endpoints need no payment  
✅ **Agent-friendly** — Designed for autonomous systems and AI agents  

---

## Tech Stack

- **Runtime:** Node.js + Express
- **Data source:** Federal Reserve Economic Data (FRED) API
- **Payment:** x402 protocol (USDC on Base)
- **Signing:** ethers.js + ECDSA

---

## Self-Hosting

```bash
# Clone and install
git clone https://github.com/dudman1/mercury402.git
cd mercury402
npm install

# Configure environment
cp .env.example .env
# Add your FRED_API_KEY and SERVER_PRIVATE_KEY

# Start server
npm start
```

Server runs on http://localhost:4020

See [deployment docs](./docs/DEPLOYMENT.md) for production setup.

---

## Support

**Issues:** [GitHub Issues](https://github.com/dudman1/mercury402/issues)  
**Funding:** https://api.mercury402.com

---

## License

MIT

---
*Last updated: 2026-10-08 ET | Updated by: Hermes*
