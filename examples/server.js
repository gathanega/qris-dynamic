"use strict"

const fs = require("node:fs")
const http = require("node:http")
const path = require("node:path")
const { createFileStore, createQrisService, validateQris } = require("../src")

const PUBLIC_DIR = path.join(__dirname, "..", "public")

const port = Number(process.env.PORT || 3000)
const staticPayload = String(process.env.QRIS_STATIC || "").trim()
const dataFile = process.env.QRIS_DATA_FILE || path.join(process.cwd(), "data", "transactions.json")

const qris = createQrisService({
  staticPayload,
  expireSeconds: Number(process.env.QRIS_EXPIRE_SECONDS || 900),
  uniqueMax: Number(process.env.QRIS_UNIQUE_MAX || 99),
  simulate: process.env.QRIS_SIMULATE === "true",
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${port}`,
  callbackUrl: process.env.QRIS_CALLBACK_URL || "",
  webhookSecret: process.env.QRIS_WEBHOOK_SECRET || "",
  discordWebhook: process.env.DISCORD_WEBHOOK_URL || "",
  approvedAmounts: String(process.env.APPROVED_AMOUNTS || "")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isSafeInteger(value) && value > 0),
  store: createFileStore(dataFile),
  onPaid: async (transaction) => console.log("paid:", transaction.token),
})

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = ""
    req.on("data", (chunk) => {
      body += chunk
      if (body.length > 1_000_000) reject(new Error("Request body is too large"))
    })
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch {
        reject(new Error("Request body must be valid JSON"))
      }
    })
    req.on("error", reject)
  })
}

async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`)

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"))
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    return res.end(html)
  }

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, configured: qris.configured })
  }

  if (req.method === "GET" && url.pathname === "/api/merchant") {
    return sendJson(res, 200, { success: true, data: qris.describe() })
  }

  if (req.method === "POST" && url.pathname === "/api/qris/create") {
    const input = await readJson(req)
    const transaction = qris.createTransaction(input)
    return sendJson(res, 201, { success: true, data: await qris.publicTransaction(transaction) })
  }

  const statusMatch = url.pathname.match(/^\/api\/qris\/([^/]+)$/)
  if (req.method === "GET" && statusMatch) {
    return sendJson(res, 200, { success: true, data: qris.paymentStatus(statusMatch[1]) })
  }

  const imageMatch = url.pathname.match(/^\/api\/qris\/([^/]+)\/image\.png$/)
  if (req.method === "GET" && imageMatch) {
    const image = await qris.qrPng(imageMatch[1])
    res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
    return res.end(image)
  }

  const simulateMatch = url.pathname.match(/^\/api\/qris\/([^/]+)\/simulate$/)
  if (req.method === "POST" && simulateMatch) {
    return sendJson(res, 200, { success: true, data: await qris.publicTransaction(qris.simulatePaid(simulateMatch[1])) })
  }

  if (req.method === "POST" && url.pathname === "/api/ingest") {
    const expected = process.env.INGEST_KEY || ""
    if (expected && url.searchParams.get("key") !== expected && req.headers["x-api-key"] !== expected) {
      return sendJson(res, 401, { success: false, error: "Invalid ingest key" })
    }
    return sendJson(res, 200, { success: true, data: qris.ingest(await readJson(req)) })
  }

  if (req.method === "POST" && url.pathname === "/api/admin/paid") {
    if (process.env.ADMIN_KEY && req.headers["x-admin-key"] !== process.env.ADMIN_KEY) {
      return sendJson(res, 401, { success: false, error: "Invalid admin key" })
    }
    const input = await readJson(req)
    return sendJson(res, 200, { success: true, data: qris.markPaid(input.token, input.payment || {}) })
  }

  if (req.method === "POST" && url.pathname === "/api/admin/cancel") {
    if (process.env.ADMIN_KEY && req.headers["x-admin-key"] !== process.env.ADMIN_KEY) {
      return sendJson(res, 401, { success: false, error: "Invalid admin key" })
    }
    const input = await readJson(req)
    return sendJson(res, 200, { success: true, data: qris.cancel(input.token) })
  }

  return sendJson(res, 404, { success: false, error: "Not found" })
}

const server = http.createServer((req, res) => {
  Promise.resolve(handler(req, res)).catch((error) => {
    const status = Number(error.status) || 400
    sendJson(res, status, { success: false, error: error.message, code: error.code || "ERROR" })
  })
})

if (require.main === module) {
  if (staticPayload && validateQris(staticPayload)) {
    console.error("QRIS_STATIC is invalid:", validateQris(staticPayload))
    process.exit(1)
  }
  server.listen(port, "0.0.0.0", () => console.log(`qris-dynamic demo listening on http://localhost:${port}`))
}

module.exports = { server, qris, handler }
