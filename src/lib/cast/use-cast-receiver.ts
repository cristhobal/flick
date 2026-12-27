// The TV player's side of a VICIO Cast session (see protocol.ts, receiver.ts).
//
// LocalVideoPlayer stays the player: this hook only drives it through the same
// controls the remote uses (play, pause, seek, tracks), and reports what it
// does. That keeps every playback path (native ExoPlayer, the two-element web
// player, the server remux) working under a session without changes.
//
// Start: the title opens paused at the phone's position (castOpening). Once the
// picture is there, the TV says `ready`; the phone, with its audio loaded at the
// same point, answers with `play` at an instant on the shared clock, and both
// start then.
//
// Holding: in "phone" mode the sound is on the phone, so the picture never runs
// on alone. A seek (from the phone or the TV remote), the phone's audio
// rebuffering, or the phone dropping off the network pause the picture "held";
// it resumes on the phone's `release`, at a shared instant again. A pause made
// by a person is a plain pause and stays.
import { useEffect, useRef } from "react"
import { castReceiver, type CastStart } from "@/lib/cast/receiver"
import { castSessionActive } from "@/lib/cast/sender"
import type { CastCommand, CastMedia, CastState } from "@/lib/cast/protocol"
import { playerLog } from "@/lib/player-log"
import { tvRemote } from "@/lib/remote/tv-remote"

const STATE_INTERVAL_MS = 1000
const END_GRACE_S = 3
const READY_POLL_MS = 150
const READY_MAX_WAIT_MS = 30000

export interface CastPlayerControls {
  contentId?: string
  media: () => CastMedia | null
  video: () => HTMLVideoElement | null
  play: () => void
  pause: () => void
  seek: (seconds: number) => void
  setAudio: (index: number) => void
  setSubtitle: (index: number | null) => void
  setRate: (rate: number) => void
  /** Silences the TV's own sound (the phone plays it) without touching the viewer's volume. */
  silence: (on: boolean) => void
  audioIndex: () => number
  subtitle: () => number | null
  duration: () => number
}

/**
 * Where this title opens and whether it starts by itself. Under a session it opens
 * where the phone was and waits for the session's start.
 */
export function castOpening(contentId: string | undefined, saved: number): { position: number; autoplay: boolean } {
  // Opened by a hand-off (TV ↔ phone): straight at the other device's second, instead
  // of this device's own saved point followed by a seek (each one a reload).
  const handedOver = tvRemote.startFor()
  if (handedOver) return handedOver
  const start = castReceiver.startFor(contentId)
  if (start) return { position: start.position ?? saved, autoplay: false }
  if (castReceiver.session) return { position: saved, autoplay: false }
  // The phone, casting: this title plays on the TV (LocalVideoPlayer sends it there).
  if (castSessionActive()) return { position: saved, autoplay: false }
  return { position: saved, autoplay: true }
}

export function useCastReceiver(controlsRef: React.RefObject<CastPlayerControls>) {
  const contentId = controlsRef.current?.contentId
  const stateSeq = useRef(0)
  const lastCommand = useRef(0)
  const held = useRef(false)
  const commandedSeek = useRef(false)
  /** The phone's last seek: a `release` still carrying the position from before it is stale. */
  const lastSeek = useRef<{ to: number; at: number } | null>(null)
  /** The session `lastCommand` counts for: each cast numbers its commands from 1 again. */
  const commandSession = useRef<string | null>(null)

  useEffect(() => {
    castReceiver.begin()
    const controls = () => controlsRef.current
    let disposed = false
    let readyTimer = 0
    let stateTimer = 0
    const scheduled = new Set<number>()

    const session = () => castReceiver.session
    const phoneMode = () => session()?.mode === "phone"

    const sendState = () => {
      const s = session()
      const c = controls()
      const video = c?.video()
      if (!s || !c || !video || !castReceiver.clock.synced) return
      const state: Omit<CastState, "session"> = {
        type: "state",
        seq: ++stateSeq.current,
        pos: video.currentTime,
        at: castReceiver.clock.now(),
        playing: !video.paused && !video.ended,
        rate: video.playbackRate || 1,
        buffering: video.readyState < 3 && !video.paused,
        held: held.current,
        ended: video.ended,
        mode: s.mode,
        duration: c.duration() || video.duration || 0,
        audioIndex: c.audioIndex(),
        subtitle: c.subtitle(),
        contentId: c.contentId,
        media: c.media() ?? undefined,
        lastSeq: lastCommand.current,
      }
      castReceiver.sendSession(state as unknown as Record<string, unknown>)
    }

    /** Runs `action` when the shared clock reaches `startAt` (now if absent or past). */
    const at = (startAt: number | undefined, action: () => void) => {
      const delay = typeof startAt === "number" ? startAt - castReceiver.clock.now() : 0
      if (delay <= 4) return action()
      const timer = window.setTimeout(() => {
        scheduled.delete(timer)
        if (!disposed) action()
      }, delay)
      scheduled.add(timer)
    }
    const cancelScheduled = () => {
      for (const timer of scheduled) window.clearTimeout(timer)
      scheduled.clear()
    }

    const holdPicture = (reason: string) => {
      const video = controls()?.video()
      if (!video || video.paused) return
      // The last seconds run out on their own: the phone's sound ending there is no
      // reason to stop the picture — that would keep the next episode from starting.
      const length = controls()?.duration() || video.duration || 0
      if (video.ended || (length > 0 && length - video.currentTime < END_GRACE_S)) return
      playerLog(`cast: hold (${reason})`)
      held.current = true
      controls()?.pause()
    }

    // ---- the session's start on this title ----
    let pendingStart: CastStart | null = null
    const beginStart = () => {
      window.clearInterval(readyTimer)
      const s = session()
      if (!s) return
      const c = controls()
      const start = castReceiver.startFor(c?.contentId)
      pendingStart = start ?? {
        // The TV moved on by itself (next episode): the phone follows from wherever it opened.
        session: s.id,
        media: c?.media() as CastMedia,
        position: null,
        playing: true,
        rate: 1,
        mode: s.mode,
      }
      if (start) castReceiver.consumeStart(start)
      c?.silence(s.mode === "phone")
      const startedAt = performance.now()
      let applied = false
      readyTimer = window.setInterval(() => {
        const video = controls()?.video()
        const start = pendingStart
        if (!video || !start) return
        if (performance.now() - startedAt > READY_MAX_WAIT_MS) {
          window.clearInterval(readyTimer)
          return
        }
        if (video.readyState < 1) return
        if (!applied) {
          applied = true
          const ctl = controls()
          if (start.audioIndex !== undefined && start.audioIndex !== ctl?.audioIndex()) ctl?.setAudio(start.audioIndex)
          if (start.subtitle !== undefined && start.subtitle !== ctl?.subtitle()) ctl?.setSubtitle(start.subtitle)
          if (start.rate && start.rate !== video.playbackRate) ctl?.setRate(start.rate)
          if (!video.paused) ctl?.pause()
          if (start.position !== null && Math.abs(video.currentTime - start.position) > 0.05) {
            commandedSeek.current = true
            ctl?.seek(start.position)
          }
          return
        }
        if (video.seeking || video.readyState < 3) return
        if (start.position !== null && Math.abs(video.currentTime - start.position) > 1) return
        window.clearInterval(readyTimer)
        pendingStart = null
        held.current = start.playing
        playerLog(`cast: ready at ${video.currentTime.toFixed(2)}`)
        castReceiver.sendSession({
          type: "ready",
          pos: video.currentTime,
          at: castReceiver.clock.now(),
          playing: start.playing,
          media: controls()?.media() ?? start.media,
          audioIndex: controls()?.audioIndex(),
          subtitle: controls()?.subtitle(),
          duration: controls()?.duration(),
        })
        sendState()
      }, READY_POLL_MS)
    }

    // ---- commands from the phone ----
    const onCommand = (command: CastCommand) => {
      // A new cast (the phone stopped and cast again, or its app restarted) counts
      // from 1: what the previous one sent must not make its commands look repeated.
      if (command.session !== commandSession.current) {
        commandSession.current = command.session
        lastCommand.current = 0
        lastSeek.current = null
      }
      if (command.seq <= lastCommand.current) return
      lastCommand.current = command.seq
      const c = controls()
      const video = c?.video()
      castReceiver.sendSession({ type: "ack", seq: command.seq })
      if (!c || !video) return
      playerLog(`cast: cmd ${command.action} ${JSON.stringify(command.value ?? "")}`)
      switch (command.action) {
        case "play":
        case "release":
          cancelScheduled()
          at(command.startAt, () => {
            held.current = false
            // A start from before a seek (sent while the phone still saw the old position)
            // must not take the picture back there: the seek wins.
            const seek = lastSeek.current
            const stale =
              seek !== null &&
              performance.now() - seek.at < 10_000 &&
              typeof command.position === "number" &&
              Math.abs(command.position - seek.to) > 2
            if (stale) playerLog(`cast: ignoring stale start at ${command.position} (seeked to ${seek.to})`)
            if (!stale && typeof command.position === "number" && Math.abs(video.currentTime - command.position) > 0.3) {
              commandedSeek.current = true
              c.seek(command.position)
            }
            c.play()
          })
          break
        case "pause":
          cancelScheduled()
          held.current = false
          c.pause()
          if (typeof command.value === "number") {
            commandedSeek.current = true
            c.seek(command.value)
          }
          break
        case "hold":
          holdPicture("phone buffering")
          break
        case "seek":
          if (typeof command.value !== "number") break
          cancelScheduled()
          if (phoneMode() && !video.paused) {
            held.current = true
            c.pause()
          }
          commandedSeek.current = true
          lastSeek.current = { to: command.value, at: performance.now() }
          c.seek(command.value)
          break
        case "rate":
          if (typeof command.value === "number") c.setRate(command.value)
          break
        case "audio":
          if (typeof command.value === "number") c.setAudio(command.value)
          break
        case "subtitle":
          c.setSubtitle(typeof command.value === "number" ? command.value : null)
          break
        case "mode":
          at(command.startAt, () => c.silence(command.value === "phone"))
          break
      }
      window.setTimeout(sendState, 0)
    }

    // ---- what the player does, from the viewer or the session ----
    const video = controls()?.video()
    const onEvent = (event: Event) => {
      if (!session()) return
      const v = event.currentTarget as HTMLVideoElement
      if (event.type === "seeking") {
        // A seek made on the TV itself: hold the picture until the phone's audio is there too.
        if (!commandedSeek.current && phoneMode() && !v.paused && !pendingStart) holdPicture("tv seek")
      }
      if (event.type === "seeked") commandedSeek.current = false
      // Mid-seek the position is the old one: the phone would load its audio there.
      // The state goes out once the seek lands.
      else if (commandedSeek.current) return
      sendState()
    }
    const events = ["play", "pause", "playing", "waiting", "seeking", "seeked", "ratechange", "ended"]
    for (const type of events) video?.addEventListener(type, onEvent)
    stateTimer = window.setInterval(() => {
      const v = controls()?.video()
      // Also while held: the phone has to know the picture waits for it.
      if (session() && v && (!v.paused || held.current)) sendState()
    }, STATE_INTERVAL_MS)

    const detach = castReceiver.attach({
      contentId,
      onCommand,
      onSessionChange: () => {
        const s = session()
        if (!s) {
          // Casting stopped on the phone: the TV stops too and its sound comes back.
          cancelScheduled()
          window.clearInterval(readyTimer)
          pendingStart = null
          held.current = false
          commandedSeek.current = false
          lastSeek.current = null
          commandSession.current = null
          lastCommand.current = 0
          controls()?.pause()
          controls()?.silence(false)
          return
        }
        beginStart()
      },
      onPeer: (online) => {
        if (!online && phoneMode()) holdPicture("phone offline")
        sendState()
      },
    })

    if (session()) beginStart()

    // The same controls answer remote commands from the PC (lib/remote/tv-remote.ts).
    const detachRemote = tvRemote.attachPlayer({
      media: () => controls()?.media() ?? null,
      video: () => controls()?.video() ?? null,
      play: () => controls()?.play(),
      pause: () => controls()?.pause(),
      seek: (seconds) => controls()?.seek(seconds),
      duration: () => controls()?.duration() ?? 0,
      setAudio: (index) => controls()?.setAudio(index),
      setSubtitle: (index) => controls()?.setSubtitle(index),
      audioIndex: () => controls()?.audioIndex() ?? 0,
      subtitle: () => controls()?.subtitle() ?? null,
    })

    return () => {
      disposed = true
      detach()
      detachRemote()
      cancelScheduled()
      window.clearInterval(readyTimer)
      window.clearInterval(stateTimer)
      for (const type of events) video?.removeEventListener(type, onEvent)
      controls()?.silence(false)
      // Leaving the player ends the session — unless another title takes over at
      // once (the next episode, or one the phone asked for).
      if (castReceiver.session) {
        window.setTimeout(() => {
          if (castReceiver.session && !castReceiver.hasPlayer()) castReceiver.endFromTv()
        }, 1500)
      }
    }
    // One session binding per mounted title (the player remounts per file).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentId])
}
