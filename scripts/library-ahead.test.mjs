// node --test scripts/library-ahead.test.mjs
// What the web and the phone load ahead (src/lib/library-ahead.ts), run as it is.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const src = new URL("../src/", import.meta.url)
registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@/")) return next(specifier, context)
    return { url: new URL(specifier.slice(2) + (/\.mjs$/.test(specifier) ? "" : ".ts"), src).href, shortCircuit: true }
  },
  load(url, context, next) {
    if (!url.startsWith(src.href) || !url.endsWith(".ts")) return next(url, context)
    const source = readFileSync(fileURLToPath(url), "utf8").replaceAll("import.meta.env", "globalThis.__env")
    return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true }
  },
})
globalThis.__env = { PUBLIC_TMDB_TOKEN: "x.eyJhdWQiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiJ9.x" }
globalThis.__VICIO_LOCAL__ = true

// The browser: images that come when told, and a connection to choose.
const asked = []
let answer = (image) => setTimeout(() => image.onload?.(), 0)
globalThis.Image = class { set src(url) { if (url) { asked.push(url); answer(this) } } }
let phone = false
globalThis.window = { innerWidth: 1536, innerHeight: 864, setTimeout, clearTimeout, matchMedia: () => ({ matches: phone }) }
globalThis.document = { hidden: false, addEventListener() {} }
globalThis.location = { hostname: "playvicio.example" }
globalThis.screen = { width: 390, height: 844 }
let connection
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { get connection() { return connection } } })
// The PC's answer: every title, with one actor each.
const titles = []
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("/api/")) return new Response("{}")
  assert.match(String(url), /^\/api\/titles\?/)
  const list = JSON.parse(init.body)
  titles.push(list.map(([type, id]) => `${type}/${id}`))
  return new Response(JSON.stringify(list.map(([, id]) => ({ id, credits: { cast: [{ id: id * 10, name: "A", profile_path: `/a${id}.jpg` }], crew: [] }, videos: { results: [] } }))))
}
const { aimAtTitle, artworkBudget, holdLibraryAhead, isHere, libraryAhead, orderTitles } = await import("../src/lib/library-ahead.ts")

const movie = (id, more) => ({ id: `m${id}`, tmdbId: id, title: `T${id}`, type: "movie", backdropPath: `/b${id}.jpg`, posterPath: `/p${id}.jpg`, ...more })
const url = (size, path) => `https://image.tmdb.org/t/p/${size}${path}`
/** Until nothing else is being asked for. */
async function settle() {
  for (let before = -1; before !== asked.length; ) {
    before = asked.length
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
}
const ids = (movies) => movies.map(({ id }) => id)

test("lo que está a la vista primero, cada título una vez y un episodio por su serie", () => {
  const series = movie(5, { type: "series" })
  const episode = movie(5, { id: "s5e2", type: "series", seriesTitle: "T5" })
  const { first, rest } = orderTitles([movie(2), episode, movie(2)], [movie(1), episode, movie(2), series, movie(3), movie(0)])
  assert.deepEqual([ids(first), ids(rest)], [["m2", "m5"], ["m1", "m3"]])
  assert.deepEqual(ids(orderTitles([movie(1)], [movie(1), movie(2), movie(3)], 2).rest), ["m2"])
})

test("cuánto se baja según la conexión", () => {
  const budget = (net, hostname = "playvicio.example", isPhone = false) => {
    connection = net; phone = isPhone; location.hostname = hostname
    return artworkBudget()
  }
  assert.equal(budget(undefined), "all")
  assert.equal(budget({ effectiveType: "4g" }), "all")
  assert.equal(budget({ type: "wifi" }, undefined, true), "all")
  assert.equal(budget(undefined, undefined, true), "some") // un iPhone no lo dice
  assert.equal(budget(undefined, "192.168.1.20", true), "all") // salvo que esté en casa
  assert.equal(budget(undefined, "100.64.0.1", true), "some") // Tailscale: desde donde sea
  assert.equal(budget({ type: "cellular" }), "some")
  assert.equal(budget({ effectiveType: "3g" }), "some")
  assert.equal(budget({ effectiveType: "2g" }), "texts")
  assert.equal(budget({ saveData: true, type: "wifi" }), "texts")
  budget(undefined)
})

test("la entrada espera lo que está a la vista; el resto y lo nuevo llegan solos, sin repetir", async () => {
  const progress = []
  const library = [movie(11), movie(12), movie(13)]
  await libraryAhead({ inSight: [library[0]], all: library, lang: "es" }, (done) => progress.push(done))
  assert.deepEqual(titles[0], ["movie/11"])
  assert.equal(progress.at(-1), 1)
  assert.ok(isHere(url("w1280", "/b11.jpg")))
  await settle()
  assert.deepEqual(titles, [["movie/11"], ["movie/12", "movie/13"]])
  for (const id of [11, 12, 13]) for (const image of [url("w1280", `/b${id}.jpg`), url("w500", `/p${id}.jpg`), url("w185", `/a${id}.jpg`)]) assert.ok(isHere(image), image)

  const before = asked.length
  await libraryAhead({ inSight: [library[0]], all: [...library, movie(14)], lang: "es" })
  await settle()
  assert.deepEqual(titles.slice(2), [["movie/14"]])
  assert.ok(asked.slice(before).length > 0 && asked.slice(before).every((image) => /14\.jpg$/.test(image)))
})

test("con datos móviles, del resto solo una imagen chica; con ahorro de datos, ninguna", async () => {
  connection = { type: "cellular" }
  let before = asked.length
  await libraryAhead({ inSight: [movie(21)], all: [movie(21), movie(22)], lang: "es" })
  await settle()
  assert.deepEqual(asked.slice(before).filter((image) => /22\.jpg$/.test(image)), [url("w342", "/p22.jpg"), url("w300", "/b22.jpg")])
  connection = { saveData: true }
  before = asked.length
  await libraryAhead({ inSight: [movie(31)], all: [movie(31), movie(32)], lang: "es" })
  await settle()
  assert.equal(asked.length, before)
  assert.deepEqual(titles.slice(-2), [["movie/31"], ["movie/32"]])
  connection = undefined
})

test("lo de la ficha que se abre sale en el acto y lo demás espera", async () => {
  const kept = answer
  const waiting = []
  answer = (image) => waiting.push(image)
  const all = Array.from({ length: 30 }, (_, i) => movie(100 + i))
  void libraryAhead({ inSight: all, all, lang: "es" })
  const before = asked.length
  aimAtTitle(movie(129), "es")
  assert.deepEqual(asked.slice(before), [url("w300", "/b129.jpg"), url("w1280", "/b129.jpg"), url("w500", "/p129.jpg")])
  // Una de las de fondo termina: no empieza otra hasta que esté la ficha.
  waiting.shift().onload()
  assert.equal(asked.length, before + 3)
  answer = kept
  for (const image of waiting) image.onload?.()
  await settle()
  assert.ok(isHere(url("w1280", "/b110.jpg")))
})

test("al poner una película se corta lo que venía en camino, y al salir se retoma", async () => {
  const kept = answer
  const waiting = []
  answer = (image) => waiting.push(image)
  const all = Array.from({ length: 12 }, (_, i) => movie(200 + i))
  const opening = libraryAhead({ inSight: all, all, lang: "es" })
  assert.ok(waiting.length > 1)
  holdLibraryAhead(true)
  assert.ok(waiting.every((image) => image.onload === null))
  answer = kept
  holdLibraryAhead(false)
  await opening
  assert.ok(all.every(({ tmdbId }) => isHere(url("w1280", `/b${tmdbId}.jpg`))))
})

test("mientras se ve una película no se baja nada; una imagen que falla no frena a las demás", async () => {
  holdLibraryAhead(true)
  const before = asked.length
  const opening = libraryAhead({ inSight: [movie(41)], all: [movie(41), movie(42)], lang: "es" })
  await settle()
  assert.equal(asked.length, before)
  answer = (image) => setTimeout(() => (asked.length % 2 ? image.onerror?.() : image.onload?.()), 0)
  holdLibraryAhead(false)
  await opening
  await settle()
  assert.ok(asked.slice(before).some((image) => /b42\.jpg$/.test(image)))
})
