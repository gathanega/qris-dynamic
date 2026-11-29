# qris-dynamic

> A small, self-hosted Node.js library for turning a merchant-owned static QRIS payload into dynamic QRIS invoices and matching incoming payment notifications.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-node--test-2ea44f)](./test)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![QRIS](https://img.shields.io/badge/payment-QRIS-black)](#important-notice)

## What it does

`qris-dynamic` is a framework-free Node.js module for merchants who already have their own static QRIS payload and need a lightweight payment flow:

1. Create a bill with a requested amount.
2. Add a small unique code so pending bills have different totals.
3. Generate a dynamic EMVCo QRIS payload and QR image.
4. Receive a notification forwarded from the merchant phone.
5. Match the notification amount to a pending bill.
6. Mark the bill as paid and optionally send an HMAC webhook or Discord notification.

It can be used as a library or as a minimal HTTP demo server. It does **not** require a payment gateway account.

## Important notice

- Use only a QRIS payload belonging to your own merchant account.
- This project is not an official payment gateway and is not affiliated with QRIS, Bank Indonesia, GoPay, or any payment provider.
- It does not connect directly to a provider's private transaction API. Automatic matching depends on a notification forwarder such as MacroDroid or Tasker, or on a manual admin confirmation.
- Review the terms of your payment provider and applicable regulations before using it in production.
- Never publish a real QRIS payload, webhook secret, API key, merchant token, password, OTP, notification export, or transaction database.

## Requirements

- Node.js 18 or newer.
- A static QRIS payload from your own merchant account.
- A persistence adapter for production. The built-in JSON adapter is intended for a small, single-process deployment.

## Install

```bash
npm install github:gathanega/qris-dynamic
```

Or clone the repository:

```bash
git clone https://github.com/gathanega/qris-dynamic.git
cd qris-dynamic
npm install
npm test
```

## Library usage

```js
const {
  createMemoryStore,
  createQrisService,
  validateQris,
} = require("qris-dynamic")

const staticPayload = process.env.QRIS_STATIC
const error = validateQris(staticPayload)
if (error) throw new Error(error)

const qris = createQrisService({
  staticPayload,
  expireSeconds: 15 * 60,
  uniqueMax: 99,
  simulate: false,
  store: createMemoryStore(),
  onPaid: async (transaction) => {
    // Fulfil the order in your own application.
    console.log("Paid:", transaction.token)
  },
})

const invoice = qris.createTransaction({
  amount: 25000,
  description: "Digital product",
  orderId: "ORDER-1001",
  idempotencyKey: "ORDER-1001",
  metadata: { customerId: "customer-1" },
})

const browserData = await qris.publicTransaction(invoice.token)
console.log(browserData.qr_svg)

// Call this from your notification-forwarding endpoint.
const result = qris.ingest({
  app_name: "Merchant notification",
  title: "Payment received",
  text: `You received Rp${invoice.amount.toLocaleString("id-ID")}`,
  timestamp_ms: Date.now(),
})

console.log(result)
console.log(qris.paymentStatus(invoice.token))
```

### Persistence

The service accepts a small adapter with `load()` and `save(snapshot)` methods. The package includes an atomic JSON file adapter:

```js
const { createFileStore, createQrisService } = require("qris-dynamic")

const qris = createQrisService({
  staticPayload: process.env.QRIS_STATIC,
  store: createFileStore("./data/transactions.json"),
})
```

The file contains payment and notification data. Keep it private, back it up securely, and do not commit it to Git.

For high traffic or multiple processes, replace the adapter with SQLite or a database transaction layer.

## Core API

### EMVCo helpers

```js
const {
  amountsIn,
  crc16,
  describe,
  isDynamic,
  merchantInfo,
  parseTLV,
  toDynamic,
  validateQris,
} = require("qris-dynamic")
```

| Function | Purpose |
| --- | --- |
| `validateQris(payload)` | Returns `null` when valid, otherwise an error string |
| `toDynamic(payload, amount, options)` | Creates a dynamic payload and recalculates CRC |
| `describe(payload)` | Reads merchant, amount, NMID, and QR type |
| `parseTLV(payload)` | Parses ordered EMVCo fields |
| `crc16(value)` | Calculates EMVCo CRC16-CCITT |
| `amountsIn(text)` | Extracts likely amounts from notification text |
| `isDynamic(payload)` | Checks tag `01 = 12` |
| `merchantInfo(payload)` | Reads merchant name and city |

Example:

```js
const dynamic = toDynamic(staticPayload, 25000)
console.log(describe(dynamic))
// { type: "dynamic", amount: 25000, ... }
```

Optional fees can be encoded with the helper:

```js
toDynamic(staticPayload, 25000, { feeType: "fixed", fee: 500 })
toDynamic(staticPayload, 25000, { feeType: "percent", fee: 1.5 })
```

### Service methods

| Method | Purpose |
| --- | --- |
| `createTransaction(input)` | Creates an invoice with a unique amount |
| `publicTransaction(token)` | Returns browser-safe data and QR SVG |
| `paymentStatus(token)` | Returns the current payment status |
| `ingest(notification)` | Matches a merchant notification |
| `markPaid(token, payment)` | Manual admin confirmation |
| `simulatePaid(token)` | Simulated payment when explicitly enabled |
| `cancel(token)` | Cancels a pending invoice |
| `qrSvg(token)` / `qrPng(token)` | Generates QR images |
| `list({ status })` | Lists transactions |
| `snapshot()` / `load(data)` | Reads or restores service state |

Transaction statuses are `pending`, `paid`, `expired`, and `cancelled`.

## Notification matching

Send a normalized notification to `ingest()`:

```json
{
  "app_name": "Merchant App",
  "title": "Payment received",
  "text": "You received Rp25.071",
  "timestamp_ms": 1760000000000
}
```

The parser recognizes common forms such as `Rp25.071`, `IDR 25,071`, and `amount: 25071`. An explicit integer `amount` is also supported:

```json
{
  "app_name": "Merchant App",
  "text": "Payment received",
  "amount": 25071,
  "timestamp_ms": 1760000000000
}
```

A notification is matched only when:

- the amount equals the invoice total including the unique code;
- the invoice is still pending; and
- the notification timestamp is within a ten-minute clock tolerance.

Set `approvedAmounts` when you want unmatched or unexpected amounts to enter review instead of being marked paid automatically.

## Webhooks

Configure `callbackUrl` or `webhookSecret`:

```js
const qris = createQrisService({
  staticPayload,
  callbackUrl: "https://example.com/webhooks/qris",
  webhookSecret: process.env.QRIS_WEBHOOK_SECRET,
})
```

When an invoice is paid, the service sends:

- `POST` JSON with `event: "payment.success"`;
- `x-qris-event: payment.success`;
- `x-qris-delivery: <uuid>`;
- `x-qris-signature: sha256=<HMAC-SHA256>` when a secret is configured.

Verify the signature against the exact raw request body before parsing JSON:

```js
const expected = "sha256=" + crypto
  .createHmac("sha256", process.env.QRIS_WEBHOOK_SECRET)
  .update(rawBody)
  .digest("hex")

if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
  throw new Error("Invalid signature")
}
```

## Demo HTTP server

The repository includes a dependency-light server using Node's built-in `http` module:

![qris-dynamic demo](./docs/demo.png)

The demo shows a pending invoice, its unique total, and the generated QR image. The QR shown in this screenshot is generated from a synthetic test payload, not a real merchant credential.

```bash
Copy-Item .env.example .env # PowerShell
# cp .env.example .env     # Linux/macOS

# Put real values in your local .env or export them in the shell.
node examples/server.js
```

Available endpoints:

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Service health |
| `GET` | `/api/merchant` | Merchant information |
| `POST` | `/api/qris/create` | Create an invoice |
| `GET` | `/api/qris/:token` | Get payment status |
| `GET` | `/api/qris/:token/image.png` | Download QR PNG |
| `POST` | `/api/ingest` | Receive a phone notification |
| `POST` | `/api/admin/paid` | Confirm a payment manually |
| `POST` | `/api/admin/cancel` | Cancel an invoice |

The demo is intentionally small. Add authentication, rate limiting, request validation, and HTTPS at the edge before exposing it publicly.

## Android notification forwarding

A typical flow is:

```text
Merchant app notification
          ↓
MacroDroid / Tasker HTTP request
          ↓
POST /api/ingest?key=INGEST_KEY
          ↓
qris.ingest(payload)
          ↓
Invoice becomes paid
```

Use an HTTPS URL, a long random ingest key, and a server-side allowlist where possible. Do not forward OTPs, passwords, session cookies, or unrelated notifications.

## Configuration example

```env
QRIS_STATIC=your-own-static-qris-payload
QRIS_EXPIRE_SECONDS=900
QRIS_UNIQUE_MAX=99
QRIS_SIMULATE=false
QRIS_DATA_FILE=./data/transactions.json
PUBLIC_URL=https://pay.example.com
INGEST_KEY=long-random-ingest-key
ADMIN_KEY=long-random-admin-key
QRIS_CALLBACK_URL=https://example.com/webhooks/qris
QRIS_WEBHOOK_SECRET=long-random-webhook-secret
DISCORD_WEBHOOK_URL=
APPROVED_AMOUNTS=
PORT=3000
```

Do not store real values in `.env.example`, documentation, screenshots, tests, or GitHub Issues.

## Production checklist

- [ ] Use a real QRIS payload owned by your merchant account.
- [ ] Set `QRIS_SIMULATE=false`.
- [ ] Use HTTPS behind a reverse proxy.
- [ ] Replace demo authentication with your application authentication.
- [ ] Protect admin and ingest endpoints with separate secrets.
- [ ] Verify webhook signatures using the raw body.
- [ ] Persist state atomically and back it up securely.
- [ ] Add server-side order and amount validation.
- [ ] Test notification formats using redacted data.
- [ ] Monitor failed webhooks and duplicate notifications.
- [ ] Never commit secrets or runtime transaction data.

## Development

```bash
npm test
npm run example
npm run example:server
```

The example requires `QRIS_STATIC` in the environment. Tests use a synthetic fixture and never require a merchant credential.

## License

MIT. See [LICENSE](./LICENSE).
