"use strict"

const crypto = require("node:crypto")
const QRCode = require("qrcode")
const { amountsIn, describe, merchantInfo, toDynamic, validateQris } = require("./emvco")

/** Error with an HTTP status, so API layers can map it directly. */
class QrisError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {string} [code]
   */
  constructor(status, message, code = "QRIS_ERROR") {
    super(message)
    this.name = "QrisError"
    this.status = status
    this.code = code
  }
}

/**
 * A payment notification is only matched to a transaction when its timestamp
 * is within this window, to survive phone clocks that are a few minutes off.
 */
const CLOCK_TOLERANCE_MS = 10 * 60 * 1000
const NOTIFICATION_LOG_LIMIT = 200

/**
 * Create a self-hosted QRIS service.
 *
 * The service only stores transactions and matches notifications. It does not
 * know about users, carts, or balances; use the `onPaid` hook for that.
 *
 * @param {object} options
 * @param {string} options.staticPayload Static QRIS payload owned by the merchant.
 * @param {number} [options.expireSeconds=900] Invoice lifetime.
 * @param {number} [options.uniqueMax=99] Highest unique code added to the amount.
 * @param {boolean} [options.simulate=false] Expose simulated payments (never in production).
 * @param {string} [options.publicUrl=""]
 * @param {string} [options.callbackUrl=""] Default webhook target.
 * @param {string} [options.webhookSecret=""] HMAC SHA-256 secret for webhooks.
 * @param {string} [options.discordWebhook=""] Discord webhook URL.
 * @param {number[]} [options.approvedAmounts=[]] When set, only these amounts mark a bill paid automatically.
 * @param {{ name?: string, city?: string }} [options.merchant] Override the name read from the payload.
 * @param {{ load: Function, save: Function }} [options.store] Persistence adapter.
 * @param {(tx: object) => void|Promise<void>} [options.onPaid]
 * @param {Console} [options.logger]
 * @param {typeof fetch} [options.fetchImpl]
 */
function createQrisService(options = {}) {
  const staticPayload = String(options.staticPayload || "").trim()
  const expireSeconds = positiveInt(options.expireSeconds, 900)
  const uniqueMax = Math.max(0, positiveInt(options.uniqueMax, 99))
  const simulate = Boolean(options.simulate)
  const publicUrl = String(options.publicUrl || "").replace(/\/+$/, "")
  const callbackUrl = String(options.callbackUrl || "")
  const webhookSecret = String(options.webhookSecret || "")
  const discordWebhook = String(options.discordWebhook || "")
  const approvedAmounts = (options.approvedAmounts || []).map(Number).filter((n) => n > 0)
  const logger = options.logger || console
  const store = options.store || null
  const onPaid = typeof options.onPaid === "function" ? options.onPaid : null
  const fetchImpl = options.fetchImpl || globalThis.fetch

  const configError = staticPayload ? validateQris(staticPayload) : "QRIS static payload is empty"
  const detected = staticPayload && !configError ? merchantInfo(staticPayload) : { name: "", city: "" }

  const merchant = {
    name: String(options.merchant?.name || detected.name || "Merchant"),
    city: String(options.merchant?.city || detected.city || ""),
  }
  const provider = { provider: "qris-dynamic", merchant: merchant.name }

  /** @type {Map<string, object>} */
  const txs = new Map()
  /** @type {object[]} */
  let notifications = []

  /* ---------------------------------------------------------------- state */

  function snapshot() {
    return {
      transactions: [...txs.values()],
      notifications: notifications.slice(-NOTIFICATION_LOG_LIMIT),
    }
  }

  function save() {
    if (!store) return
    try {
      store.save(snapshot())
    } catch (error) {
      logger.warn(`[qris] cannot persist state: ${error.message}`)
    }
  }

  /**
   * Replace the in-memory state, usually from `store.load()` or JSON.
   *
   * @param {{ transactions?: object[], notifications?: object[] }|null} data
   */
  function load(data) {
    txs.clear()
    notifications = []
    if (!data) return
    for (const tx of data.transactions || []) if (tx?.token) txs.set(tx.token, tx)
    notifications = Array.isArray(data.notifications) ? data.notifications.slice(-NOTIFICATION_LOG_LIMIT) : []
  }

  load(store ? store.load() : null)

  /* ----------------------------------------------------------- lifecycle */

  function expireOne(tx) {
    if (tx?.status === "pending" && Date.now() > Date.parse(tx.expires_at)) {
      tx.status = "expired"
      save()
    }
    return tx
  }

  function expireAll() {
    for (const tx of txs.values()) expireOne(tx)
    return [...txs.values()]
  }

  /** @returns {object[]} pending transactions, expired ones excluded */
  function pending() {
    expireAll()
    return [...txs.values()].filter((tx) => tx.status === "pending")
  }

  /** @returns {object[]} */
  function paid() {
    return [...txs.values()].filter((tx) => tx.status === "paid")
  }

  /**
   * @param {{ status?: string }} [filter]
   * @returns {object[]} newest first
   */
  function list(filter = {}) {
    expireAll()
    const all = [...txs.values()].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    return filter.status ? all.filter((tx) => tx.status === filter.status) : all
  }

  function uniqueCode(amount) {
    const used = new Set(pending().map((tx) => tx.amount))
    const start = uniqueMax === 0 ? 0 : 1
    for (let code = start; code <= uniqueMax; code++) if (!used.has(amount + code)) return code
    throw new QrisError(409, "Another unpaid invoice uses every available amount, retry in a few minutes", "AMOUNT_EXHAUSTED")
  }

  function findByIdempotency(key) {
    if (!key) return null
    return [...txs.values()].find((tx) => tx.idempotency_key === key) || null
  }

  /* --------------------------------------------------------- transaction */

  /**
   * Create a dynamic QRIS invoice.
   *
   * @param {object} input
   * @param {number} input.amount Base amount, excluding the unique code.
   * @param {string} [input.description]
   * @param {string} [input.orderId]
   * @param {"order"|"topup"} [input.kind]
   * @param {string} [input.callbackUrl] Per-invoice webhook override.
   * @param {string} [input.idempotencyKey]
   * @param {object} [input.metadata] Free-form data copied into the invoice.
   */
  function createTransaction(input = {}) {
    if (configError) throw new QrisError(500, configError, "QRIS_NOT_CONFIGURED")

    const amount = Number(input.amount)
    if (!Number.isInteger(amount) || amount < 1) {
      throw new QrisError(400, "amount must be a positive integer (rupiah)", "INVALID_AMOUNT")
    }

    const idempotencyKey = String(input.idempotencyKey || "")
    const replay = findByIdempotency(idempotencyKey)
    if (replay) {
      if (replay.requested_amount !== amount) {
        throw new QrisError(409, "Idempotency-Key was already used for a different amount", "IDEMPOTENCY_CONFLICT")
      }
      return replay
    }

    const orderId = String(input.orderId || "")
    if (orderId) {
      const previous = [...txs.values()].find(
        (tx) => tx.order_id === orderId && tx.requested_amount === amount && expireOne(tx).status === "pending",
      )
      if (previous) return previous
    }

    const unique_code = uniqueCode(amount)
    const total = amount + unique_code
    const token = crypto.randomBytes(16).toString("hex")

    const tx = {
      token,
      order_id: orderId,
      kind: input.kind === "topup" ? "topup" : "order",
      status: "pending",
      description: String(input.description || ""),
      requested_amount: amount,
      unique_code,
      amount: total,
      qris_string: toDynamic(staticPayload, total),
      merchant,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + expireSeconds * 1000).toISOString(),
      ...(input.callbackUrl ? { callback_url: String(input.callbackUrl) } : {}),
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }

    txs.set(token, tx)
    save()
    return tx
  }

  /** @param {string} token */
  function get(token) {
    const tx = txs.get(String(token))
    return tx ? expireOne(tx) : null
  }

  function requireTx(token) {
    const tx = get(token)
    if (!tx) throw new QrisError(404, "Transaction not found", "NOT_FOUND")
    return tx
  }

  /**
   * Mark an invoice as paid.
   *
   * @param {string|object} tokenOrTx
   * @param {object} [payment] Extra transaction details (issuer, note, time).
   */
  function markPaid(tokenOrTx, payment = {}) {
    const tx = typeof tokenOrTx === "string" ? requireTx(tokenOrTx) : tokenOrTx
    if (!tx) throw new QrisError(404, "Transaction not found", "NOT_FOUND")
    if (expireOne(tx).status !== "pending") {
      throw new QrisError(409, `Transaction is already ${tx.status}`, "NOT_PENDING")
    }

    tx.status = "paid"
    tx.paid_at = new Date().toISOString()
    tx.transaction = {
      transactionId: "QRIS-" + Date.now().toString(36).toUpperCase(),
      amount: tx.amount,
      ...payment,
    }
    delete tx.review
    save()

    logger.log(`[qris] paid ${tx.order_id || tx.token} Rp${tx.amount} via ${tx.transaction.issuer || "-"}`)

    dispatchWebhook(tx)
    notifyDiscord(tx)
    if (onPaid) {
      Promise.resolve()
        .then(() => onPaid(tx))
        .catch((error) => logger.warn(`[qris] onPaid failed: ${error.message}`))
    }
    return tx
  }

  /** Mark a pending invoice paid without a real notification. */
  function simulatePaid(token) {
    if (!simulate) throw new QrisError(403, "Simulation is disabled", "SIMULATION_DISABLED")
    return markPaid(token, { issuer: "Simulation", source: "simulate", time: new Date().toISOString() })
  }

  /** Cancel a pending invoice. */
  function cancel(token) {
    const tx = requireTx(token)
    if (expireOne(tx).status !== "pending") {
      throw new QrisError(409, `Transaction is already ${tx.status}`, "NOT_PENDING")
    }
    tx.status = "cancelled"
    tx.cancelled_at = new Date().toISOString()
    save()
    return tx
  }

  /* --------------------------------------------------------------- ingest */

  /**
   * Match a merchant-app notification against pending invoices.
   *
   * @param {object} payload
   * @param {string} [payload.app_name] Merchant app package or name.
   * @param {string} [payload.title]
   * @param {string} [payload.text]
   * @param {number} [payload.amount] Explicit amount, when the forwarder can send it.
   * @param {number} [payload.timestamp_ms]
   */
  function ingest(payload = {}) {
    const app_name = payload.app_name || payload.app || payload.package || ""
    const title = payload.notification_title || payload.title || ""
    const text = String(
      payload.notification_text || payload.text || payload.message || payload.body || "",
    ).trim()
    const combined = `${title} ${text}`.trim()

    const amounts = amountsIn(combined)
    const explicitAmount = Number(payload.amount || payload.amount_paid || payload.total_amount)
    if (Number.isSafeInteger(explicitAmount) && explicitAmount > 0) amounts.push(explicitAmount)
    const uniqueAmounts = [...new Set(amounts)]

    const log = {
      at: new Date().toISOString(),
      app_name,
      text: combined.slice(0, 500),
      amounts: uniqueAmounts,
      matched: null,
    }
    notifications.push(log)

    let when = Number(payload.timestamp_ms || payload.timestamp)
    if (!Number.isFinite(when) || when <= 0) when = Date.now()
    // Some forwarders send Unix seconds instead of milliseconds.
    if (when < 100_000_000_000) when *= 1000

    const now = Date.now()
    const match = pending().find(
      (tx) =>
        uniqueAmounts.includes(tx.amount) &&
        when >= Date.parse(tx.created_at) - CLOCK_TOLERANCE_MS &&
        when <= now + CLOCK_TOLERANCE_MS,
    )

    if (match) {
      const isApproved = approvedAmounts.length === 0 || uniqueAmounts.some((value) => approvedAmounts.includes(value))
      if (isApproved) {
        markPaid(match, {
          issuer: app_name || "Notification",
          time: new Date(when).toISOString(),
          source: "ingest",
          note: log.text,
        })
        log.matched = match.token
      } else {
        match.review = { at: new Date().toISOString(), amounts: uniqueAmounts, text: log.text.slice(0, 200) }
        log.review = true
      }
    }

    save()
    return {
      matched: Boolean(log.matched),
      review: Boolean(log.review),
      token: match?.token || null,
      amounts: uniqueAmounts,
    }
  }

  /* ------------------------------------------------------------- webhook */

  function webhookBody(tx) {
    return JSON.stringify({
      event: "payment.success",
      data: {
        id: tx.token,
        token: tx.token,
        status: tx.status,
        amount: tx.amount,
        requested_amount: tx.requested_amount,
        unique_code: tx.unique_code,
        order_id: tx.order_id || null,
        description: tx.description,
        created_at: tx.created_at,
        expires_at: tx.expires_at,
        paid_at: tx.paid_at,
        transaction: tx.transaction || null,
        metadata: tx.metadata || null,
      },
    })
  }

  /** Sign a webhook body exactly as it is sent on the wire. */
  function sign(body) {
    return "sha256=" + crypto.createHmac("sha256", webhookSecret).update(body).digest("hex")
  }

  function dispatchWebhook(tx) {
    const target = tx.callback_url || callbackUrl
    if (!target || typeof fetchImpl !== "function") return
    const body = webhookBody(tx)
    const headers = {
      "content-type": "application/json",
      "x-qris-event": "payment.success",
      "x-qris-delivery": crypto.randomUUID(),
    }
    if (webhookSecret) headers["x-qris-signature"] = sign(body)

    Promise.resolve(fetchImpl(target, { method: "POST", headers, body }))
      .then((response) => {
        if (response && !response.ok) logger.warn(`[qris] webhook rejected: ${response.status}`)
      })
      .catch((error) => logger.warn(`[qris] webhook failed: ${error.message}`))
  }

  async function notifyDiscord(tx) {
    if (!discordWebhook || typeof fetchImpl !== "function") return
    const rp = (value) => "Rp" + Number(value).toLocaleString("id-ID")
    const fields = [
      { name: "Paid amount", value: rp(tx.amount), inline: true },
      { name: "Unique code", value: String(tx.unique_code), inline: true },
      { name: "Type", value: tx.kind === "topup" ? "Top up" : "Order", inline: true },
    ]
    if (tx.order_id) fields.push({ name: "Order", value: tx.order_id, inline: true })
    fields.push({ name: "Detected from", value: tx.transaction?.issuer || "-", inline: true })

    try {
      const response = await fetchImpl(discordWebhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: merchant.name || "qris-dynamic",
          embeds: [
            {
              title: "QRIS payment received",
              description: tx.description || undefined,
              color: 0x22c55e,
              fields,
              footer: { text: "Token " + tx.token },
              timestamp: tx.paid_at,
            },
          ],
        }),
      })
      if (response && !response.ok) logger.warn(`[qris] Discord rejected: ${response.status}`)
    } catch (error) {
      logger.warn(`[qris] Discord failed: ${error.message}`)
    }
  }

  /* --------------------------------------------------------------- views */

  /**
   * Transaction shape safe to send to a browser, including the QR image.
   *
   * @param {string|object} tokenOrTx
   * @returns {Promise<object>}
   */
  async function publicTransaction(tokenOrTx) {
    const tx = typeof tokenOrTx === "string" ? requireTx(tokenOrTx) : tokenOrTx
    expireOne(tx)
    const { review, ...data } = tx
    const qr_svg = tx.status === "pending"
      ? await QRCode.toString(tx.qris_string, { type: "svg", margin: 1, errorCorrectionLevel: "M" })
      : null
    return { ...data, qr_svg, simulate, expires_in_seconds: secondsLeft(tx) }
  }

  /**
   * Payment status, shaped like a small gateway response.
   *
   * @param {string|object} tokenOrTx
   */
  function paymentStatus(tokenOrTx) {
    const tx = typeof tokenOrTx === "string" ? requireTx(tokenOrTx) : tokenOrTx
    expireOne(tx)
    const base = {
      token: tx.token,
      amount: tx.amount,
      requested_amount: tx.requested_amount,
      unique_code: tx.unique_code,
      status: tx.status,
      expires_at: tx.expires_at,
      expires_in_seconds: secondsLeft(tx),
      ...provider,
    }
    if (tx.status === "paid") {
      return { success: true, paid: true, status: tx.status, ...provider, data: { ...base, transaction: tx.transaction } }
    }
    return { success: true, paid: false, status: tx.status, ...provider, data: base }
  }

  function secondsLeft(tx) {
    return Math.max(0, Math.round((Date.parse(tx.expires_at) - Date.now()) / 1000))
  }

  /** @returns {Promise<string>} SVG string for a pending invoice */
  function qrSvg(token) {
    const tx = requireTx(token)
    return QRCode.toString(tx.qris_string, { type: "svg", margin: 1, errorCorrectionLevel: "M" })
  }

  /** @returns {Promise<Buffer>} PNG for a pending invoice */
  function qrPng(token, width = 400) {
    const tx = requireTx(token)
    return QRCode.toBuffer(tx.qris_string, { type: "png", margin: 2, width })
  }

  return {
    // configuration
    get configError() {
      return configError
    },
    get configured() {
      return !configError
    },
    merchant,
    provider,
    simulate,

    // state
    snapshot,
    load,
    get transactions() {
      return txs
    },
    get notifications() {
      return notifications
    },

    // transactions
    createTransaction,
    createTx: createTransaction,
    get,
    list,
    pending,
    paid,
    expire: expireOne,
    expireAll,
    markPaid,
    simulatePaid,
    cancel,
    findByIdempotency,

    // notifications
    ingest,

    // helpers
    publicTransaction,
    paymentStatus,
    webhookBody,
    sign,
    qrSvg,
    qrPng,
    dynamicPayload: (amount) => toDynamic(staticPayload, amount),
    staticPayload,
    describe: () => (staticPayload && !configError ? describe(staticPayload) : null),
  }
}

function positiveInt(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

module.exports = { createQrisService, QrisError }
