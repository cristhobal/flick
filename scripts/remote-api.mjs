// VICIO remote control over HTTP, for assistants running on this PC (Hermes).
//
//   GET  /api/remote/status    → { tvs: [{ id, name, casting, now }] }
//   POST /api/remote/command   { action, value?, tvId? } → { ok, message, now }
//   POST /api/remote/handoff   { tvId?, phoneId? } → { ok, message, now, phone }
//        What the TV shows moves to the VICIO app on the phone: same file, second,
//        audio and subtitles. The TV pauses first (its exact second); if the phone
//        can't take it, the TV carries on as it was.
//   POST /api/remote/to-tv     { phoneId? } → { ok, message, now, phone }
//        The reverse: what the phone app plays opens on the TV (the phone pauses).
//
// Actions (applied by the TV, src/lib/remote/tv-remote.ts): play, pause,
// seek (value: seconds), skip (value: ± seconds), audio (value: track index),
// subtitle (value: track index or null), open (value: { relPath, position? } — a
// file of /api/local-library), home. Track indexes: /api/local-video-info.
//
// Only from this PC (loopback) and with the token in .vicio-data/remote-token.txt,
// sent as the X-Vicio-Remote header. A custom header also means a web page can't
// fire these requests at localhost on its own: the browser would need a CORS
// preflight, which this route never approves.
import { randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { phoneHandoff, phoneList, phoneToTv, remoteCommand, remoteStatus } from "./cast-hub.mjs"

const PREFIX = "/api/remote/"
const TOKEN_FILE = resolve(process.cwd(), ".vicio-data", "remote-token.txt")
const ACTIONS = new Set(["play", "pause", "seek", "skip", "audio", "subtitle", "open", "home"])
const MAX_BODY = 16 * 1024

function token() {
  if (!existsSync(TOKEN_FILE)) {
    mkdirSync(dirname(TOKEN_FILE), { recursive: true })
    writeFileSync(TOKEN_FILE, randomBytes(24).toString("hex") + "\n", { mode: 0o600 })
  }
  return readFileSync(TOKEN_FILE, "utf8").trim()
}

function authorized(req) {
  // `tailscale serve` hands over its visitors from this PC too: they aren't it.
  if (req.headers["tailscale-user-login"] || req.headers["x-forwarded-for"]) return false
  const address = req.socket?.remoteAddress || ""
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address)) return false
  const sent = Buffer.from(String(req.headers["x-vicio-remote"] || ""))
  const expected = Buffer.from(token())
  return sent.length === expected.length && timingSafeEqual(sent, expected)
}

function send(res, status, body) {
  res.statusCode = status
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  res.setHeader("Cache-Control", "no-store")
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0
    const chunks = []
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error("too-large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

// Created as the server starts, so the assistant can read it before its first request.
token()

/** Connect-style middleware: /api/remote/*; anything else goes on. */
export async function remoteApiMiddleware(req, res, next) {
  if (!req.url || !req.url.startsWith(PREFIX)) return next()
  if (!authorized(req)) return send(res, 403, { ok: false, message: "forbidden" })
  const path = new URL(req.url, "http://remote").pathname

  if (path === "/api/remote/status" && req.method === "GET") {
    return send(res, 200, { tvs: remoteStatus(), phones: phoneList() })
  }

  if (path === "/api/remote/command" && req.method === "POST") {
    let command
    try {
      command = JSON.parse((await readBody(req)) || "{}")
    } catch {
      return send(res, 400, { ok: false, message: "bad-json" })
    }
    if (!command || !ACTIONS.has(command.action)) return send(res, 400, { ok: false, message: "bad-action" })
    const result = await remoteCommand(typeof command.tvId === "string" ? command.tvId : null, command)
    return send(res, 200, result)
  }

  if (path === "/api/remote/to-tv" && req.method === "POST") {
    let body
    try {
      body = JSON.parse((await readBody(req)) || "{}") || {}
    } catch {
      return send(res, 400, { ok: false, message: "bad-json" })
    }
    const phone = (typeof body.phoneId === "string" && phoneList().find((p) => p.id === body.phoneId)) || phoneList()[0]
    if (!phone) return send(res, 200, { ok: false, message: "phone-offline" })
    const result = await phoneToTv(phone.id)
    return send(res, 200, { ...result, phone: phone.name })
  }

  if (path === "/api/remote/handoff" && req.method === "POST") {
    let body
    try {
      body = JSON.parse((await readBody(req)) || "{}") || {}
    } catch {
      return send(res, 400, { ok: false, message: "bad-json" })
    }
    const phone = (typeof body.phoneId === "string" && phoneList().find((p) => p.id === body.phoneId)) || phoneList()[0]
    if (!phone) return send(res, 200, { ok: false, message: "phone-offline" })
    const tvId = typeof body.tvId === "string" ? body.tvId : null
    const status = remoteStatus()
    const tv = tvId ? status.find((t) => t.id === tvId) : status.length === 1 ? status[0] : null
    if (!tv) return send(res, 200, { ok: false, message: status.length ? "several-tvs" : "tv-offline" })
    if (!tv.now?.player || !tv.now.relPath) return send(res, 200, { ok: false, message: "nothing-playing", now: tv.now ?? null })
    const wasPlaying = Boolean(tv.now.playing)
    // Pause first: its answer carries the exact second the picture stopped at.
    const paused = await remoteCommand(tv.id, { action: "pause" })
    const now = paused.now?.player ? paused.now : tv.now
    const handoff = {
      relPath: now.relPath,
      position: Number(now.position) || 0,
      playing: wasPlaying,
      audioIndex: now.audioIndex,
      subtitle: now.subtitle ?? null,
      title: now.title,
      season: now.season,
      episode: now.episode,
    }
    const result = await phoneHandoff(phone.id, handoff)
    if (!result.ok && wasPlaying) await remoteCommand(tv.id, { action: "play" })
    return send(res, 200, { ...result, now, phone: phone.name })
  }

  return send(res, 404, { ok: false, message: "not-found" })
}
