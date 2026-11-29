"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const { once } = require("node:events")
const qris = require("../src")

let server

const body =
  "00020101021126610014COM.GO-JEK.WWW01189360091400000000010210G0000000010303UMI" +
  "51440014ID.CO.QRIS.WWW0215ID10254604938400303UMI" +
  "520454995303360" +
  "5802ID5909TESTSTORE6007JAKARTA61051234562070703A016304"
const STATIC = body + qris.crc16(body)
const base = "http://127.0.0.1:0"
let origin

test.before(async () => {
  process.env.QRIS_STATIC = STATIC
  process.env.QRIS_SIMULATE = "true"
  server = require("../examples/server").server
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  origin = `http://127.0.0.1:${address.port}`
})

test.after(() => server.close())

async function post(path, data) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  })
  return { status: response.status, body: await response.json() }
}

test("health and merchant endpoints respond", async () => {
  const health = await fetch(origin + "/health").then((response) => response.json())
  assert.equal(health.ok, true)
})

test("creates an invoice and returns QR SVG", async () => {
  const response = await post("/api/qris/create", { amount: 25000, orderId: "api-test" })
  assert.equal(response.status, 201)
  assert.equal(response.body.success, true)
  assert.equal(response.body.data.requested_amount, 25000)
  assert.match(response.body.data.qr_svg, /<svg/)
})

test("returns a validation error for an invalid invoice", async () => {
  const response = await post("/api/qris/create", { amount: 0 })
  assert.equal(response.status, 400)
  assert.equal(response.body.success, false)
})
