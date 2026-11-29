"use strict"

/**
 * EMVCo QRIS helpers.
 *
 * A QRIS payload is a TLV (tag-length-value) string:
 *
 *   tag (2 digits) + length (2 digits) + value
 *
 * Tag 63 holds the CRC16-CCITT checksum of everything before it, including the
 * literal "6304" prefix. Everything in this file is pure and dependency free.
 */

/** Tag order used when writing a payload back. */
const TIP_TAGS = ["55", "56", "57"]

/**
 * CRC16-CCITT used by EMVCo (polynomial 0x1021, initial value 0xFFFF).
 *
 * @param {string} input
 * @returns {string} four uppercase hex characters
 */
function crc16(input) {
  let crc = 0xffff
  for (const byte of Buffer.from(String(input), "utf8")) {
    crc ^= byte << 8
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0")
}

/**
 * Parse a TLV string into ordered `[tag, value]` pairs.
 *
 * @param {string} input
 * @returns {Array<[string, string]>}
 */
function parseTLV(input) {
  const value = String(input)
  const out = []
  let i = 0

  while (i < value.length) {
    if (i + 4 > value.length) throw new Error("Invalid QRIS payload: truncated TLV")
    const tag = value.slice(i, i + 2)
    const lengthText = value.slice(i + 2, i + 4)
    const length = Number(lengthText)

    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lengthText) || i + 4 + length > value.length) {
      throw new Error("Invalid QRIS payload: malformed TLV")
    }

    out.push([tag, value.slice(i + 4, i + 4 + length)])
    i += 4 + length
  }

  return out
}

/**
 * Encode a single TLV field.
 *
 * @param {string|number} tag two digit tag
 * @param {string|number} value
 * @returns {string}
 */
function encodeTLV(tag, value) {
  const text = String(value)
  if (!/^\d{2}$/.test(String(tag))) throw new Error("Invalid QRIS tag: " + tag)
  if (text.length > 99) throw new Error(`QRIS tag ${tag} value is longer than 99 characters`)
  return String(tag) + String(text.length).padStart(2, "0") + text
}

/** Trim the CRC field (tag 63) so the body can be parsed. */
function body(payload) {
  const value = String(payload).trim()
  return value.slice(0, -8)
}

/**
 * Check a static QRIS payload and its checksum.
 *
 * @param {string} payload
 * @returns {string|null} error message, or null when valid
 */
function validateQris(payload) {
  if (!payload) return "QRIS payload is empty"
  const value = String(payload).trim()
  if (!value.startsWith("000201")) return "QRIS payload must start with 000201"
  if (value.length < 20) return "QRIS payload is too short"
  if (!value.slice(0, -4).endsWith("6304")) return "QRIS payload has no CRC field (tag 63)"
  if (crc16(value.slice(0, -4)) !== value.slice(-4).toUpperCase()) {
    return "QRIS CRC does not match, check the copied payload"
  }

  try {
    const fields = parseTLV(body(value))
    if (!fields.some(([tag]) => tag === "01")) return "QRIS payload has no tag 01 (point of initiation)"
    if (!fields.some(([tag]) => Number(tag) >= 26 && Number(tag) <= 51)) {
      return "QRIS payload has no merchant account information"
    }
  } catch (error) {
    return error.message
  }

  return null
}

/** Format an amount for tag 54: integers as-is, decimals with two digits. */
function formatAmount(amount) {
  const value = Number(amount)
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

/**
 * Convert a static QRIS payload into a dynamic one with a fixed amount.
 *
 * - tag 01 becomes "12" (dynamic)
 * - tag 54 is set to the amount
 * - old tip tags (55, 56, 57) and the old CRC are removed
 * - optional tip tags are appended when `options.fee` is set
 * - the CRC is recalculated
 *
 * @param {string} payload static QRIS payload
 * @param {number} amount integer amount in rupiah
 * @param {{ feeType?: "fixed"|"percent", fee?: number }} [options]
 * @returns {string} dynamic QRIS payload
 */
function toDynamic(payload, amount, options = {}) {
  const value = Number(amount)
  if (!Number.isFinite(value) || value <= 0) throw new Error("QRIS amount must be a positive number")

  const fields = parseTLV(body(payload)).filter(([tag]) => ![...TIP_TAGS, "54", "63"].includes(tag))

  const initiation = fields.find(([tag]) => tag === "01")
  if (!initiation) throw new Error("QRIS payload has no tag 01 (point of initiation)")
  initiation[1] = "12"

  const extra = [["54", formatAmount(value)]]
  const fee = Number(options.fee || 0)
  if (fee > 0) {
    if (options.feeType === "percent") extra.push(["55", "03"], ["57", formatAmount(fee)])
    else extra.push(["55", "02"], ["56", formatAmount(fee)])
  }

  // Tags 54..57 must be written right after tag 53 and before tag 58.
  const insertAt = fields.findIndex(([tag]) => Number(tag) > 54)
  fields.splice(insertAt < 0 ? fields.length : insertAt, 0, ...extra)

  const encoded = fields.map(([tag, text]) => encodeTLV(tag, text)).join("") + "6304"
  return encoded + crc16(encoded)
}

/**
 * Read the merchant name and city from a QRIS payload.
 *
 * @param {string} payload
 * @returns {{ name: string, city: string }}
 */
function merchantInfo(payload) {
  try {
    const fields = Object.fromEntries(parseTLV(body(payload)))
    return { name: fields["59"] || "", city: fields["60"] || "" }
  } catch {
    return { name: "", city: "" }
  }
}

/**
 * Read the useful fields from a QRIS payload.
 *
 * @param {string} payload
 * @returns {{
 *   type: "static"|"dynamic",
 *   merchantName: string,
 *   merchantCity: string,
 *   postalCode: string,
 *   countryCode: string,
 *   currency: string,
 *   mcc: string,
 *   amount: number|null,
 *   nmid: string|null,
 *   merchantAccount: { tag: string, value: string }|null,
 * }}
 */
function describe(payload) {
  const fields = parseTLV(body(payload))
  const get = (tag) => fields.find(([id]) => id === tag)?.[1]

  const account = fields.find(([tag]) => Number(tag) >= 26 && Number(tag) <= 51) || null
  let nmid = null
  if (account) {
    try {
      nmid = parseTLV(account[1]).find(([tag]) => tag === "02")?.[1] || null
    } catch {
      nmid = null
    }
  }

  return {
    type: get("01") === "12" ? "dynamic" : "static",
    merchantName: get("59") || "",
    merchantCity: get("60") || "",
    postalCode: get("61") || "",
    countryCode: get("58") || "",
    currency: get("53") || "",
    mcc: get("52") || "",
    amount: get("54") ? Number(get("54")) : null,
    nmid,
    merchantAccount: account ? { tag: account[0], value: account[1] } : null,
  }
}

/**
 * True when tag 01 is "12" (dynamic QRIS).
 *
 * @param {string} payload
 * @returns {boolean}
 */
function isDynamic(payload) {
  try {
    return parseTLV(body(payload)).find(([tag]) => tag === "01")?.[1] === "12"
  } catch {
    return false
  }
}

/**
 * Extract amounts from a payment notification text.
 *
 * Handles formats such as:
 *
 *   "You received Rp10.001"
 *   "Payment of IDR 10,071 succeeded"
 *   "Pembayaran sebesar 25.001 berhasil"
 *
 * @param {string} text
 * @returns {number[]} unique amounts, in order of appearance
 */
function amountsIn(text) {
  const out = new Set()
  const value = String(text || "")
  const re = /(?:rp\.?|idr|sebesar|senilai|nominal|amount|total)\s*[:=]?\s*([0-9][0-9.,]*)/gi

  for (const match of value.matchAll(re)) {
    const raw = match[1]
    // "10.071" and "10,071" are thousands separators, "10.071,00" is a decimal amount.
    const normalized = raw.replace(/[.,]\d{2}$/, "").replace(/[.,]/g, "")
    const amount = Number(normalized)
    if (Number.isSafeInteger(amount) && amount > 0) out.add(amount)
  }

  return [...out]
}

module.exports = {
  crc16,
  parseTLV,
  encodeTLV,
  validateQris,
  toDynamic,
  merchantInfo,
  describe,
  isDynamic,
  amountsIn,
  formatAmount,
}
