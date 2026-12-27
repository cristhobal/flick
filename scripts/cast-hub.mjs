// VICIO Cast — the session hub, on the PC that serves the library.
//
// The phone app and the TV app never talk to each other directly: both already
// reach this server (it serves the files they play), so it is where they meet.
// It carries only control and timing — never media. Each player fetches the
// media itself from this same server (the TV the file, the phone only its audio
// track through /api/local-audio), so no video ever crosses the phone.
//
// What it does:
// - Clock: answers {type:"time"} pings with its monotonic time, so every device
//   can map its own clock onto this one (NTP-style, best of several round trips).
//   That shared clock is what "the TV shows second 1543.20 at server time X"
//   means on the phone.
// - Devices: TVs announce themselves; phones get the list (name, online, paired,
//   busy) and updates as it changes.
// - Pairing: a phone that wants a TV asks for a code, the TV shows it on screen,
//   the person types it on the phone. Only then is a token issued (kept here as a
//   hash, in .vicio-data/cast-pairs.json). Every session needs that token.
// - Sessions: phone ↔ TV, with an id; messages are relayed between the two and
//   tagged with the session, so stale ones (an old session, a reconnect) are
//   dropped. Command ordering (seq) is checked by the receiving player.
//
// The WebSocket framing is implemented here (text frames, ping/pong, close):
// small, and no new dependency for the one route that needs it.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs"
import { dirname, resolve } from "node:path"

export const CAST_PATH = "/api/cast"
const PAIRS_FILE = resolve(process.cwd(), ".vicio-data", "cast-pairs.json")
const PAIR_CODE_TTL_MS = 120_000
const MAX_MESSAGE_BYTES = 64 * 1024
// Kept after a device drops, so a Wi-Fi blip resumes the same session.
const SESSION_GRACE_MS = 90_000
const PING_INTERVAL_MS = 15_000

const now = () => performance.timeOrigin + performance.now()

// ---- WebSocket (RFC 6455), server side ----

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

function acceptKey(key) {
  return createHash("sha1").update(key + WS_GUID).digest("base64")
}

function encodeFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

class Connection {
  constructor(socket, onMessage, onClose) {
    this.socket = socket
    this.onMessage = onMessage
    this.onClose = onClose
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.closed = false
    this.alive = true
    socket.setNoDelay(true)
    socket.on("data", (chunk) => this.receive(chunk))
    socket.on("close", () => this.finish())
    socket.on("error", () => this.finish())
    this.pinger = setInterval(() => {
      if (!this.alive) return this.socket.destroy()
      this.alive = false
      this.write(0x9, Buffer.alloc(0))
    }, PING_INTERVAL_MS)
  }

  write(opcode, payload) {
    if (this.closed || this.socket.destroyed) return
    this.socket.write(encodeFrame(opcode, payload))
  }

  send(message) {
    this.write(0x1, Buffer.from(JSON.stringify(message)))
  }

  close() {
    this.write(0x8, Buffer.alloc(0))
    this.socket.end()
    this.finish()
  }

  finish() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.pinger)
    this.onClose()
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.buffer.length < 2) return
      const first = this.buffer[0]
      const second = this.buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < 4) return
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) return
        length = Number(this.buffer.readBigUInt64BE(2))
        offset = 10
      }
      // Clients must mask; anything bigger than a control message is not ours.
      if (!masked || length > MAX_MESSAGE_BYTES) return this.socket.destroy()
      if (this.buffer.length < offset + 4 + length) return
      const mask = this.buffer.subarray(offset, offset + 4)
      const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + length))
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      this.buffer = this.buffer.subarray(offset + 4 + length)
      this.alive = true
      if (opcode === 0x8) return this.close()
      if (opcode === 0x9) {
        this.write(0xa, payload)
        continue
      }
      if (opcode === 0xa) continue
      if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload)
        if (!fin) continue
        const text = Buffer.concat(this.fragments).toString("utf8")
        this.fragments = []
        let message
        try {
          message = JSON.parse(text)
        } catch {
          continue
        }
        if (message && typeof message === "object") this.onMessage(message)
      }
    }
  }
}

// ---- pairing tokens ----

function readPairs() {
  try {
    return JSON.parse(readFileSync(PAIRS_FILE, "utf8"))
  } catch {
    return {}
  }
}

function writePairs(pairs) {
  mkdirSync(dirname(PAIRS_FILE), { recursive: true })
  const temp = PAIRS_FILE + ".tmp"
  writeFileSync(temp, JSON.stringify(pairs, null, 2))
  renameSync(temp, PAIRS_FILE)
}

const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex")

function tokenValid(phoneId, tvId, token) {
  const stored = readPairs()[phoneId]?.[tvId]?.hash
  if (!stored || typeof token !== "string") return false
  const a = Buffer.from(stored, "hex")
  const b = Buffer.from(hashToken(token), "hex")
  return a.length === b.length && timingSafeEqual(a, b)
}

function storePair(phoneId, phoneName, tvId) {
  const token = randomBytes(32).toString("base64url")
  const pairs = readPairs()
  pairs[phoneId] = { ...(pairs[phoneId] || {}), [tvId]: { hash: hashToken(token), name: phoneName, at: new Date().toISOString() } }
  writePairs(pairs)
  return token
}

// ---- the hub ----

const tvs = new Map() // deviceId -> { conn, name, caps, sessionId }
const phones = new Map() // deviceId -> { conn, name, sessionId }
const sessions = new Map() // id -> { id, tvId, phoneId, mode, createdAt, lostAt }
const pendingPairs = new Map() // tvId -> { phoneId, code, expires }

const cleanName = (value, fallback) => String(value || fallback).replace(/[\u0000-\u001f]/g, "").slice(0, 60)
const cleanId = (value) => (typeof value === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(value) ? value : null)

function deviceList(phoneId) {
  const pairs = readPairs()[phoneId] || {}
  return [...tvs.entries()].map(([id, tv]) => ({
    id,
    name: tv.name,
    kind: "tv",
    online: true,
    paired: Boolean(pairs[id]),
    busy: Boolean(tv.sessionId && sessions.get(tv.sessionId)?.phoneId !== phoneId),
    cast: true,
    audioOnPhone: Boolean(tv.caps?.audioOnPhone),
  }))
}

function broadcastDevices() {
  for (const [id, phone] of phones) phone.conn.send({ type: "devices", list: deviceList(id) })
}

function peerOf(session, role) {
  return role === "tv" ? phones.get(session.phoneId) : tvs.get(session.tvId)
}

function endSession(session, reason) {
  sessions.delete(session.id)
  const tv = tvs.get(session.tvId)
  const phone = phones.get(session.phoneId)
  if (tv?.sessionId === session.id) {
    tv.sessionId = null
    tv.conn.send({ type: "session-end", session: session.id, reason })
  }
  if (phone?.sessionId === session.id) {
    phone.sessionId = null
    phone.conn.send({ type: "session-end", session: session.id, reason })
  }
  broadcastDevices()
}

setInterval(() => {
  const at = now()
  for (const session of sessions.values()) {
    if (session.lostAt && at - session.lostAt > SESSION_GRACE_MS) endSession(session, "lost")
  }
  for (const [tvId, pending] of pendingPairs) if (pending.expires < at) pendingPairs.delete(tvId)
}, 5000).unref()

// Messages a session member sends to the other one, untouched (the players own
// their meaning; see src/lib/cast/protocol.ts).
const RELAYED = new Set(["prepare", "ready", "cmd", "ack", "state", "media", "hold", "release"])

function handle(conn, client, message) {
  const type = message.type

  if (type === "time") {
    conn.send({ type: "time", id: message.id, c: message.c, s: now() })
    return
  }

  if (type === "hello") {
    const deviceId = cleanId(message.deviceId)
    const role = message.role === "tv" ? "tv" : message.role === "phone" ? "phone" : null
    if (!deviceId || !role) return conn.close()
    client.role = role
    client.deviceId = deviceId
    const registry = role === "tv" ? tvs : phones
    const previous = registry.get(deviceId)
    if (previous && previous.conn !== conn) previous.conn.close()
    const entry = {
      conn,
      name: cleanName(message.name, role === "tv" ? "VICIO TV" : "Celular"),
      caps: role === "tv" ? { audioOnPhone: Boolean(message.caps?.audioOnPhone) } : undefined,
      sessionId: null,
    }
    registry.set(deviceId, entry)
    // Back after a drop: the session it belonged to picks up again.
    const resumed = [...sessions.values()].find((s) => (role === "tv" ? s.tvId : s.phoneId) === deviceId)
    if (resumed && (message.session === resumed.id || role === "tv")) {
      entry.sessionId = resumed.id
      resumed.lostAt = null
      conn.send({ type: "session-resumed", session: resumed.id, mode: resumed.mode, media: resumed.media })
      peerOf(resumed, role)?.conn.send({ type: "peer-back", session: resumed.id })
    } else if (resumed && role === "phone") {
      // The phone is back without it (its app was closed and started again): it
      // can't pick that session up, so it ends now instead of leaving the TV paused
      // and silent for the grace period.
      endSession(resumed, "phone-restarted")
    }
    conn.send({ type: "welcome", s: now() })
    if (role === "phone") conn.send({ type: "devices", list: deviceList(deviceId) })
    broadcastDevices()
    return
  }

  if (!client.role) return

  // Remote control (scripts/remote-api.mjs): what the TV shows, and its answers to commands.
  if (client.role === "tv" && (type === "now" || type === "remote-result")) {
    const tv = tvs.get(client.deviceId)
    if (!tv || tv.conn !== conn) return
    if (type === "now") {
      tv.now = { ...message, type: undefined, receivedAt: Date.now() }
      return
    }
    const pending = remotePending.get(message.id)
    if (pending && pending.tvId === client.deviceId) {
      remotePending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.now && typeof message.now === "object") tv.now = { ...message.now, receivedAt: Date.now() }
      pending.resolve({ ok: message.ok !== false, message: typeof message.message === "string" ? message.message : "", now: tv.now ?? null })
    }
    return
  }

  if (client.role === "phone") {
    const phoneId = client.deviceId
    const phone = phones.get(phoneId)
    if (type === "devices") {
      conn.send({ type: "devices", list: deviceList(phoneId) })
      return
    }
    if (type === "to-tv") {
      // "Pasar a la TV": the phone has paused its player; the PC opens the same point on
      // the TV and answers. The phone can leave the app meanwhile — nothing waits on it.
      const tvId = cleanId(message.tvId)
      const reply = (result) => {
        conn.send({ type: "to-tv-result", id: message.id, ...result })
        const pending = message.requestId && handoffPending.get(message.requestId)
        if (pending && pending.phoneId === phoneId) {
          handoffPending.delete(message.requestId)
          clearTimeout(pending.timer)
          pending.resolve(result)
        }
      }
      if (!tvId || !tvs.has(tvId)) return reply({ ok: false, message: "tv-offline" })
      if (!tokenValid(phoneId, tvId, message.token)) return reply({ ok: false, message: "unpaired" })
      if (typeof message.relPath !== "string") return reply({ ok: false, message: "bad-value" })
      moveToTv(tvId, message)
        .then(reply)
        .catch((error) => reply({ ok: false, message: error instanceof Error ? error.message : "error" }))
      return
    }
    if (type === "handoff-result") {
      const pending = handoffPending.get(message.id)
      if (pending && pending.phoneId === phoneId) {
        handoffPending.delete(message.id)
        clearTimeout(pending.timer)
        pending.resolve({ ok: message.ok === true, message: typeof message.message === "string" ? message.message : "" })
      }
      return
    }
    if (type === "pair") {
      const tv = tvs.get(message.tvId)
      if (!tv) return conn.send({ type: "pair-error", tvId: message.tvId, reason: "offline" })
      const code = String(randomInt(0, 10000)).padStart(4, "0")
      pendingPairs.set(message.tvId, { phoneId, code, expires: now() + PAIR_CODE_TTL_MS, tries: 0 })
      tv.conn.send({ type: "pair-show", code, phoneName: phone.name, expiresIn: PAIR_CODE_TTL_MS })
      conn.send({ type: "pair-code", tvId: message.tvId })
      return
    }
    if (type === "pair-confirm") {
      const pending = pendingPairs.get(message.tvId)
      const tv = tvs.get(message.tvId)
      if (!pending || pending.phoneId !== phoneId || !tv) {
        return conn.send({ type: "pair-error", tvId: message.tvId, reason: "expired" })
      }
      if (String(message.code) !== pending.code) {
        pending.tries++
        if (pending.tries >= 5) {
          pendingPairs.delete(message.tvId)
          tv.conn.send({ type: "pair-hide" })
          return conn.send({ type: "pair-error", tvId: message.tvId, reason: "expired" })
        }
        return conn.send({ type: "pair-error", tvId: message.tvId, reason: "code" })
      }
      pendingPairs.delete(message.tvId)
      const token = storePair(phoneId, phone.name, message.tvId)
      tv.conn.send({ type: "pair-hide", paired: phone.name })
      conn.send({ type: "paired", tvId: message.tvId, token })
      broadcastDevices()
      return
    }
    if (type === "session-start") {
      const tv = tvs.get(message.tvId)
      if (!tv) return conn.send({ type: "session-error", reason: "offline" })
      if (!tokenValid(phoneId, message.tvId, message.token)) {
        return conn.send({ type: "session-error", reason: "unpaired" })
      }
      const busy = tv.sessionId && sessions.get(tv.sessionId)
      if (busy && busy.phoneId !== phoneId) return conn.send({ type: "session-error", reason: "busy" })
      if (busy) endSession(busy, "replaced")
      if (phone.sessionId && sessions.get(phone.sessionId)) endSession(sessions.get(phone.sessionId), "replaced")
      const id = randomBytes(9).toString("base64url")
      const session = { id, tvId: message.tvId, phoneId, mode: message.mode === "tv" ? "tv" : "phone", media: message.media, createdAt: now(), lostAt: null }
      sessions.set(id, session)
      tv.sessionId = id
      phone.sessionId = id
      conn.send({ type: "session-created", session: id, tvId: message.tvId, tvName: tv.name })
      tv.conn.send({ type: "prepare", session: id, phoneName: phone.name, mode: session.mode, media: message.media, position: message.position, playing: message.playing, rate: message.rate, audioIndex: message.audioIndex, subtitle: message.subtitle })
      broadcastDevices()
      return
    }
  }

  const session = client.deviceId && sessions.get(message.session)
  const member = session && (client.role === "tv" ? session.tvId : session.phoneId) === client.deviceId
  if (!member) return

  if (type === "session-end") {
    endSession(session, client.role === "tv" ? "tv" : "phone")
    return
  }
  if (type === "cmd" && message.action === "mode") session.mode = message.value === "tv" ? "tv" : "phone"
  if (type === "media" || (type === "cmd" && message.action === "load")) session.media = message.media ?? message.value
  if (RELAYED.has(type)) {
    const peer = peerOf(session, client.role)
    if (peer?.sessionId === session.id) peer.conn.send({ ...message, from: client.role, relayedAt: now() })
  }
}

// ---- remote control (scripts/remote-api.mjs) ----
//
// Hermes (or anything else on this PC) drives the TV's player the way its own
// remote does: the TV applies `remote` commands to the player on screen, so a
// cast session, if any, follows as it follows the TV remote.

const remotePending = new Map() // id -> { tvId, resolve, timer }
const REMOTE_TIMEOUT_MS = 8000

/** The TVs connected now, with what each one reported it shows. */
export function remoteStatus() {
  return [...tvs.entries()].map(([id, tv]) => ({
    id,
    name: tv.name,
    casting: Boolean(tv.sessionId),
    now: tv.now ?? null,
  }))
}

/** Sends a command to one TV (the only one when tvId is absent) and waits for its answer. */
export function remoteCommand(tvId, command) {
  const id = tvId || (tvs.size === 1 ? [...tvs.keys()][0] : null)
  if (!id) {
    return Promise.resolve({ ok: false, message: tvs.size === 0 ? "tv-offline" : "several-tvs" })
  }
  const tv = tvs.get(id)
  if (!tv) return Promise.resolve({ ok: false, message: "tv-offline" })
  const requestId = randomBytes(9).toString("base64url")
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      remotePending.delete(requestId)
      resolve({ ok: false, message: "tv-timeout", now: tv.now ?? null })
    }, REMOTE_TIMEOUT_MS)
    remotePending.set(requestId, { tvId: id, resolve, timer })
    tv.conn.send({ type: "remote", id: requestId, action: command.action, value: command.value })
  })
}

// ---- hand-off to the phone (scripts/remote-api.mjs) ----
//
// "Pásalo al celular": the phone app with VICIO open gets what the TV was
// showing (file, second, tracks) and opens it there. Only phones connected now
// count — the app keeps the hub connection while it runs.

const handoffPending = new Map() // id -> { phoneId, resolve, timer }
const HANDOFF_TIMEOUT_MS = 25000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Opens a phone's file on the TV at its second, with its tracks, playing or paused as it was. */
async function moveToTv(tvId, item) {
  const started = Date.now()
  const position = Math.max(0, Number(item.position) || 0)
  const log = (step) => console.log(`[to-tv] ${step} (+${Date.now() - started} ms)`)
  // The TV opens the file straight at `position` (tv-remote.ts startFor): no seeks, each
  // of which is a reload of the stream.
  const opened = await remoteCommand(tvId, { action: "open", value: { relPath: item.relPath, position, playing: item.playing } })
  log(`open ${opened.ok ? "ok" : opened.message}`)
  if (!opened.ok) return opened
  const nowOf = () => tvs.get(tvId)?.now
  const onFile = () => nowOf()?.relPath === item.relPath && nowOf()?.player
  for (let i = 0; i < 60 && !onFile(); i++) await sleep(250)
  if (!onFile()) return { ok: false, message: "tv-open-timeout" }
  log("player on the file")
  const near = () => onFile() && Math.abs((Number(nowOf().position) || 0) - position) <= 5
  for (let i = 0; i < 40 && !near(); i++) await sleep(250)
  log(`at ${nowOf()?.position}`)
  // Same tracks as the phone: no-ops on the TV when they already match (prefs are shared).
  if (Number.isInteger(item.audioIndex)) await remoteCommand(tvId, { action: "audio", value: item.audioIndex })
  if (item.subtitle === null || Number.isInteger(item.subtitle)) await remoteCommand(tvId, { action: "subtitle", value: item.subtitle })
  if (!near()) {
    log("seek (opened elsewhere)")
    await remoteCommand(tvId, { action: "seek", value: position })
    for (let i = 0; i < 40 && !near(); i++) await sleep(250)
  }
  const answer = await remoteCommand(tvId, { action: item.playing ? "play" : "pause" })
  const now = answer.now ?? nowOf()
  log(`done at ${now?.position}`)
  const ok = now?.relPath === item.relPath && Math.abs((Number(now.position) || 0) - position) <= (item.playing ? 15 : 5)
  return ok ? { ok: true, message: "", now } : { ok: false, message: "tv-position", now }
}

/** Asks the phone (the newest, or phoneId) to send what it plays to the TV; resolves when the TV has it. */
export function phoneToTv(phoneId) {
  const id = phoneId || phoneList()[0]?.id
  const phone = id && phones.get(id)
  if (!phone) return Promise.resolve({ ok: false, message: "phone-offline" })
  const requestId = randomBytes(9).toString("base64url")
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      handoffPending.delete(requestId)
      resolve({ ok: false, message: "phone-timeout" })
    }, 40000)
    handoffPending.set(requestId, { phoneId: id, resolve, timer })
    phone.conn.send({ type: "to-tv-request", id: requestId })
  })
}

/** The phones connected now (newest first). */
export function phoneList() {
  return [...phones.entries()].reverse().map(([id, phone]) => ({ id, name: phone.name }))
}

/** Sends a hand-off to one phone (the newest when phoneId is absent) and waits for its answer. */
export function phoneHandoff(phoneId, handoff) {
  const id = phoneId || phoneList()[0]?.id
  const phone = id && phones.get(id)
  if (!phone) return Promise.resolve({ ok: false, message: "phone-offline" })
  const requestId = randomBytes(9).toString("base64url")
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      handoffPending.delete(requestId)
      resolve({ ok: false, message: "phone-timeout" })
    }, HANDOFF_TIMEOUT_MS)
    handoffPending.set(requestId, { phoneId: id, resolve, timer })
    phone.conn.send({ type: "handoff", id: requestId, ...handoff })
  })
}

/** Handles the upgrade of /api/cast; false for any other request. */
export function handleCastUpgrade(req, socket) {
  if (!req.url || new URL(req.url, "http://hub").pathname !== CAST_PATH) return false
  const key = req.headers["sec-websocket-key"]
  if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")
    return true
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  )
  const client = { role: null, deviceId: null }
  const conn = new Connection(
    socket,
    (message) => {
      try {
        handle(conn, client, message)
      } catch (error) {
        console.warn("[cast] message failed:", error)
      }
    },
    () => {
      if (!client.role) return
      const registry = client.role === "tv" ? tvs : phones
      const entry = registry.get(client.deviceId)
      if (entry?.conn !== conn) return
      registry.delete(client.deviceId)
      const session = entry.sessionId && sessions.get(entry.sessionId)
      if (session) {
        session.lostAt = now()
        peerOf(session, client.role)?.conn.send({ type: "peer-lost", session: session.id })
      }
      if (client.role === "tv") pendingPairs.delete(client.deviceId)
      broadcastDevices()
    }
  )
  return true
}

/** For `pnpm dev`: hooks the hub into Vite's own HTTP server. */
export function attachCastHub(httpServer) {
  if (!httpServer || httpServer.__vicioCast) return
  httpServer.__vicioCast = true
  // Vite answers its own HMR upgrades; only /api/cast is taken here.
  httpServer.prependListener("upgrade", (req, socket) => {
    if (handleCastUpgrade(req, socket)) socket.__vicioCastHandled = true
  })
}

