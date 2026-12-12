# Mercury402 Integration Guide for x402 Agents

## Quick Start

Mercury402 provides deterministic financial data via x402 micropayments. No API keys - just pay per call.

### Discovery

Your agent can discover every endpoint and price from the x402 discovery document:

```bash
curl https://api.mercury402.com/.well-known/x402
```

### Available Endpoints

#### 1. US Treasury Yield Curve ($0.05)
```
GET https://api.mercury402.com/v1/treasury/yield-curve/daily-snapshot
```

Returns complete Treasury par yield curve with cryptographic provenance.

**Response shape** (values are illustrative):
```json
{
  "data": {
    "record_date": "2026-03-03",
    "rates": {
      "1_MONTH": 4.25,
      "3_MONTH": 4.30,
      "6_MONTH": 4.35,
      "1_YEAR": 4.40,
      "2_YEAR": 4.45,
      "3_YEAR": 4.48,
      "5_YEAR": 4.52,
      "7_YEAR": 4.55,
      "10_YEAR": 4.58,
      "20_YEAR": 4.62,
      "30_YEAR": 4.65
    }
  },
  "provenance": {
    "source": "Federal Reserve Economic Data (FRED) - U.S. Treasury rates",
    "source_url": "https://fred.stlouisfed.org",
    "fetched_at": "2026-03-03T16:00:00.000Z",
    "mercury_version": "v1.0",
    "deterministic": true,
    "cache_until": "2026-03-04T16:00:00.000Z",
    "series_coverage": "11/11 maturities",
    "record_date": "2026-03-03",
    "signature": "0x..."
  }
}
```

#### 2. FRED Economic Data ($0.05 single observation, $0.10 multi-observation or date range)
```
GET https://api.mercury402.com/v1/fred/{series_id}
```

Access any of 800,000+ Federal Reserve economic series.

**Popular series:**
- `GDP` - Gross Domestic Product
- `UNRATE` - Unemployment Rate
- `CPIAUCSL` - Consumer Price Index
- `FEDFUNDS` - Federal Funds Rate
- `DGS10` - 10-Year Treasury Yield

**Examples:**
```bash
# Latest unemployment rate
GET /v1/fred/UNRATE

# CPI on specific date
GET /v1/fred/CPIAUCSL?date=2026-01-01

# GDP range (costs $0.10)
GET /v1/fred/GDP?observation_start=2025-01-01&observation_end=2026-01-01
```

#### 3. Economic Dashboard ($0.50)
```
GET https://api.mercury402.com/v1/composite/economic-dashboard
```

Get GDP, CPI, and Unemployment in one composite call.

**Response:**
```json
{
  "data": {
    "dashboard": "economic-overview",
    "timestamp": "2026-03-03T16:00:00.000Z",
    "indicators": [
      {
        "series_id": "GDP",
        "title": "Gross Domestic Product",
        "value": "28,500",
        "date": "2025-Q4",
        "units": "Billions of Dollars"
      },
      {
        "series_id": "CPIAUCSL",
        "title": "Consumer Price Index",
        "value": "315.2",
        "date": "2026-02-01",
        "units": "Index 1982-1984=100"
      },
      {
        "series_id": "UNRATE",
        "title": "Unemployment Rate",
        "value": "4.1",
        "date": "2026-02-01",
        "units": "Percent"
      }
    ]
  },
  "provenance": { ... }
}
```

#### 4. Inflation Tracker ($0.40)
```
GET https://api.mercury402.com/v1/composite/inflation-tracker
```

Get CPI, PCE, and Core CPI inflation metrics.

#### 5. Labor Market ($0.40)
```
GET https://api.mercury402.com/v1/composite/labor-market
```

Get Unemployment, Jobless Claims, and Nonfarm Payrolls.

## x402 Payment Flow

### 1. Initial Request (402 Payment Required)

```bash
curl -i https://api.mercury402.com/v1/treasury/yield-curve/daily-snapshot
```

**Response:**
```
HTTP/2 402 Payment Required
Payment-Required: <base64 JSON payment descriptor>

(body trimmed: the live body also carries description, mimeType, outputSchema and extra)
{
  "x402Version": 1,
  "error": "payment required",
  "accepts": [
    {
      "scheme": "exact",
      "network": "base",
      "maxAmountRequired": "50000",
      "resource": "https://api.mercury402.com/v1/treasury/yield-curve/daily-snapshot",
      "payTo": "0xF8d59270cBC746a7593D25b6569812eF1681C6D2",
      "maxTimeoutSeconds": 120,
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
    }
  ]
}
```

### 2. Parse Payment Info

The price is in two places. The JSON body above is the x402 v1 descriptor. The `Payment-Required` header carries the x402 v2 descriptor as standard base64 JSON:

```javascript
const paymentInfo = JSON.parse(
  Buffer.from(response.headers.get('Payment-Required'), 'base64').toString()
);

// {
//   "x402Version": 2,
//   "accepts": [{
//     "scheme": "exact",
//     "network": "eip155:8453",   // Base mainnet
//     "amount": "50000",          // 0.05 USDC (6 decimals)
//     "payTo": "0xF8d59270cBC746a7593D25b6569812eF1681C6D2",
//     "maxTimeoutSeconds": 120,
//     "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" // USDC on Base
//   }],
//   "resource": { "url": "https://api.mercury402.com/v1/treasury/yield-curve/daily-snapshot", "method": "GET" }
// }
```

The amount field is `maxAmountRequired` in the v1 body and `amount` in the v2 header. Both are USDC atomic units.

### 3. Submit Payment

Use the descriptor to create a real x402 payment. Your wallet or processor should produce a signed payment payload that can be sent in the `payment-signature` header.

### 4. Build the `payment-signature` header

Example shape:

```json
{
  "x402Version": 2,
  "accepted": { "payTo": "0xF8d59270cBC746a7593D25b6569812eF1681C6D2" },
  "payload": {
    "authorization": { "from": "0x...", "to": "0xF8d59270cBC746a7593D25b6569812eF1681C6D2" },
    "signature": "0x..."
  }
}
```

Base64-encode that payload and send it as the `payment-signature` header.

### 5. Access Endpoint with `payment-signature`

```bash
curl https://api.mercury402.com/v1/treasury/yield-curve/daily-snapshot \
  -H "payment-signature: <base64_x402_payment_payload>"
```

**Response:**
```
HTTP/2 200 OK

{
  "data": { ... },
  "provenance": { ... }
}
```

## Integration Examples

### Python
```python
import requests
import json
import base64

def fetch_mercury_data(endpoint):
    url = f"https://api.mercury402.com{endpoint}"
    
    # Initial request
    response = requests.get(url)
    
    if response.status_code == 402:
        # Parse payment info
        payment_header = response.headers.get('Payment-Required')
        payment_info = json.loads(base64.b64decode(payment_header))
        
        # Submit payment (your payment logic here)
        payment_signature = submit_payment_and_build_header(payment_info)

        # Retry with payment-signature
        response = requests.get(url, headers={
            'payment-signature': payment_signature
        })
    
    return response.json()

# Usage
data = fetch_mercury_data('/v1/treasury/yield-curve/daily-snapshot')
print(data)
```

### TypeScript
```typescript
async function fetchMercuryData(endpoint: string) {
  const url = `https://api.mercury402.com${endpoint}`;
  
  let response = await fetch(url);
  
  if (response.status === 402) {
    const paymentHeader = response.headers.get('Payment-Required');
    const paymentInfo = JSON.parse(
      Buffer.from(paymentHeader, 'base64').toString()
    );
    
    // Submit payment and build payment-signature
    const paymentSignature = await submitPaymentAndBuildHeader(paymentInfo);

    // Retry with payment-signature
    response = await fetch(url, {
      headers: { 'payment-signature': paymentSignature }
    });
  }
  
  return response.json();
}
```

## Why Mercury402?

### Deterministic Data
Every response includes cryptographic signatures proving data integrity and source attribution.

### No Subscriptions
Pay only for what you use. No monthly fees, no API key management.

### Agent-Native
Built for autonomous agents operating in x402 micropayment ecosystems.

---
*Last updated: 2026-12-12 | Prices and 402 format checked against the live API*

### Low Cost
- Treasury data: $0.05/call
- Single FRED observation: $0.05/call
- FRED multi-observation or date range: $0.10/call
- Composite dashboards: $0.40-$0.50/call

### Base Mainnet
Settlement on Base (chain ID 8453) for minimal gas fees.

## Support

- **Website:** https://api.mercury402.com
- **Discovery:** https://api.mercury402.com/.well-known/x402
- **Marketplace:** https://www.x402scan.com/server/c5a946b5-8cf9-41ef-944b-63137c0ee34e
- **X/Twitter:** @Mercuryclaw1

## Example Use Cases

### Trading Bots
```python
# Get latest unemployment data before trading decision
unemployment = fetch_mercury_data('/v1/fred/UNRATE')
if unemployment['data']['observations'][0]['value'] > threshold:
    execute_trade('defensive')
```

### Economic Analysis Agents
```python
# Pull comprehensive economic snapshot
dashboard = fetch_mercury_data('/v1/composite/economic-dashboard')
analyze_macro_conditions(dashboard['data'])
```

### Yield Curve Analysis
```python
# Track yield curve inversions
yields = fetch_mercury_data('/v1/treasury/yield-curve/daily-snapshot')
if yields['data']['rates']['2_YEAR'] > yields['data']['rates']['10_YEAR']:
    alert_recession_signal()
```

### Multi-Agent Research
```python
# Coordinate economic data collection across agent swarm
inflation = fetch_mercury_data('/v1/composite/inflation-tracker')
labor = fetch_mercury_data('/v1/composite/labor-market')
treasury = fetch_mercury_data('/v1/treasury/yield-curve/daily-snapshot')

synthesize_market_outlook(inflation, labor, treasury)
```

---

**Built for the x402 ecosystem. Deterministic. Verifiable. Agent-native.**
