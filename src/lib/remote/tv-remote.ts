// VICIO remote control on the TV: commands from an assistant on the PC (Hermes),
// through the hub (scripts/cast-hub.mjs, scripts/remote-api.mjs).
//
// The TV applies them to the player on screen through the same controls its own
// remote uses, so a cast session in progress follows them exactly as it follows
// the remote. It also tells the hub what it shows ("now"): the title, the
// episode, the position and whether it plays.
//
// Commands: play, pause, seek (s), skip (± s), audio (track index), subtitle
// (track index, or null for none), open ({ relPath, position? }: a file of
// /api/local-library, opened in the player), home. Track indexes are those of
// /api/local-video-info.
import type { Movie } from "@/lib/data"
import { watchPath } from "@/lib/routes"
import type { CastMedia } from "@/lib/cast/protocol"

export interface RemotePlayer {
  media: () => CastMedia | null
  video: () => HTMLVideoElement | null
  play: () => void
  pause: () => void
  seek: (seconds: number) => void
  duration: () => number
  setAudio: (index: number) => void
  setSubtitle: (index: number | null) => void
  audioIndex: () => number
  subtitle: () => number | null
}

interface RemoteCommand {
  id: string
  action: string
  value?: unknown
}

type Send = (message: Record<string, unknown>) => void

const NOW_INTERVAL_MS = 5000
const VIDEO_API_PREFIX = "/api/local-video/"
// How long "open" waits for the new title's player before answering.
const OPEN_WAIT_MS = 6000
// How long "open" waits for the catalogue right after the app starts.
const CATALOG_WAIT_MS = 10000
// A hand-off waits this long for the phone's player to land on the TV's position.
const HANDOFF_SETTLE_MS = 12000

/** What the TV was showing, handed to the phone ("pásalo al celular"). */
export interface Handoff {
  id: string
  relPath: string
  position: number
  playing: boolean
  audioIndex?: number
  subtitle?: number | null
}

class TvRemote {
  private send: Send | null = null
  private player: RemotePlayer | null = null
  private catalog: Movie[] = []
  private timer = 0
  private listening = false

  /** Called by the cast receiver once its hub connection exists. */
  connect(send: Send) {
    this.send = send
    window.clearInterval(this.timer)
    this.timer = window.setInterval(() => this.reportNow(), NOW_INTERVAL_MS)
    if (!this.listening) {
      this.listening = true
      window.addEventListener("popstate", () => window.setTimeout(() => this.reportNow(), 300))
    }
    this.reportNow()
  }

  setCatalog(movies: Movie[]) {
    this.catalog = movies
    this.listenForHandoff()
  }

  /**
   * In the phone app: the native side relays a hand-off from the hub as a
   * `vicio-cast` event; this page opens the same file at the TV's second, with
   * its audio and subtitles, and answers through the bridge.
   */
  private handoffListening = false
  private listenForHandoff() {
    if (this.handoffListening || typeof window === "undefined" || !window.VicioCast) return
    this.handoffListening = true
    this.listenForPipToTv()
    window.addEventListener("vicio-cast", (event) => {
      const detail = (event as CustomEvent).detail
      const toTv = detail?.toTvResult as { id?: string; ok?: boolean; message?: string } | undefined
      if (toTv?.id) this.toTvWaiting.get(toTv.id)?.({ ok: toTv.ok === true, message: toTv.message })
      // Hermes asked ("pásalo a la tele"): its request id travels with ours, so the PC answers it.
      const asked = detail?.toTvRequest as { id?: string } | undefined
      if (asked?.id) {
        void this.sendToTv({ requestId: asked.id }).then((result) => {
          // Failures the PC never saw (no player, no TV paired…); if it did see it, this is ignored there.
          if (!result.ok) window.VicioCast?.handoffDone?.(JSON.stringify({ id: asked.id, ok: false, message: result.message }))
        })
      }
      const handoff = detail?.handoff as Handoff | undefined
      if (!handoff || typeof handoff.relPath !== "string") return
      void this.takeOver(handoff)
        .catch((error) => ({ ok: false, message: error instanceof Error ? error.message : "error" }))
        .then((result) => window.VicioCast?.handoffDone?.(JSON.stringify({ id: handoff.id, ...result })))
    })
  }

  private toTvWaiting = new Map<string, (result: { ok: boolean; message?: string }) => void>()
  private toTvListening = false

  /**
   * In the phone app: what this player shows goes to the TV (same second and
   * tracks). The player pauses here and the PC opens it on the TV, so the app can
   * be left at once; if the TV can't take it, this player carries on.
   */
  async sendToTv(options: { tvId?: string; requestId?: string } = {}): Promise<{ ok: boolean; message?: string }> {
    const bridge = typeof window === "undefined" ? undefined : window.VicioCast
    if (!bridge?.sendToTv) return { ok: false, message: "old-app" }
    const player = this.player
    const video = player?.video()
    const media = player?.media()
    if (!player || !video || !media) return { ok: false, message: "no-player" }
    const id = Math.random().toString(36).slice(2, 12)
    const playing = !video.paused && !video.ended
    player.pause()
    const request = {
      id,
      tvId: options.tvId,
      requestId: options.requestId,
      relPath: media.path,
      position: Math.round(video.currentTime),
      playing,
      audioIndex: player.audioIndex(),
      subtitle: player.subtitle(),
    }
    const result = await new Promise<{ ok: boolean; message?: string }>((resolve) => {
      const timer = window.setTimeout(() => resolve({ ok: false, message: "timeout" }), 45000)
      this.toTvWaiting.set(id, (answer) => {
        window.clearTimeout(timer)
        resolve(answer)
      })
      bridge.sendToTv?.(JSON.stringify(request))
    })
    this.toTvWaiting.delete(id)
    if (!result.ok && playing && this.player === player) player.play()
    return result
  }

  /** The floating window's "Pasar a la TV" button (MobileActivity). */
  private listenForPipToTv() {
    if (this.toTvListening || typeof window === "undefined") return
    this.toTvListening = true
    window.addEventListener("vicio-pip-action", (event) => {
      if ((event as CustomEvent<{ action: string }>).detail?.action === "to-tv") void this.sendToTv()
    })
  }

  async takeOver(handoff: Handoff): Promise<{ ok: boolean; message?: string }> {
    const opened = await this.open({ relPath: handoff.relPath, position: handoff.position, playing: handoff.playing })
    if (!opened.ok) return opened
    const ready = () => this.player?.media()?.path === handoff.relPath ? this.player : null
    const started = performance.now()
    const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))
    while (!ready() && performance.now() - started < OPEN_WAIT_MS) await sleep(250)
    let player = ready()
    if (!player) return { ok: false, message: "player-timeout" }

    // Tracks first: changing the audio can reload the source, which would lose a seek.
    if (typeof handoff.audioIndex === "number" && handoff.audioIndex !== player.audioIndex()) player.setAudio(handoff.audioIndex)
    if (handoff.subtitle !== undefined && handoff.subtitle !== player.subtitle()) player.setSubtitle(handoff.subtitle)

    // The player may still be restoring its own saved position: seek until it holds.
    const target = Math.max(0, handoff.position)
    // The player opens there by itself (startFor); a seek only if it still lands elsewhere.
    let seeks = 0
    let settled = 0
    let off = 0
    while (performance.now() - started < HANDOFF_SETTLE_MS) {
      player = ready()
      const video = player?.video()
      if (player && video && video.readyState >= 1 && !video.seeking) {
        if (Math.abs(video.currentTime - target) > 5) {
          settled = 0
          if (++off >= 3 && seeks < 2) {
            player.seek(target)
            seeks++
            off = 0
          }
        } else if (++settled >= 2) break
      }
      await sleep(400)
    }
    player = ready()
    if (!player) return { ok: false, message: "player-lost" }
    if (handoff.playing) player.play()
    else player.pause()
    const at = player.video()?.currentTime ?? 0
    return { ok: Math.abs(at - target) <= 5, message: `at=${Math.round(at)} seeks=${seeks}` }
  }

  /** The player on screen (useCastReceiver mounts it with the player). */
  attachPlayer(player: RemotePlayer) {
    this.player = player
    const video = player.video()
    const report = () => this.reportNow()
    const events = ["play", "pause", "seeked", "ended", "loadedmetadata"]
    for (const type of events) video?.addEventListener(type, report)
    window.setTimeout(report, 0)
    return () => {
      for (const type of events) video?.removeEventListener(type, report)
      if (this.player === player) this.player = null
      window.setTimeout(report, 0)
    }
  }

  now(): Record<string, unknown> {
    const player = this.player
    const video = player?.video()
    const media = player?.media()
    if (!player || !video || !media) return { screen: location.pathname, player: false }
    return {
      screen: location.pathname,
      player: true,
      title: media.title,
      season: media.season,
      episode: media.episode,
      relPath: media.path,
      position: Math.round(video.currentTime),
      duration: Math.round(player.duration() || video.duration || media.duration || 0),
      playing: !video.paused && !video.ended,
      ended: video.ended,
      audioIndex: player.audioIndex(),
      subtitle: player.subtitle(),
    }
  }

  private reportNow() {
    this.send?.({ type: "now", ...this.now() })
  }

  private answer(command: RemoteCommand, ok: boolean, message = "") {
    this.send?.({ type: "remote-result", id: command.id, ok, message, now: this.now() })
  }

  async handle(command: RemoteCommand) {
    try {
      const result = await this.apply(command)
      this.answer(command, result.ok, result.message)
    } catch (error) {
      this.answer(command, false, error instanceof Error ? error.message : "error")
    }
  }

  private async apply(command: RemoteCommand): Promise<{ ok: boolean; message?: string }> {
    const { action, value } = command
    if (action === "open") return this.open(value)
    if (action === "home") {
      this.navigate("/")
      return { ok: true }
    }

    const player = this.player
    const video = player?.video()
    if (!player || !video) return { ok: false, message: "no-player" }
    const length = player.duration() || video.duration || 0
    const clamp = (seconds: number) => Math.max(0, length > 0 ? Math.min(seconds, length - 1) : seconds)

    switch (action) {
      case "play":
        player.play()
        break
      case "pause":
        player.pause()
        break
      case "seek":
        if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, message: "bad-value" }
        player.seek(clamp(value))
        break
      case "audio":
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return { ok: false, message: "bad-value" }
        if (value !== player.audioIndex()) player.setAudio(value)
        break
      case "subtitle":
        if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) {
          return { ok: false, message: "bad-value" }
        }
        if (value !== player.subtitle()) player.setSubtitle(value as number | null)
        break
      case "skip":
        if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, message: "bad-value" }
        player.seek(clamp(video.currentTime + value))
        break
      default:
        return { ok: false, message: "bad-action" }
    }
    await new Promise((resolve) => window.setTimeout(resolve, 400))
    return { ok: true }
  }

  /** Where a player opened by `open` starts (castOpening asks), while that page is the one on screen. */
  private pendingStart: { path: string; position: number; autoplay: boolean; until: number } | null = null

  startFor(): { position: number; autoplay: boolean } | null {
    const pending = this.pendingStart
    if (!pending || typeof window === "undefined") return null
    if (performance.now() > pending.until || location.pathname !== pending.path) return null
    return { position: pending.position, autoplay: pending.autoplay }
  }

  private async open(value: unknown): Promise<{ ok: boolean; message?: string }> {
    const target = value as { relPath?: unknown; position?: unknown; playing?: unknown } | null
    if (!target || typeof target.relPath !== "string") return { ok: false, message: "bad-value" }
    const url = VIDEO_API_PREFIX + encodeURIComponent(target.relPath)
    // Just opened, the app may still be loading its catalogue: wait for it a little.
    const waitFrom = performance.now()
    while (!this.findByVideo(url) && performance.now() - waitFrom < CATALOG_WAIT_MS) {
      await new Promise((resolve) => window.setTimeout(resolve, 300))
    }
    const movie = this.findByVideo(url)
    if (!movie) return { ok: false, message: "not-in-catalog" }
    if (!(movie.tmdbId > 0)) return { ok: false, message: "no-page" }

    const path = watchPath(movie)
    const position = typeof target.position === "number" && target.position > 0 ? target.position : 0
    // A new player for this page: it opens at `position` itself (no seek afterwards).
    const fresh = location.pathname !== path || this.player?.media()?.path !== target.relPath
    if (fresh && position > 0) {
      this.pendingStart = { path, position, autoplay: target.playing !== false, until: performance.now() + 20000 }
    }
    if (location.pathname !== path) this.navigate(path)

    // Wait for that title's player, then honour a starting point if one was asked.
    // CastMedia.path is the library file (relPath), as LocalVideoPlayer builds it.
    const opened = () => this.player?.media()?.path === target.relPath
    const started = performance.now()
    while (!opened() && performance.now() - started < OPEN_WAIT_MS) {
      await new Promise((resolve) => window.setTimeout(resolve, 250))
    }
    if (!opened()) return { ok: true, message: "opening" }
    // Already on this file (no new player): move it there.
    const video = this.player?.video()
    if (!fresh && position > 0 && video && Math.abs(video.currentTime - position) > 3) this.player?.seek(position)
    return { ok: true }
  }

  private findByVideo(url: string): Movie | null {
    for (const movie of this.catalog) {
      if (movie.trailerUrl === url) return movie
      for (const episode of movie.seriesEpisodes ?? []) if (episode.trailerUrl === url) return episode
      for (const season of movie.seasonList ?? []) {
        for (const episode of season.episodes) if (episode.trailerUrl === url) return episode
      }
    }
    return null
  }

  private navigate(path: string) {
    window.history.pushState(null, "", path)
    window.dispatchEvent(new PopStateEvent("popstate"))
  }
}

export const tvRemote = new TvRemote()
