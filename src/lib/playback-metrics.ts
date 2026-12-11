// Playback measurements, the same for every way a file plays (web player, server
// remux, native TV player): they are read off the <video> element's own media events,
// which the native stand-in (native-video.ts) fires too. One record per session goes
// to the server (/api/local-playback-metrics → .flick-data/playback-metrics.jsonl),
// so modes, files and devices can be compared under the same rules:
//
// - startupMs: from the first play request to the first "playing";
// - stalls / stallMs: playback stopped waiting for data, not counting seeks;
// - seeks: each seek's time until playback could continue ("seeked");
// - droppedFrames: from getVideoPlaybackQuality();
// - playedSeconds: wall time actually spent playing.
import { useEffect, useRef } from "react"

export interface PlaybackMetricsContext {
  relPath: string | null
  mode: "native" | "web" | "remux" | null
  /** Extra numbers known only at the end (e.g. the native player's own). */
  extra?: () => Record<string, unknown> | null
}

export function usePlaybackMetrics(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  { relPath, mode, extra }: PlaybackMetricsContext
) {
  const extraRef = useRef(extra)
  useEffect(() => {
    extraRef.current = extra
  })

  useEffect(() => {
    const video = videoRef.current
    if (!video || !relPath || !mode) return
    const now = () => performance.now()
    const mountedAt = now()
    let playRequestedAt = 0
    let firstPlayingAt = 0
    let stalls = 0
    let stallMs = 0
    let stallStartedAt = 0
    let seekStartedAt = 0
    const seekMs: number[] = []
    let playingSince = 0
    let playedMs = 0

    const endStall = () => {
      if (stallStartedAt) {
        stallMs += now() - stallStartedAt
        stallStartedAt = 0
      }
    }
    const onPlay = () => {
      if (!playRequestedAt) playRequestedAt = now()
    }
    const onPlaying = () => {
      if (!firstPlayingAt) firstPlayingAt = now()
      endStall()
      if (!playingSince) playingSince = now()
    }
    const stopClock = () => {
      if (playingSince) {
        playedMs += now() - playingSince
        playingSince = 0
      }
    }
    const onWaiting = () => {
      stopClock()
      if (!firstPlayingAt || video.seeking || seekStartedAt || video.paused || stallStartedAt) return
      stalls++
      stallStartedAt = now()
    }
    const onSeeking = () => {
      endStall()
      if (!seekStartedAt) seekStartedAt = now()
    }
    const onSeeked = () => {
      if (seekStartedAt) {
        seekMs.push(Math.round(now() - seekStartedAt))
        seekStartedAt = 0
      }
    }
    const onPause = () => {
      stopClock()
      endStall()
    }

    const events: [string, () => void][] = [
      ["play", onPlay], ["playing", onPlaying], ["waiting", onWaiting], ["seeking", onSeeking],
      ["seeked", onSeeked], ["pause", onPause], ["ended", onPause],
    ]
    for (const [name, handler] of events) video.addEventListener(name, handler)

    // Sent once per session, at the first of: the player closing, the page going
    // away, or the app going to the background (Home on the TV fires no pagehide,
    // and a backgrounded app may be killed without warning — those sessions were lost).
    let reported = false
    const report = () => {
      stopClock()
      endStall()
      if (reported || !playRequestedAt) return // opened and left without playing: nothing to measure
      reported = true
      let dropped: number | null
      try {
        dropped = video.getVideoPlaybackQuality?.().droppedVideoFrames ?? null
      } catch {
        dropped = null
      }
      const record = {
        relPath,
        mode,
        device: navigator.userAgent.match(/;\s*([^;)]+)\s+Build\//)?.[1] ?? null,
        loadToPlayingMs: firstPlayingAt ? Math.round(firstPlayingAt - mountedAt) : null,
        startupMs: firstPlayingAt ? Math.round(firstPlayingAt - playRequestedAt) : null,
        stalls,
        stallMs: Math.round(stallMs),
        seeks: seekMs.length,
        seekMs,
        droppedFrames: dropped,
        playedSeconds: Math.round(playedMs / 1000),
        ...(extraRef.current?.() ?? {}),
      }
      const body = new Blob([JSON.stringify(record)], { type: "application/json" })
      if (!navigator.sendBeacon?.("/api/local-playback-metrics", body)) {
        fetch("/api/local-playback-metrics", { method: "POST", body, keepalive: true }).catch(() => {})
      }
    }
    const onHidden = () => {
      if (document.visibilityState === "hidden") report()
    }
    window.addEventListener("pagehide", report)
    document.addEventListener("visibilitychange", onHidden)

    return () => {
      window.removeEventListener("pagehide", report)
      document.removeEventListener("visibilitychange", onHidden)
      for (const [name, handler] of events) video.removeEventListener(name, handler)
      report()
    }
  }, [videoRef, relPath, mode])
}
