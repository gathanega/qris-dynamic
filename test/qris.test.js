"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const qris = require("../src")

// Synthetic fixture only. It is not a merchant credential.
const body =
  "00020101021126610014COM.GO-JEK.WWW01189360091400000000010210G0000000010303UMI" +
  "51440014ID.CO.QRIS.WWW0215ID10254604938400303UMI" +
  "520454995303360" +
  "5802ID5909TESTSTORE6007JAKARTA61051234562070703A016304"
const STATIC = body + qris.crc16(body)

test("CRC16 matches CCITT-FALSE", () => {
  assert.equal(qris.crc16("123456789"), "29B1")
})

test("validates a synthetic static QRIS payload", () => {
  assert.equal(qris.validateQris(STATIC), null)
  assert.equal(qris.describe(STATIC).type, "static")
  assert.equal(qris.describe(STATIC).merchantName, "TESTSTORE")
})

test("rejects invalid CRC and non-QRIS input", () => {
  assert.notEqual(qris.validateQris(STATIC.slice(0, -4) + "0000"), null)
  assert.notEqual(qris.validateQris("hello"), null)
})

test("converts static QRIS into valid dynamic QRIS", () => {
  const dynamic = qris.toDynamic(STATIC, 15000)
  assert.equal(qris.validateQris(dynamic), null)
  assert.equal(qris.isDynamic(dynamic), true)
  assert.equal(qris.describe(dynamic).amount, 15000)
  assert.match(dynamic, /540515000/)
  assert.ok(dynamic.indexOf("5405") < dynamic.indexOf("5802"))
})

test("replaces an existing amount and supports fees", () => {
  const dynamic = qris.toDynamic(STATIC, 10000, { feeType: "fixed", fee: 500 })
  assert.equal(qris.describe(dynamic).amount, 10000)
  assert.match(dynamic, /5502025603500/)

  const percent = qris.toDynamic(STATIC, 10000, { feeType: "percent", fee: 1.5 })
  assert.match(percent, /550203/)
  assert.match(percent, /57041\.50/)
  assert.equal(qris.validateQris(percent), null)
})

test("extracts notification amounts", () => {
  assert.deepEqual(qris.amountsIn("You received Rp10.071 and total: 25,001"), [10071, 25001])
})

test("service creates unique invoices and matches notification", () => {
  const service = qris.createQrisService({ staticPayload: STATIC, simulate: false })
  const first = service.createTransaction({ amount: 10000, idempotencyKey: "one" })
  const replay = service.createTransaction({ amount: 10000, idempotencyKey: "one" })
  assert.equal(replay.token, first.token)
  assert.notEqual(service.createTransaction({ amount: 10000 }).amount, first.amount)

  const result = service.ingest({
    app_name: "Test merchant",
    text: `Payment received Rp${first.amount.toLocaleString("id-ID")}`,
    timestamp_ms: Date.now(),
  })
  assert.equal(result.matched, true)
  assert.equal(service.get(first.token).status, "paid")
})

test("service supports manual payment, cancellation, and simulation guard", () => {
  const service = qris.createQrisService({ staticPayload: STATIC })
  const invoice = service.createTransaction({ amount: 3000 })
  assert.throws(() => service.simulatePaid(invoice.token), /disabled/i)
  service.cancel(invoice.token)
  assert.equal(service.get(invoice.token).status, "cancelled")

  const simulated = qris.createQrisService({ staticPayload: STATIC, simulate: true })
  const another = simulated.createTransaction({ amount: 4000 })
  simulated.simulatePaid(another.token)
  assert.equal(simulated.get(another.token).status, "paid")
})
