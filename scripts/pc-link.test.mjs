// VICIO WEB ↔ PC (src/lib/pc-link.ts), with a pretend browser.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { beforeEach, mock, test } from "node:test"
import { fileURLToPath } from "node:url"

// Vite's part: the `@/` alias and the build's constants.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@/lib/tv") return { url: "data:text/javascript,export const isVicioApp = () => globalThis.__app", shortCircuit: true }
    if (specifier === "@/lib/opening") return { url: "data:text/javascript,export const openingMark = () => globalThis.__mark ?? ''; export const releaseOpening = () => globalThis.__released++", shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.includes("/src/lib/pc-link.ts")) return next(url, context)
    const source = readFileSync(fileURLToPath(url.split("?")[0]), "utf8").replaceAll("import.meta.env", "globalThis.__env")
    return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true }
  },
})

const PC = "mi-pc.tail0000.ts.net"
const WEB = "https://playvicio.vercel.app"
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)))

let page
let loads = 0

/** Opens the page at `url`; `pc` is what the PC answers ({ disk } or an Error). */
async function open(url, { linked, pc = { disk: true }, accept = true, app = false, local = false, home, mark, stored = {} } = {}) {
  const target = new URL(url)
  const storage = new Map([...(linked ? [["vicio-pc", linked]] : []), ...Object.entries(stored)])
  page = { went: null, asked: [], confirms: [], storage, pc, listeners: {} }
  const location = {
    get hash() { return target.hash },
    pathname: target.pathname,
    search: target.search,
    hostname: target.hostname,
    replace: (to) => (page.went = to),
  }
  const on = (type, listener) => (page.listeners[type] ??= []).push(listener)
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  define("__env", { DEV: false, PUBLIC_VICIO_PC: home })
  define("__VICIO_LOCAL__", local)
  define("__app", app)
  define("__mark", mark)
  define("__released", 0)
  define("location", location)
  define("localStorage", {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  })
  define("history", { state: null, replaceState: (_state, _title, to) => { page.address = to; target.hash = "" } })
  define("document", { hidden: false, addEventListener: on })
  define("window", {
    addEventListener: on,
    setInterval: (...args) => setInterval(...args),
    confirm: (message) => { page.confirms.push(message); return accept },
  })
  define("fetch", async (to) => {
    page.asked.push(String(to))
    if (page.pc instanceof Error) throw page.pc
    return { json: async () => page.pc }
  })
  const module = await import(`../src/lib/pc-link.ts?${++loads}`)
  return module
}

beforeEach(() => {
  mock.timers.reset()
  mock.timers.enable({ apis: ["setInterval"] })
})

test("la web que conoce el PC lo busca sola, sin enlace ni pregunta propia", async () => {
  ;(await open(`${WEB}/movie/438631-duna`, { home: PC })).startPcLink()
  await settle()
  assert.equal(page.confirms.length, 0)
  assert.equal(page.went, `https://${PC}/movie/438631-duna`)
  // Not on the tailnet, or the PC is off: the catalog, as always.
  ;(await open(`${WEB}/`, { home: PC, pc: new TypeError("Failed to fetch") })).startPcLink()
  await settle()
  assert.equal(page.went, null)
  // Back from the PC because its disk went: nothing to confirm either.
  ;(await open(`${WEB}/#pc=${PC}&back`, { home: PC })).startPcLink()
  await settle()
  assert.deepEqual([page.confirms.length, page.asked.length], [0, 0])
})

test("#pc=off también vale para el PC de la web, y un vínculo propio manda sobre él", async () => {
  ;(await open(`${WEB}/#pc=off`, { home: PC })).startPcLink()
  ;(await open(`${WEB}/`, { home: PC, linked: page.storage.get("vicio-pc") })).startPcLink()
  await settle()
  assert.deepEqual(page.asked, [])
  ;(await open(`${WEB}/`, { home: PC, linked: "otro.tail1111.ts.net" })).startPcLink()
  await settle()
  assert.equal(page.went, "https://otro.tail1111.ts.net/")
  ;(await open(`${WEB}/`, { home: "evil.example.com" })).startPcLink()
  await settle()
  assert.deepEqual(page.asked, [])
})

test("al abrir salta aunque ya se haya tocado la página", async () => {
  ;(await open(`${WEB}/`, { home: PC })).startPcLink()
  page.listeners.pointerdown[0]()
  await settle()
  assert.equal(page.went, `https://${PC}/`)
})

test("si el PC estaba la última vez, espera su respuesta antes de mostrar la web", async () => {
  mock.timers.reset()
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] })
  const state = async (promise) => (await Promise.race([promise.then(() => "web"), settle().then(() => "cargando")]))
  // A new browser, or the PC wasn't there: straight to the catalog.
  const fresh = await open(`${WEB}/`, { home: PC, pc: { disk: false } })
  fresh.startPcLink()
  assert.equal(await state(fresh.whenStaying()), "web")
  assert.equal(page.storage.has("vicio-pc-found"), false)

  const found = await open(`${WEB}/`, { home: PC, stored: { "vicio-pc-found": "1" } })
  found.startPcLink()
  assert.equal(await state(found.whenStaying()), "cargando")
  assert.equal(page.went, `https://${PC}/`)
  assert.equal(page.storage.get("vicio-pc-found"), "1")

  const gone = await open(`${WEB}/`, { home: PC, stored: { "vicio-pc-found": "1" }, pc: new TypeError("Failed to fetch") })
  gone.startPcLink()
  await settle()
  assert.equal(await state(gone.whenStaying()), "web")
  assert.equal(page.storage.has("vicio-pc-found"), false)
})

test("un navegador sin vincular nunca busca el PC", async () => {
  ;(await open(`${WEB}/`)).startPcLink()
  mock.timers.tick(120_000)
  await settle()
  assert.deepEqual(page.asked, [])
  assert.equal(page.went, null)
})

test("al vincular pregunta una vez, limpia la dirección y abre la misma página en el PC", async () => {
  ;(await open(`${WEB}/movie/438631-duna?a=1#pc=${PC}`)).startPcLink()
  await settle()
  assert.equal(page.confirms.length, 1)
  assert.equal(page.address, "/movie/438631-duna?a=1")
  assert.deepEqual(page.asked, [`https://${PC}/api/library-status`])
  assert.equal(page.went, `https://${PC}/movie/438631-duna?a=1`)
})

test("si se rechaza el vínculo no se guarda ni se busca", async () => {
  ;(await open(`${WEB}/#pc=${PC}`, { accept: false })).startPcLink()
  await settle()
  assert.equal(page.storage.has("vicio-pc"), false)
  assert.deepEqual(page.asked, [])
})

test("solo acepta equipos de una red de Tailscale", async () => {
  for (const host of ["evil.example.com", "a.b.ts.net.evil.com", "ts.net", "x.ts.net/evil", "user@a.b.ts.net"]) {
    ;(await open(`${WEB}/#pc=${encodeURIComponent(host)}`)).startPcLink()
    await settle()
    assert.deepEqual([page.confirms.length, page.storage.size, page.asked.length], [0, 0, 0], host)
  }
  // Nor one written straight into the browser's storage.
  ;(await open(`${WEB}/`, { linked: "evil.example.com" })).startPcLink()
  await settle()
  assert.deepEqual(page.asked, [])
})

test("ya vinculado no vuelve a preguntar, y #pc=off lo desvincula", async () => {
  ;(await open(`${WEB}/#pc=${PC}`, { linked: PC })).startPcLink()
  await settle()
  assert.equal(page.confirms.length, 0)
  assert.equal(page.went, `https://${PC}/`)
  ;(await open(`${WEB}/#pc=off`, { linked: PC })).startPcLink()
  await settle()
  assert.equal(page.storage.get("vicio-pc"), "off")
  assert.deepEqual(page.asked, [])
  assert.equal(page.went, null)
})

test("sin disco o con el PC apagado se queda en la web, y salta cuando vuelve", async () => {
  for (const pc of [{ disk: false }, new TypeError("Failed to fetch")]) {
    ;(await open(`${WEB}/`, { linked: PC, pc })).startPcLink()
    await settle()
    assert.equal(page.went, null)
    page.pc = { disk: true }
    mock.timers.tick(30_000)
    await settle()
    assert.equal(page.went, `https://${PC}/`)
  }
})

test("recién llegado desde el PC no pregunta de inmediato", async () => {
  ;(await open(`${WEB}/#pc=${PC}&back`, { linked: PC })).startPcLink()
  await settle()
  assert.deepEqual(page.asked, [])
  mock.timers.tick(30_000)
  await settle()
  assert.equal(page.asked.length, 1)
})

test("no cambia de página mientras se usa ni durante un tráiler", async () => {
  ;(await open(`${WEB}/`, { linked: PC, pc: { disk: false } })).startPcLink()
  await settle()
  page.pc = { disk: true }
  page.listeners.pointerdown[0]()
  mock.timers.tick(30_000)
  await settle()
  assert.equal(page.went, null)
  ;(await open(`${WEB}/watch/movie/438631-duna`, { linked: PC })).startPcLink()
  await settle()
  assert.deepEqual(page.asked, [])
})

test("las apps y la página del PC no buscan nada", async () => {
  ;(await open(`${WEB}/`, { linked: PC, app: true })).startPcLink()
  ;(await open(`https://${PC}/`, { linked: PC, local: true })).startPcLink()
  await settle()
  assert.deepEqual(page.asked, [])
})

test("sin disco, la página del PC pasa a la web en el mismo título", async () => {
  const viaTailscale = await open(`https://${PC}/movie/438631-duna`, { local: true })
  assert.equal(viaTailscale.hasWebCatalog(), true)
  assert.equal(await viaTailscale.openWebCatalog(), true)
  assert.equal(page.went, `${WEB}/movie/438631-duna#pc=${PC}&back`)

  const atHome = await open("http://192.168.1.10:4321/", { local: true })
  await atHome.openWebCatalog()
  assert.equal(page.went, `${WEB}/`)

  const offline = await open(`https://${PC}/`, { local: true, pc: new TypeError("Failed to fetch") })
  assert.equal(await offline.openWebCatalog(), false)
  assert.equal(page.went, null)

  assert.equal((await open(`https://${PC}/`, { local: true, app: true })).hasWebCatalog(), false)
})

test("la pantalla de carga sigue en la página que se queda, no empieza otra vez", async () => {
  mock.timers.reset()
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] })
  const start = async (...args) => {
    ;(await open(...args)).startPcLink()
    await settle()
  }
  const found = { "vicio-pc-found": "1" }
  await start(`${WEB}/`, { home: PC, stored: found, mark: "vicio-intro=0,0,0" })
  assert.equal(page.went, `https://${PC}/#vicio-intro=0,0,0`)
  assert.equal(__released, 0) // se va: la V no llega a moverse aquí
  await start(`${WEB}/`, { home: PC, stored: found, pc: { disk: false } })
  assert.deepEqual([page.went, __released], [null, 1])
  await start(`${WEB}/`)
  assert.equal(__released, 1) // sin PC que buscar, parte de inmediato
  const { openWebCatalog } = await open(`https://${PC}/`, { local: true, mark: "vicio-intro=5,900,0" })
  await openWebCatalog()
  assert.equal(page.went, `${WEB}/#pc=${PC}&back&vicio-intro=5,900,0`)
})
