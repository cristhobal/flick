// VICIO Cast on the phone: the page's view of the native cast service.
//
// The phone app (android/mobile) owns the session natively — the hub
// connection, the shared clock, the audio player and its lock-screen controls —
// because all of that has to keep running with the screen off, when this page is
// frozen. The page only shows it and asks it to do things, through the
// `VicioCast` bridge; the service answers with `vicio-cast` events.
//
// In a browser, or in the TV app, there is no bridge and nothing here shows.
import { useSyncExternalStore } from "react"
import type { CastAction, CastMedia, CastMode } from "@/lib/cast/protocol"

export interface CastDevice {
  id: string
  name: string
  kind: "tv"
  online: boolean
  paired: boolean
  busy: boolean
  cast: boolean
  audioOnPhone: boolean
}

export type CastSyncStatus = "connecting" | "starting" | "syncing" | "synced" | "buffering" | "paused" | "tv-offline" | "offline"

export interface CastSessionView {
  tvId: string
  tvName: string
  mode: CastMode
  contentId?: string
  media?: CastMedia
  /** Where the TV is now (s), extrapolated on the shared clock. */
  position: number
  duration: number
  playing: boolean
  rate: number
  audioIndex: number
  subtitle: number | null
  status: CastSyncStatus
  /** Average distance between the phone's sound and the TV's picture (ms), while synced. */
  syncErrorMs: number | null
}

export interface CastAudioRoute {
  type: "bluetooth" | "wired" | "usb" | "speaker" | "other"
  name: string
}

export interface CastSnapshot {
  hubConnected: boolean
  devices: CastDevice[]
  session: CastSessionView | null
  route: CastAudioRoute | null
  /** Manual audio delay for the current output (ms): positive plays the sound later. */
  offsetMs: number
  /** What happens when the headphones go away. */
  routePolicy: "pause" | "speaker"
  /** A pairing in progress: the code is on the TV. */
  pairing: { tvId: string; error?: "code" | "expired" | "offline" } | null
  error: string | null
}

export interface CastStartRequest {
  tvId: string
  mode: CastMode
  media: CastMedia
  position: number
  playing: boolean
  rate: number
  audioIndex: number
  subtitle: number | null
}

/** Sent when casting stops: where the phone's own player picks up. */
export interface CastHandBack {
  contentId?: string
  position: number
  playing: boolean
  audioIndex: number
  subtitle: number | null
}

interface VicioCastBridge {
  snapshot(): string
  refresh(): void
  pair(tvId: string): void
  confirmPair(tvId: string, code: string): void
  cancelPair(): void
  start(request: string): void
  command(action: string, value: string): void
  stop(): void
  setOffset(ms: number): void
  setRoutePolicy(policy: string): void
  /** The answer to a hand-off from the TV (src/lib/remote/tv-remote.ts): JSON { id, ok, message }. Newer apps only. */
  handoffDone?(result: string): void
  /** "Pasar a la TV": JSON { id, tvId?, relPath, position, playing, audioIndex, subtitle }; answered as `toTvResult`. */
  sendToTv?(request: string): void
}

declare global {
  interface Window {
    VicioCast?: VicioCastBridge
  }
}

const EMPTY: CastSnapshot = {
  hubConnected: false,
  devices: [],
  session: null,
  route: null,
  offsetMs: 0,
  routePolicy: "pause",
  pairing: null,
  error: null,
}

let snapshot: CastSnapshot = EMPTY
const listeners = new Set<() => void>()
const handBackListeners = new Set<(handBack: CastHandBack) => void>()
let listening = false

const bridge = () => (typeof window === "undefined" ? undefined : window.VicioCast)

export function castAvailable() {
  return Boolean(bridge())
}

function read() {
  try {
    const raw = bridge()?.snapshot()
    snapshot = raw ? { ...EMPTY, ...JSON.parse(raw) } : EMPTY
  } catch {
    snapshot = EMPTY
  }
}

function listen() {
  if (listening || typeof window === "undefined" || !bridge()) return
  listening = true
  read()
  window.addEventListener("vicio-cast", (event) => {
    const detail = (event as CustomEvent).detail as { snapshot?: CastSnapshot; handBack?: CastHandBack } | undefined
    if (detail?.snapshot) snapshot = { ...EMPTY, ...detail.snapshot }
    if (detail?.handBack) for (const listener of handBackListeners) listener(detail.handBack)
    for (const listener of listeners) listener()
  })
}

function subscribe(listener: () => void) {
  listen()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** A cast session is on: a title opened on the phone goes to the TV, not to the phone's own player. */
export function castSessionActive(): boolean {
  if (!bridge()) return false
  listen()
  return snapshot.session !== null
}

export function useCast(): CastSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY)
}

/** Called when a session ends, with where the phone's own player should resume. */
export function onCastHandBack(listener: (handBack: CastHandBack) => void) {
  listen()
  handBackListeners.add(listener)
  return () => {
    handBackListeners.delete(listener)
  }
}

export const cast = {
  refresh: () => bridge()?.refresh(),
  pair: (tvId: string) => bridge()?.pair(tvId),
  confirmPair: (tvId: string, code: string) => bridge()?.confirmPair(tvId, code),
  cancelPair: () => bridge()?.cancelPair(),
  start: (request: CastStartRequest) => bridge()?.start(JSON.stringify(request)),
  command: (action: CastAction, value?: unknown) => bridge()?.command(action, JSON.stringify(value ?? null)),
  stop: () => bridge()?.stop(),
  setOffset: (ms: number) => bridge()?.setOffset(Math.round(ms)),
  setRoutePolicy: (policy: CastSnapshot["routePolicy"]) => bridge()?.setRoutePolicy(policy),
}
