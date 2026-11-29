"use strict"

// Run with your own QRIS payload:
//   QRIS_STATIC="000201..." node examples/basic.js
// PowerShell:
//   $env:QRIS_STATIC = "000201..."
//   node examples/basic.js

const { createMemoryStore, createQrisService, validateQris } = require("../src")

const staticPayload = String(process.env.QRIS_STATIC || "").trim()
if (!staticPayload) {
  console.error("Set QRIS_STATIC to the static QRIS payload owned by your merchant account.")
  process.exitCode = 1
  return
}

const error = validateQris(staticPayload)
if (error) {
  console.error("QRIS_STATIC is invalid:", error)
  process.exitCode = 1
  return
}

const qris = createQrisService({
  staticPayload,
  expireSeconds: 15 * 60,
  uniqueMax: 99,
  simulate: true,
  publicUrl: "http://localhost:3000",
  merchant: { name: "Example Merchant", city: "Jakarta" },
  store: createMemoryStore(),
})

const invoice = qris.createTransaction({
  amount: 10000,
  description: "Example order",
  orderId: "ORDER-1001",
  idempotencyKey: "ORDER-1001",
})

console.log({
  token: invoice.token,
  requestedAmount: invoice.requested_amount,
  uniqueCode: invoice.unique_code,
  amountToPay: invoice.amount,
  expiresAt: invoice.expires_at,
  qrisPayloadPreview: invoice.qris_string.slice(0, 32) + "...",
})

// In production, send an Android merchant notification to qris.ingest().
const result = qris.ingest({
  app_name: "Merchant notification",
  title: "Payment received",
  text: `You received Rp${invoice.amount.toLocaleString("id-ID")}`,
  timestamp_ms: Date.now(),
})

console.log("ingest:", result)
console.log("status:", qris.paymentStatus(invoice.token))
