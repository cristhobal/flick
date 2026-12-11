// Keeps the watch history (watch-progress.ts) on the PC too, through
// /api/local-progress (scripts/local-media-server.mjs → .flick-data/watch-history.json).
//
// localStorage alone belongs to one origin: the TV app reaches the PC by its address,
// so a new address, cleared app data or another device started from nothing. Here:
// - at start, the PC's copy is merged in (newest write per title wins, tombstones
//   included) and ours is sent back, so both end up the same;
// - every write is sent shortly after it happens (grouped), and at once when the
//   page goes away (sendBeacon), so closing the app loses nothing.
// Local library only (the dev server and the TV build): nothing here runs on Vercel.
import { mergeWatchHistory, onWatchHistoryWrite, readWatchHistory, type WatchHistory } from "@/lib/watch-progress"

const API_PATH = "/api/local-progress"
const PUSH_DELAY_MS = 1500

let started = false
let pending: WatchHistory = { progress: {}, watched: {}, cleared: {} }
let pendingCount = 0
let timer = 0

function queue(changes: Partial<WatchHistory>) {
  for (const key of ["progress", "watched", "cleared"] as const) {
    const part = changes[key]
    if (!part) continue
    for (const [id, value] of Object.entries(part)) {
      ;(pending[key] as Record<string, unknown>)[id] = value
      pendingCount++
    }
  }
  // Written while the app is going away (the player's last save on Home): send it
  // now, a timer may never fire in a backgrounded (frozen) app.
  if (document.visibilityState === "hidden") flush(true)
  else if (!timer) timer = window.setTimeout(flush, PUSH_DELAY_MS)
}

function flush(useBeacon = false) {
  window.clearTimeout(timer)
  timer = 0
  if (pendingCount === 0) return
  const body = JSON.stringify(pending)
  pending = { progress: {}, watched: {}, cleared: {} }
  pendingCount = 0
  if (useBeacon && navigator.sendBeacon?.(API_PATH, new Blob([body], { type: "application/json" }))) return
  fetch(API_PATH, { method: "POST", body, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => {})
}

export function startProgressSync() {
  if (started || typeof window === "undefined") return
  started = true
  onWatchHistoryWrite(queue)
  window.addEventListener("pagehide", () => flush(true))
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush(true)
  })
  fetch(API_PATH, { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((remote: Partial<WatchHistory> | null) => {
      if (remote) mergeWatchHistory(remote)
      // Ours back to the PC: whatever it was missing (it keeps the newest per title).
      queue(readWatchHistory())
      flush()
    })
    .catch(() => {})
}
