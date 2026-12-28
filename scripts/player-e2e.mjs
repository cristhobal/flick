// End-to-end checks of the TV player against a stand-in for the Android app's
// native player (window.VicioTV), in headless Chrome. The page and the library come
// from a running VICIO server (the TV build: `VICIO_TV_BUILD=1 astro build`, then
// scripts/tv-server.mjs); nothing here touches a real device.
//
//   node scripts/player-e2e.mjs [http://127.0.0.1:4321/?tv]
//   CHROME=/path/to/chrome node scripts/player-e2e.mjs
//
// Covers: autoplay on open (no Play press), cold start to first frame, a single
// load per open, the resume point handed to the player, seeking, playing on for a
// while (progress saved as it goes), the native player failing (fallback without a
// crash), reading the next episode ahead near the end, and closing (player stopped,
// progress saved). Each check prints PASS/FAIL/SKIP; the exit code is the failures.
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const URL_ = process.argv[2] || "http://127.0.0.1:4321/?tv"
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe"
const PORT = 9400 + Math.floor(Math.random() * 400)
const READY_MS = 2500 // how long the stand-in "decodes" before its first frame

// The native player's stand-in: the bridge calls the page makes, logged, and the
// state events the real one sends back (buffering → ready → playing, a clock).
const MOCK = `(() => {
  const log = (window.__nlog = [])
  const t0 = performance.now()
  const L = (m) => log.push(Math.round(performance.now() - t0) + " " + m)
  const dec = (mime) => [{ name: "c2.mock." + mime, hardware: true, maxWidth: 4096, maxHeight: 2304, fps1080: 120, fps2160: 60, tenBit: true }]
  const caps = { video: { "video/avc": dec("avc"), "video/hevc": dec("hevc"), "video/x-vnd.on2.vp9": dec("vp9") }, audio: { platform: ["audio/mp4a-latm", "audio/opus", "audio/vorbis", "audio/flac", "audio/mpeg", "audio/raw"], ffmpeg: ["audio/ac3", "audio/eac3", "audio/vnd.dts", "audio/true-hd"], passthrough: [] }, sdk: 34, model: "mock" }
  let st = { type: "state", state: "idle", position: 0, duration: 0, buffered: 0, playWhenReady: false, playing: false, rate: 1, width: 0, height: 0, dropped: 0 }
  let timer = 0, ready = 0
  const emit = () => window.__vicioNative && window.__vicioNative({ ...st })
  const tick = () => { if (st.playing) st.position += 0.25; emit() }
  window.VicioTV = {
    source: () => "pc", introShown() {}, takeLaunchPath: () => "",
    nativeCapabilities: () => JSON.stringify(caps),
    nativeLoad(url, start, audio, subIdx, subId, play) {
      L("load play=" + play + " start=" + start + " audio=" + audio + " url=" + url)
      clearInterval(timer); clearTimeout(ready)
      st = { ...st, state: "buffering", position: start, playWhenReady: play, playing: false }
      setTimeout(emit, 50)
      ready = setTimeout(() => { st = { ...st, state: "ready", duration: 1400, width: 1920, height: 1080, buffered: start + 30, playing: st.playWhenReady }; L("ready playing=" + st.playing); emit(); timer = setInterval(tick, 250) }, window.__mockReadyMs || ${READY_MS})
    },
    nativePlay() { L("PLAY"); st = { ...st, playWhenReady: true, playing: st.state === "ready" }; emit() },
    nativePause() { L("PAUSE"); st = { ...st, playWhenReady: false, playing: false }; emit() },
    nativeSeek(s) { L("seek " + s); st = { ...st, position: s, state: "buffering" }; emit(); setTimeout(() => { st = { ...st, state: "ready", buffered: s + 30 }; emit() }, 300) },
    nativeSetRate() {}, nativeSetVolume() {}, nativeSelectAudio(i) { L("selAudio " + i) }, nativeSelectSubtitle(i) { L("selSub " + i) },
    nativeSetRect() {}, nativeStop() { L("stop"); clearInterval(timer); clearTimeout(ready) },
    nativePrewarm(url) { L("prewarm " + url) },
  }
})()`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const profile = mkdtempSync(join(tmpdir(), "vicio-e2e-"))
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--window-size=1920,1080", "about:blank"], { stdio: "ignore" })
let targets
for (let i = 0; i < 80; i++) {
  try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); if (targets.some((t) => t.type === "page")) break } catch {}
  await sleep(250)
}
const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl)
await new Promise((r) => ws.addEventListener("open", r, { once: true }))
let id = 0
const pending = new Map()
const errors = []
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  else if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description?.slice(0, 200) ?? m.params.exceptionDetails.text)
})
const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); ws.send(JSON.stringify({ id: n, method, params })) })
const js = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value
const enter = async () => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" })
  await sleep(80)
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
}
const key = async (name, code) => {
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code: name, windowsVirtualKeyCode: code })
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code })
}
const log = () => js("window.__nlog || []")
const waitFor = async (pred, ms) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await pred()) return true; await sleep(100) }
  return false
}
const player = () => js(`(() => { const v = document.querySelector("video[data-native-video]") || document.querySelector("video");
  return v && { paused: v.paused, time: v.currentTime, duration: v.duration, native: v.hasAttribute("data-native-video"), pauseCard: !!document.querySelector("[data-player-pause-card]") } })()`)
const progress = () => js(`JSON.parse(localStorage.getItem("vicio-watch-progress") || "{}")`)

let failures = 0
const result = (name, ok, detail = "") => {
  if (ok === null) console.log(`SKIP  ${name}${detail ? " — " + detail : ""}`)
  else { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); if (!ok) failures++ }
}

async function openHome() {
  await send("Page.navigate", { url: URL_ })
  await waitFor(() => js("!!window.__vicioReady && !document.getElementById('vicio-intro')"), 30000)
  await sleep(1000)
}
/** Opens what the home screen's first focus plays (the hero: resume or play). */
async function openPlayer() {
  await js("window.__nlog && (window.__nlog.length = 0)")
  const t0 = Date.now()
  await enter()
  const loaded = await waitFor(async () => (await log()).some((l) => / load /.test(l)), 15000)
  return { loaded, t0, tLoad: Date.now() }
}

try {
  await send("Emulation.setDeviceMetricsOverride", { width: 960, height: 540, deviceScaleFactor: 2, mobile: false })
  await send("Page.enable")
  await send("Runtime.enable")
  await send("Emulation.setFocusEmulationEnabled", { enabled: true })
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK })

  // ---- Cold start: autoplay, first frame, one load ----
  await openHome()
  const first = await openPlayer()
  result("opens the native player", first.loaded)
  if (!first.loaded) throw new Error("the player never opened: " + JSON.stringify(await log()))
  const loadLine = (await log()).find((l) => / load /.test(l))
  const url = / url=(\S+)/.exec(loadLine)?.[1]
  result("autoplay: opened playing, no Play press needed", / play=true /.test(loadLine), loadLine.replace(/ url=.*/, ""))
  const playing = await waitFor(async () => { const p = await player(); return p && !p.paused && p.time > (Number(/ start=([\d.]+)/.exec(loadLine)[1]) + 0.2) }, READY_MS + 4000)
  result("first frame: playing once the player is ready", playing, `${Date.now() - first.tLoad} ms after load (stand-in decodes for ${READY_MS} ms)`)
  result("no extra play() over the bridge", !(await log()).some((l) => / PLAY$/.test(l)))
  const shown = await player()
  result("no pause card while playing", shown && !shown.pauseCard)

  // ---- Paused for a while: the pause screen, whole, and OK goes on ----
  // (While the controls of the start are up, OK is for the one with the focus.)
  await waitFor(() => js(`getComputedStyle(document.querySelector("[data-player-controls]")).opacity === "0"`), 6000)
  await enter()
  const card = await waitFor(async () => (await player())?.pauseCard, 8000)
  const outside = card && await js(`(() => { const card = document.querySelector("[data-player-pause-card]").getBoundingClientRect();
    return [...document.querySelectorAll("[data-player-pause-card] :is(h2, h3, p, img)")].map((e) => [e, e.getBoundingClientRect()])
      .filter(([, r]) => r.right > card.right || r.bottom > card.bottom || r.left < card.left).map(([e]) => e.textContent.slice(0, 20)) })()`)
  result("paused: the pause screen comes in, all of it inside", card && outside.length === 0, card ? outside.join(", ") : "it never came")
  await enter()
  const resumed = await waitFor(async () => { const p = await player(); return p && !p.paused && !p.pauseCard }, 3000)
  result("OK resumes and it leaves", resumed)

  // ---- Seek ----
  const before = (await player()).time
  await js(`(() => { const v = document.querySelector("video"); v.currentTime = v.currentTime + 60; return 1 })()`)
  const sought = await waitFor(async () => (await log()).some((l) => / seek /.test(l)), 3000)
  await sleep(800)
  const after = await player()
  result("seek reaches the player and playback goes on", sought && after.time >= before + 59 && !after.paused, `${before.toFixed(1)} → ${after.time.toFixed(1)}`)

  // ---- Timeline arrows: frame carousel, one seek once the presses stop ----
  await key("ArrowUp", 38)
  await sleep(300)
  await js(`(() => { document.querySelector("[data-player-timeline-input]").focus(); return 1 })()`)
  const seeksBefore = (await log()).filter((l) => / seek /.test(l)).length
  const from = (await player()).time
  for (let i = 0; i < 3; i++) { await key("ArrowRight", 39); await sleep(150) }
  const carousel = await js(`(() => { const c = document.querySelector("[data-player-timeline-carousel]"); return c && { slots: c.children.length, frames: c.querySelectorAll("img").length, label: c.innerText.trim() } })()`)
  const seeksDuring = (await log()).filter((l) => / seek /.test(l)).length - seeksBefore
  result("timeline arrows show the frame carousel", Boolean(carousel && carousel.slots === 7 && carousel.frames >= 4), JSON.stringify(carousel))
  await send("Page.captureScreenshot", { format: "png" }).then((r) => process.env.E2E_SHOT && import("node:fs").then((fs) => fs.writeFileSync(process.env.E2E_SHOT, Buffer.from(r.result.data, "base64"))))
  result("no seek while the presses go on", seeksDuring === 0, `${seeksDuring} seeks`)
  await sleep(1300)
  const seekLines = (await log()).filter((l) => / seek /.test(l)).slice(seeksBefore)
  const landed = Number(/ seek ([\d.]+)/.exec(seekLines[0] || "")?.[1])
  result("one seek, 30 s on, once they stop", seekLines.length === 1 && Math.abs(landed - (from + 30)) < 2, `${from.toFixed(1)} → ${seekLines.join(", ")}`)
  await sleep(1800)
  result("carousel gone afterwards", !(await js(`!!document.querySelector("[data-player-timeline-carousel]")`)))

  // ---- Playing on: progress saved as it goes, still one load ----
  await sleep(11000)
  const saved = Object.values(await progress()).sort((a, b) => b.updatedAt - a.updatedAt)[0]
  const now = await player()
  result("progress saved while playing", saved && Math.abs(saved.currentTime - now.time) < 12, saved ? `saved ${saved.currentTime.toFixed(1)} at ${now.time.toFixed(1)}` : "nothing saved")
  result("a single load per open (no duplicate initialisation)", (await log()).filter((l) => / load /.test(l)).length === 1)

  // ---- "Skip intro/recap" takes the focus as it shows, OK presses it ----
  const skipButton = `[...document.querySelectorAll("[data-player-root] button")].find((b) => /^(Saltar|Skip)/.test(b.textContent.trim()))`
  let skipShown = null
  for (let t = 0; t <= 420 && !skipShown; t += 20) {
    await js(`(() => { const v = document.querySelector("video"); v.currentTime = ${t}; return 1 })()`)
    await sleep(700)
    skipShown = await js(`(() => { const b = ${skipButton}; return b ? { label: b.textContent.trim(), focused: document.activeElement === b, time: document.querySelector("video").currentTime } : null })()`)
  }
  if (!skipShown) result("skip button focused as it shows", null, "no skip marker in the first 7 minutes of this title")
  else {
    result("skip button focused as it shows", skipShown.focused, skipShown.label)
    await enter()
    await sleep(800)
    const afterSkip = await js(`(() => ({ time: document.querySelector("video").currentTime, gone: !(${skipButton}) }))()`)
    result("OK on it skips", afterSkip.gone && afterSkip.time > skipShown.time + 5, `${skipShown.time.toFixed(1)} → ${afterSkip.time.toFixed(1)}`)
  }

  // ---- Next episode read ahead near the end ----
  await js(`(() => { const v = document.querySelector("video"); v.currentTime = v.duration - 200; return 1 })()`)
  const warmed = await waitFor(async () => (await log()).some((l) => / prewarm /.test(l)), 4000)
  const isEpisode = /\/(series|anime)\//.test(await js("location.pathname")) || /Temporada|Season|S\d+E\d+/i.test(decodeURIComponent(url || ""))
  if (warmed) result("next episode read ahead near the end", true, (await log()).find((l) => / prewarm /.test(l)).replace(/^.* prewarm /, "").slice(-60))
  else result("next episode read ahead near the end", isEpisode ? false : null, isEpisode ? "no prewarm" : "a movie: no next episode")

  // ---- Close: player stopped, exact spot saved ----
  const at = (await player()).time
  await js("history.back()")
  const stopped = await waitFor(async () => (await log()).some((l) => / stop$/.test(l)), 5000)
  const last = Object.values(await progress()).sort((a, b) => b.updatedAt - a.updatedAt)[0]
  result("closing stops the native player", stopped)
  result("closing saves the exact spot", last && Math.abs(last.currentTime - at) < 2, last ? `${last.currentTime.toFixed(1)} vs ${at.toFixed(1)}` : "nothing saved")

  // ---- Resume: reopening hands the player that spot ----
  await openHome()
  const again = await openPlayer()
  const reload = (await log()).find((l) => / load /.test(l)) || ""
  const reUrl = / url=(\S+)/.exec(reload)?.[1]
  const start = Number(/ start=([\d.]+)/.exec(reload)?.[1])
  if (!again.loaded) result("resume: reopened at the saved spot", false, "player not reopened")
  else if (reUrl !== url) result("resume: reopened at the saved spot", null, "the home screen opened another title")
  else result("resume: reopened at the saved spot", last && Math.abs(start - last.currentTime) < 1.5, `start=${start}`)

  // ---- The native player failing: fallback, no crash ----
  await waitFor(async () => { const p = await player(); return p && !p.paused }, READY_MS + 3000)
  await js(`window.__vicioNative && window.__vicioNative({ type: "error", message: "mock decoder failure" })`)
  const fellBack = await waitFor(async () => (await log()).some((l) => / stop$/.test(l)), 4000)
  await sleep(1000)
  const alive = await js("!!document.querySelector('video')")
  result("native failure: native player released, page keeps working", fellBack && alive)

  result("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "))
} catch (error) {
  failures++
  console.log("FAIL  run aborted —", error.message)
} finally {
  await send("Browser.close").catch(() => {})
  setTimeout(() => {
    chrome.kill()
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
    process.exit(failures)
  }, 400)
}
