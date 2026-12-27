// node --test scripts/shared-catalog.test.mjs
import assert from "node:assert/strict"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { parseCatalog, sharedCatalog } from "./shared-catalog.mjs"

const CATALOG = { version: 1, lang: "es", library: "{}", savedAt: 1000, movies: [{ id: "movie-1", title: "Duna: ¿parte dos?" }], series: [], anime: [] }

test("solo guarda catálogos completos", () => {
  assert.deepEqual(parseCatalog(JSON.stringify(CATALOG), "es"), CATALOG)
  for (const bad of [{ ...CATALOG, lang: "en" }, { ...CATALOG, movies: [] }, { ...CATALOG, movies: [{ id: 1 }] }, { ...CATALOG, series: null }, { ...CATALOG, savedAt: "hoy" }, null, []]) {
    assert.equal(parseCatalog(JSON.stringify(bad), "es"), null)
  }
  assert.equal(parseCatalog("{", "es"), null)
  assert.equal(parseCatalog(JSON.stringify({ ...CATALOG, savedAt: 9e15 }), "es", 5000).savedAt, 5000)
})

test("lo que deja un dispositivo lo reciben los demás, también tras reiniciar", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vicio-catalog-"))
  let handle = sharedCatalog(dir)
  const server = createServer((req, res) => handle(req, res, () => { res.statusCode = 418; res.end() }))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const at = `http://127.0.0.1:${server.address().port}`
  const status = async (path, options) => (await fetch(at + path, options)).status
  const put = (body, lang = "es") => status(`/api/local-catalog?lang=${lang}`, { method: "PUT", body: JSON.stringify(body) })
  try {
    assert.equal(await status("/otra"), 418)
    assert.equal(await status("/api/local-catalog?lang=es"), 404)
    assert.equal(await status("/api/local-catalog?lang=../x"), 400)
    assert.equal(await put({ ...CATALOG, movies: [] }), 400)
    assert.equal(await put(CATALOG), 204)
    assert.deepEqual(await (await fetch(`${at}/api/local-catalog?lang=es`)).json(), CATALOG)
    handle = sharedCatalog(dir)
    assert.deepEqual(await (await fetch(`${at}/api/local-catalog?lang=es`)).json(), CATALOG)
    assert.deepEqual(await readdir(dir), ["catalog-es.json"])
    // Cut short by a power cut: as if there were none.
    await writeFile(join(dir, "catalog-es.json"), '{"version":1,')
    handle = sharedCatalog(dir)
    assert.equal(await status("/api/local-catalog?lang=es"), 404)
  } finally {
    server.close()
    await rm(dir, { recursive: true })
  }
})
