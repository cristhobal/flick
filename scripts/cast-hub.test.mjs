// node --test scripts/cast-hub.test.mjs — the cast hub over real WebSockets:
// clock pings, device list, pairing by code, token check, session relay, drop.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.chdir(mkdtempSync(join(tmpdir(), "vicio-cast-")))
const { handleCastUpgrade } = await import("./cast-hub.mjs")

const server = createServer((_, res) => res.end())
server.on("upgrade", (req, socket) => {
  if (!handleCastUpgrade(req, socket)) socket.destroy()
})
await new Promise((done) => server.listen(0, "127.0.0.1", done))
const url = `ws://127.0.0.1:${server.address().port}/api/cast`

function client(hello) {
  const ws = new WebSocket(url)
  const inbox = []
  const waiters = []
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const index = waiters.findIndex((w) => w.match(message))
    if (index >= 0) waiters.splice(index, 1)[0].done(message)
    else inbox.push(message)
  }
  const api = {
    ws,
    send: (message) => ws.send(JSON.stringify(message)),
    next(type, extra = () => true) {
      const match = (m) => m.type === type && extra(m)
      const found = inbox.findIndex(match)
      if (found >= 0) return Promise.resolve(inbox.splice(found, 1)[0])
      return new Promise((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`no ${type}`)), 3000)
        waiters.push({ match, done: (m) => (clearTimeout(timer), done(m)) })
      })
    },
  }
  return new Promise((done) => {
    ws.onopen = () => {
      api.send(hello)
      done(api)
    }
  })
}

test("pairing, session and relay", async () => {
  const tv = await client({ type: "hello", role: "tv", deviceId: "tv-sala-0001", name: "VICIO TV — Sala", caps: { audioOnPhone: true } })
  await tv.next("welcome")
  const phone = await client({ type: "hello", role: "phone", deviceId: "phone-0000001", name: "Pixel" })
  const list = await phone.next("devices", (m) => m.list.length === 1)
  assert.deepEqual(
    { name: list.list[0].name, paired: list.list[0].paired, audioOnPhone: list.list[0].audioOnPhone },
    { name: "VICIO TV — Sala", paired: false, audioOnPhone: true }
  )

  // Clock ping
  phone.send({ type: "time", id: 1, c: 123 })
  const time = await phone.next("time")
  assert.equal(time.c, 123)
  assert.ok(Math.abs(time.s - Date.now()) < 5000)

  // Not paired: refused
  phone.send({ type: "session-start", tvId: "tv-sala-0001", token: "nope", mode: "phone" })
  assert.equal((await phone.next("session-error")).reason, "unpaired")

  // Pairing: wrong code, then the one the TV shows
  phone.send({ type: "pair", tvId: "tv-sala-0001" })
  const shown = await tv.next("pair-show")
  assert.match(shown.code, /^\d{4}$/)
  assert.equal(shown.phoneName, "Pixel")
  const wrong = shown.code === "0000" ? "0001" : "0000"
  phone.send({ type: "pair-confirm", tvId: "tv-sala-0001", code: wrong })
  assert.equal((await phone.next("pair-error")).reason, "code")
  phone.send({ type: "pair-confirm", tvId: "tv-sala-0001", code: shown.code })
  const { token } = await phone.next("paired")
  assert.ok(token.length > 20)
  await tv.next("pair-hide")

  // Session
  const media = { path: "Peliculas/x.mkv", contentId: "local-x" }
  phone.send({ type: "session-start", tvId: "tv-sala-0001", token, mode: "phone", media, position: 1543.2, playing: true, rate: 1, audioIndex: 1 })
  const created = await phone.next("session-created")
  const prepare = await tv.next("prepare")
  assert.equal(prepare.session, created.session)
  assert.equal(prepare.position, 1543.2)
  assert.deepEqual(prepare.media, media)

  // Relay both ways; a message for another session is dropped
  tv.send({ type: "state", session: created.session, seq: 1, pos: 1543.2, at: 1, playing: false })
  assert.equal((await phone.next("state")).pos, 1543.2)
  phone.send({ type: "cmd", session: created.session, seq: 1, action: "pause" })
  assert.equal((await tv.next("cmd")).action, "pause")
  phone.send({ type: "cmd", session: "other", seq: 2, action: "play" })
  phone.send({ type: "cmd", session: created.session, seq: 3, action: "seek", value: 2400 })
  assert.equal((await tv.next("cmd")).seq, 3)

  // TV drops: phone told; TV back: session resumed
  tv.ws.close()
  await phone.next("peer-lost")
  const tv2 = await client({ type: "hello", role: "tv", deviceId: "tv-sala-0001", name: "VICIO TV — Sala", caps: { audioOnPhone: true } })
  assert.equal((await tv2.next("session-resumed")).session, created.session)
  await phone.next("peer-back")

  // End
  phone.send({ type: "session-end", session: created.session })
  assert.equal((await tv2.next("session-end")).reason, "phone")

  // The phone's app restarts mid-session (back without the session): the TV is
  // told at once, not left paused for the grace period.
  phone.send({ type: "session-start", tvId: "tv-sala-0001", token, mode: "phone", media, position: 10, playing: true, rate: 1 })
  const second = await phone.next("session-created")
  await tv2.next("prepare")
  phone.ws.close()
  const phone2 = await client({ type: "hello", role: "phone", deviceId: "phone-0000001", name: "Pixel" })
  const ended = await tv2.next("session-end")
  assert.equal(ended.session, second.session)
  assert.equal(ended.reason, "phone-restarted")

  // And it can cast again right away (the TV isn't "busy").
  phone2.send({ type: "session-start", tvId: "tv-sala-0001", token, mode: "phone", media, position: 20, playing: true, rate: 1 })
  await phone2.next("session-created")
  assert.equal((await tv2.next("prepare")).position, 20)

  tv2.ws.close()
  phone2.ws.close()
  server.close()
})
