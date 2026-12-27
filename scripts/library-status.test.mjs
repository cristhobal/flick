import assert from "node:assert/strict"
import test from "node:test"
import { handleLibraryStatus } from "./library-status.mjs"

function ask({ url = "/api/library-status", method = "GET", origin, disk = true } = {}) {
  const headers = {}
  const res = { statusCode: 200, body: "", setHeader: (name, value) => (headers[name] = value), end: (body = "") => (res.body = body) }
  let passed = false
  handleLibraryStatus({ url, method, headers: origin ? { origin } : {} }, res, () => (passed = true), () => disk)
  return { status: res.statusCode, body: res.body, headers, passed }
}

test("dice si el disco está conectado", () => {
  assert.deepEqual(JSON.parse(ask({ disk: true }).body), { disk: true })
  assert.deepEqual(JSON.parse(ask({ disk: false }).body), { disk: false })
  assert.equal(ask().headers["Cache-Control"], "no-store")
})

test("solo VICIO WEB puede leerlo desde otro origen", () => {
  assert.equal(ask({ origin: "https://playvicio.vercel.app" }).headers["Access-Control-Allow-Origin"], "https://playvicio.vercel.app")
  assert.equal(ask({ origin: "https://otra.example" }).headers["Access-Control-Allow-Origin"], undefined)
  assert.equal(ask({ origin: "https://otra.example", method: "OPTIONS" }).headers["Access-Control-Allow-Private-Network"], undefined)
})

test("deja pasar cualquier otra ruta y no admite escrituras", () => {
  assert.equal(ask({ url: "/api/library-status-2" }).passed, true)
  assert.equal(ask({ url: "/api/local-library" }).passed, true)
  assert.equal(ask({ url: "/api/library-status?x=1" }).passed, false)
  assert.equal(ask({ method: "POST" }).status, 405)
})
