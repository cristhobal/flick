// VICIO Cast on the TV: the receiving end (see protocol.ts).
//
// Runs only in the Flick TV app on the local library (the page comes from the
// PC, which hosts the hub). It keeps one WebSocket to the hub, shows the pairing
// code a phone asks for, and hands sessions to the player that is on screen
// (useCastReceiver, mounted by LocalVideoPlayer): a `prepare` opens the title's
// page at the phone's position, then the player is driven by the phone's
// commands and reports its state back.
import { CastClock } from "@/lib/cast/clock"
import type { CastCommand, CastMedia, CastMode } from "@/lib/cast/protocol"
import { isTV } from "@/lib/tv"
import { tvRemote } from "@/lib/remote/tv-remote"

const DEVICE_ID_KEY = "vicio-cast-device"
const CLOCK_PING_MS = 2000
const CLOCK_BURST = 8
const RECONNECT_MS = [1000, 2000, 5000, 10000]

/** Where a session asked a title to start, before its player mounted. */
export interface CastStart {
  session: string
  media: CastMedia
  /** Seconds; null: wherever the player would start on its own. */
  position: number | null
  playing: boolean
  rate: number
  audioIndex?: number
  subtitle?: number | null
  mode: CastMode
}

/** What the player on screen offers the session (useCastReceiver). */
export interface CastPlayerHandle {
  contentId: string | undefined
  onCommand(command: CastCommand): void
  onSessionChange(): void
  onPeer(online: boolean): void
}

type Listener = () => void

interface Session {
  id: string
  mode: CastMode
  phoneName: string
  peerOnline: boolean
}

class CastReceiver {
  readonly clock = new CastClock()
  session: Session | null = null
  start: CastStart | null = null
  private ws: WebSocket | null = null
  private player: CastPlayerHandle | null = null
  private pingTimer = 0
  private retry = 0
  private started = false
  private overlay: HTMLDivElement | null = null
  private overlayTimer = 0
  private listeners = new Set<Listener>()

  begin() {
    if (this.started || typeof window === "undefined") return
    if (!isTV() || !/^https?:$/.test(location.protocol) || window.FlickTV?.source?.() !== "pc") return
    this.started = true
    this.connect()
  }

  private deviceId() {
    try {
      let id = localStorage.getItem(DEVICE_ID_KEY)
      if (!id) {
        // Not randomUUID: it only exists on secure (https) pages, and the TV loads the PC over http.
        const bytes = crypto.getRandomValues(new Uint8Array(16))
        id = `tv-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`
        localStorage.setItem(DEVICE_ID_KEY, id)
      }
      return id
    } catch {
      return "tv-unsaved-device"
    }
  }

  private connect() {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/cast`)
    this.ws = ws
    ws.onopen = () => {
      this.retry = 0
      const name = window.FlickTV?.deviceName?.() || "TV"
      this.send({
        type: "hello",
        role: "tv",
        deviceId: this.deviceId(),
        name: `VICIO TV — ${name}`,
        caps: { audioOnPhone: true },
        session: this.session?.id,
      })
      this.clock.reset()
      for (let i = 0; i < CLOCK_BURST; i++) window.setTimeout(() => this.send(this.clock.ping()), i * 60)
      window.clearInterval(this.pingTimer)
      this.pingTimer = window.setInterval(() => this.send(this.clock.ping()), CLOCK_PING_MS)
      // Remote control from the PC (Hermes): this connection carries it too.
      tvRemote.connect((message) => this.send(message))
    }
    ws.onmessage = (event) => {
      let message: Record<string, unknown>
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      this.receive(message)
    }
    ws.onclose = () => {
      window.clearInterval(this.pingTimer)
      if (this.ws !== ws) return
      this.ws = null
      const delay = RECONNECT_MS[Math.min(this.retry++, RECONNECT_MS.length - 1)]
      window.setTimeout(() => this.connect(), delay)
    }
  }

  send(message: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  /** Sends to the phone of the current session. */
  sendSession(message: Record<string, unknown>) {
    if (!this.session) return
    this.send({ ...message, session: this.session.id })
  }

  private receive(message: Record<string, unknown>) {
    switch (message.type) {
      case "time":
        this.clock.pong(message as { id: number; c: number; s: number })
        return
      case "remote":
        void tvRemote.handle(message as { id: string; action: string; value?: unknown })
        return
      case "pair-show":
        this.showPairing(String(message.code), String(message.phoneName || ""), Number(message.expiresIn) || 120000)
        return
      case "pair-hide":
        this.hidePairing(typeof message.paired === "string" ? message.paired : null)
        return
      case "prepare":
        this.prepare(message)
        return
      case "session-resumed":
        if (!this.session || this.session.id !== message.session) {
          this.session = { id: String(message.session), mode: message.mode === "tv" ? "tv" : "phone", phoneName: "", peerOnline: true }
        }
        this.player?.onSessionChange()
        this.emit()
        return
      case "session-end":
        if (this.session?.id !== message.session) return
        this.session = null
        this.start = null
        this.player?.onSessionChange()
        this.emit()
        return
      case "peer-lost":
      case "peer-back":
        if (!this.session || this.session.id !== message.session) return
        this.session.peerOnline = message.type === "peer-back"
        this.player?.onPeer(this.session.peerOnline)
        this.emit()
        return
      case "cmd": {
        if (!this.session || this.session.id !== message.session) return
        const command = message as unknown as CastCommand
        if (command.action === "mode") this.session.mode = command.value === "tv" ? "tv" : "phone"
        if (command.action === "load") {
          this.openTitle({
            session: this.session.id,
            media: command.value as CastMedia,
            position: typeof command.position === "number" ? command.position : 0,
            playing: true,
            rate: 1,
            mode: this.session.mode,
          })
          this.sendSession({ type: "ack", seq: command.seq })
          return
        }
        this.player?.onCommand(command)
        return
      }
    }
  }

  private prepare(message: Record<string, unknown>) {
    const media = message.media as CastMedia | undefined
    if (!media?.watchPath || !media.path) return
    this.session = {
      id: String(message.session),
      mode: message.mode === "tv" ? "tv" : "phone",
      phoneName: String(message.phoneName || ""),
      peerOnline: true,
    }
    this.openTitle({
      session: this.session.id,
      media,
      position: typeof message.position === "number" ? message.position : 0,
      playing: message.playing !== false,
      rate: Number(message.rate) || 1,
      audioIndex: typeof message.audioIndex === "number" ? message.audioIndex : undefined,
      subtitle: typeof message.subtitle === "number" ? message.subtitle : message.subtitle === null ? null : undefined,
      mode: this.session.mode,
    })
    this.emit()
  }

  /** Opens the title's player page, or hands the start to the player already on it. */
  private openTitle(start: CastStart) {
    this.start = start
    const samePage = location.pathname === start.media.watchPath
    if (samePage && this.player && this.player.contentId === start.media.contentId) {
      this.player.onSessionChange()
      return
    }
    window.history.pushState(null, "", start.media.watchPath)
    window.dispatchEvent(new PopStateEvent("popstate"))
  }

  /** The start waiting for this title, if any — read by the player as it opens. */
  startFor(contentId: string | undefined): CastStart | null {
    if (!contentId || !this.start || !this.session || this.start.session !== this.session.id) return null
    return this.start.media.contentId === contentId ? this.start : null
  }

  /** The player took the start: later mounts of the same title open normally. */
  consumeStart(start: CastStart) {
    if (this.start === start) this.start = null
  }

  hasPlayer() {
    return this.player !== null
  }

  attach(player: CastPlayerHandle) {
    this.player = player
    return () => {
      if (this.player === player) this.player = null
    }
  }

  /** The person left the player on the TV: the session is over. */
  endFromTv() {
    if (!this.session) return
    this.sendSession({ type: "session-end" })
    this.session = null
    this.start = null
    this.emit()
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit() {
    for (const listener of this.listeners) listener()
  }

  // ---- pairing code on screen ----

  private showPairing(code: string, phoneName: string, expiresIn: number) {
    this.hidePairing(null)
    const box = document.createElement("div")
    box.setAttribute("role", "dialog")
    box.setAttribute("aria-live", "assertive")
    box.className =
      "fixed inset-0 z-[1000] flex items-center justify-center bg-black/80 backdrop-blur-sm animate-in fade-in duration-300"
    const card = document.createElement("div")
    card.className = "rounded-2xl border border-white/10 bg-neutral-950 px-14 py-10 text-center text-white shadow-2xl"
    const heading = document.createElement("p")
    heading.className = "text-2xl font-semibold"
    heading.textContent = "Conectar dispositivo"
    const who = document.createElement("p")
    who.className = "mt-2 text-lg text-white/70"
    who.textContent = phoneName ? `${phoneName} quiere transmitir a esta TV.` : "Un celular quiere transmitir a esta TV."
    const digits = document.createElement("p")
    digits.className = "mt-8 font-mono text-7xl font-bold tracking-[0.3em] text-white"
    digits.textContent = code
    const hint = document.createElement("p")
    hint.className = "mt-8 text-base text-white/60"
    hint.textContent = "Escribe este código en el celular. Si no fuiste tú, ignóralo."
    card.append(heading, who, digits, hint)
    box.append(card)
    document.body.append(box)
    this.overlay = box
    this.overlayTimer = window.setTimeout(() => this.hidePairing(null), expiresIn)
  }

  private hidePairing(pairedWith: string | null) {
    window.clearTimeout(this.overlayTimer)
    this.overlay?.remove()
    this.overlay = null
    if (!pairedWith) return
    const toast = document.createElement("div")
    toast.className =
      "fixed left-1/2 top-10 z-[1000] -translate-x-1/2 rounded-full bg-white px-6 py-3 text-lg font-medium text-black shadow-xl animate-in fade-in slide-in-from-top-4 duration-300"
    toast.textContent = `${pairedWith} conectado`
    document.body.append(toast)
    window.setTimeout(() => toast.remove(), 3500)
  }
}

export const castReceiver = new CastReceiver()

