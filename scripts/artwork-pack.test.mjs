// node --test scripts/artwork-pack.test.mjs
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { handleArtwork, parseImage } from "./artwork-pack.mjs"

const A = "/w342/3icyRAqgakNcQn6aDVz9libFmBA.jpg"
const B = "/w1920_and_h1080_bestv2/abcdefghijklmnop.jpg"
const MISSING = "/w185/zzzzzzzzzzzzzzzz.jpg"

function unpack(buffer) {
  const images = new Map()
  for (let at = 0; at < buffer.length; ) {
    const nameLength = buffer.readUInt16BE(at)
    const name = buffer.toString("utf8", at + 2, at + 2 + nameLength)
    const size = buffer.readUInt32BE(at + 2 + nameLength)
    at += 6 + nameLength
    images.set(name, buffer.subarray(at, at + size))
    at += size
  }
  return images
}

async function ask(body, { load, method = "POST", path = "/api/artwork" } = {}) {
  const server = createServer((req, res) => handleArtwork(req, res, () => { res.statusCode = 404; res.end() }, load))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body })
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()) }
  } finally {
    server.close()
  }
}

test("only TMDB's own image names", () => {
  assert.deepEqual(parseImage(A), { path: A, size: "w342", file: "3icyRAqgakNcQn6aDVz9libFmBA.jpg" })
  assert.ok(parseImage(B))
  for (const bad of ["/w342/../../.env", "/w342/..%2f.env", "//evil.com/a.jpg", "/original/abcdefghijklmnop.jpg", "/w342/abcdefghijklmnop.js", "", null, 3, {}])
    assert.equal(parseImage(bad), null)
})

test("every image, whole, and the ones it couldn't get as empty", async () => {
  const images = { [A]: Buffer.alloc(300_000, 7), [B]: Buffer.from([1, 2, 3]) }
  const asked = []
  const { status, body } = await ask(JSON.stringify([A, B, MISSING, "/etc/passwd"]), {
    load: async ({ path }, keep) => { asked.push([path, keep]); return images[path] ?? null },
  })
  assert.equal(status, 200)
  const got = unpack(body)
  assert.deepEqual([...got.keys()].sort(), [A, B, MISSING].sort())
  assert.ok(got.get(A).equals(images[A]))
  assert.ok(got.get(B).equals(images[B]))
  assert.equal(got.get(MISSING).length, 0)
  assert.ok(asked.every(([, keep]) => keep === true))
})

test("many images arrive though the reader is slower", async () => {
  const paths = Array.from({ length: 400 }, (_, i) => `/w342/image${String(i).padStart(12, "0")}.jpg`)
  const { body } = await ask(JSON.stringify(paths), { load: async () => Buffer.alloc(50_000, 1) })
  assert.equal(unpack(body).size, 400)
})

test("?once doesn't keep them", async () => {
  let kept = null
  await ask(JSON.stringify([A]), { path: "/api/artwork?once", load: async (_, keep) => { kept = keep; return Buffer.from([1]) } })
  assert.equal(kept, false)
})

test("anything else is refused", async () => {
  assert.equal((await ask("nope")).status, 400)
  assert.equal((await ask('{"a":1}')).status, 400)
  assert.equal((await ask(undefined, { method: "GET" })).status, 405)
  assert.equal((await ask("[]", { path: "/api/other" })).status, 404)
})
