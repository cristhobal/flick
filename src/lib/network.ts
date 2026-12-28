// How much this connection carries from the PC, in kbps, so a film opens in a quality
// that starts at once and doesn't stop (stream-quality.mjs). Measured from what is read
// anyway (the converted stream, remux-stream.ts) and, before anything plays, from some
// bytes the PC has in memory: with the film's own, its hard drive was measured too.

const KEY = "vicio-network"
/** A measure this old still says more than nothing, on the same kind of connection. */
const STORED_FOR_MS = 12 * 60 * 60 * 1000
const FRESH_MS = 2 * 60 * 1000
const PROBE_URL = "/api/local-network" // 768 KB
const PROBE_MAX_MS = 1500
/** Faster than anything here can tell apart, and than any film needs. */
const PLENTY_KBPS = 200_000

interface Measure {
  kbps: number
  at: number
  type: string
}

interface Connection {
  saveData?: boolean
  type?: string
  effectiveType?: string
  downlink?: number
}

const connection = (): Connection | undefined =>
  typeof navigator === "undefined" ? undefined : (navigator as Navigator & { connection?: Connection }).connection
const connectionType = () => connection()?.type ?? connection()?.effectiveType ?? ""

/** The page comes from this same PC: there is no network in between. */
const samePc = () => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)

let latest: Measure | null = null

function stored(): Measure | null {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "null") as Measure | null
    return value && value.kbps > 0 && Date.now() - value.at < STORED_FOR_MS && value.type === connectionType() ? value : null
  } catch {
    return null
  }
}

/** The connection as last measured, or null: never measured, or it has changed since. */
export function knownKbps(): number | null {
  if (samePc()) return PLENTY_KBPS
  if (latest && latest.type !== connectionType()) latest = null
  latest ??= stored()
  return latest?.kbps ?? null
}

export function noteKbps(kbps: number) {
  if (!(kbps > 0) || samePc()) return
  latest = { kbps: Math.min(PLENTY_KBPS, Math.round(kbps)), at: Date.now(), type: connectionType() }
  try {
    localStorage.setItem(KEY, JSON.stringify(latest))
  } catch {
    // Storage off: it's measured again next time.
  }
}

let probing: Promise<number | null> | null = null

/** Measures it, unless that was done moments ago. */
export function measureNetwork(): Promise<number | null> {
  if (samePc() || (latest && latest.type === connectionType() && Date.now() - latest.at < FRESH_MS)) return Promise.resolve(knownKbps())
  probing ??= probe().catch(() => null).finally(() => (probing = null))
  return probing
}

async function probe(): Promise<number | null> {
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), PROBE_MAX_MS)
  let bytes = 0
  let first = 0
  let last = 0
  try {
    const response = await fetch(PROBE_URL, { signal: stop.signal, cache: "no-store" })
    const reader = response.body?.getReader()
    if (!response.ok || !reader) return null
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      last = performance.now()
      // The clock starts with the first bytes: the way there and back isn't counted.
      if (!first) first = last
      else bytes += value.length
    }
  } catch {
    // Out of time (or cut off): what came so far says enough.
  } finally {
    clearTimeout(timer)
  }
  if (bytes < 32 * 1024) return null
  const kbps = (bytes * 8) / Math.max(5, last - first)
  noteKbps(kbps)
  return knownKbps()
}

/** Phone data, or the browser's data saver: the best quality to go up to by itself. */
export function dataCap(): string | null {
  const now = connection()
  if (now?.saveData) return "480"
  return now?.type === "cellular" ? "720" : null
}

/** Whether to leave alone everything that isn't the film (the seek bar's pictures). */
export const savingData = () => dataCap() !== null
