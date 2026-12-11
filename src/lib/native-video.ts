// Native playback in the Flick TV app (android/, NativePlayer.kt).
//
// On a TV box, the WebView's <video> is the weak link: it can't decode the AC-3 /
// E-AC-3 / DTS / TrueHD audio most of the library carries, so the web player had to
// play a muted video next to a separately transcoded <audio> and keep the two in step
// by hand. The app instead plays the ORIGINAL file with Media3/ExoPlayer — the box's
// hardware video decoders, FFmpeg for that audio, one stream and one clock — on a
// surface UNDER the WebView, which turns transparent over it.
//
// The web player (LocalVideoPlayer) is left as it is: attachNativeVideo() makes its
// <video> element a stand-in for the native player. Its properties (currentTime,
// paused, duration…) and methods (play, pause…) are overridden on that one element,
// and the native player's state comes back as the element's usual media events
// (timeupdate, waiting, seeked…), so every listener — React's, media-sync's,
// JASSUB's — keeps working unchanged.
//
// Which files go native is decided per file from what the box can really decode
// (decidePlayback): the codec, its size, frame rate and bit depth against the box's
// hardware decoders. A video it can't decode in hardware (AV1 on an RK3528) is
// converted by the server instead (the existing remux pipeline).
import { isTV } from "@/lib/tv"
import { playerLog } from "@/lib/player-log"
import { dispatchNativeSubtitles, resetNativeSubtitles } from "@/lib/native-subtitles"

interface NativeHost {
  source?: () => string
  nativeCapabilities?: () => string
  nativeLoad?: (
    url: string,
    startSeconds: number,
    audioIndex: number,
    subtitleIndex: number,
    subtitleTrackId: string,
    play: boolean
  ) => void
  nativeSelectSubtitle?: (subtitleIndex: number, subtitleTrackId: string) => void
  nativePlay?: () => void
  nativePause?: () => void
  nativeSeek?: (seconds: number) => void
  nativeSetRate?: (rate: number) => void
  nativeSetVolume?: (volume: number) => void
  nativeSelectAudio?: (index: number) => void
  nativeSetRect?: (x: number, y: number, width: number, height: number, viewportWidth: number) => void
  nativeStop?: () => void
  nativePrewarm?: (url: string) => void
}

interface VideoDecoderCaps {
  name: string
  hardware: boolean
  maxWidth: number
  maxHeight: number
  fps1080: number
  fps2160: number
  tenBit: boolean
}

export interface DeviceCaps {
  video: Record<string, VideoDecoderCaps[]>
  audio: { platform: string[]; ffmpeg: string[]; passthrough: string[] }
  sdk: number
  model: string
}

export interface VideoFacts {
  codec: string
  profile: string
  pixFmt: string
  fieldOrder?: string
  width: number
  height: number
  fps?: number
}

interface NativeState {
  type: "state"
  state: "idle" | "buffering" | "ready" | "ended"
  position: number
  duration: number
  buffered: number
  playWhenReady: boolean
  playing: boolean
  rate: number
  width: number
  height: number
  dropped: number
}

export interface NativeMetrics {
  type: "metrics"
  reason: string
  firstFrameMs: number
  stalls: number
  stallMs: number
  droppedFrames: number
  seekMs: number[]
  videoDecoder: string
  audioDecoder: string
  bandwidthBps: number
  javaHeapMb: number
}

/** Subtitle samples of the selected track, raw, as the player read them. */
export interface NativeSubtitles {
  type: "subs"
  track: string
  mime: string
  header?: string
  samples: [number, string][]
}

type NativeEvent =
  | NativeState
  | NativeMetrics
  | NativeSubtitles
  | { type: "error"; code: string; message: string }

declare global {
  interface Window {
    /** Called by the app with the native player's events. */
    __flickNative?: (event: NativeEvent) => void
  }
}

function host(): NativeHost | null {
  const candidate = (window as unknown as { FlickTV?: NativeHost }).FlickTV
  return candidate?.nativeLoad ? candidate : null
}

let capsCache: DeviceCaps | null | undefined

/**
 * The box's decoders, or null when there is no native player: not the TV app, an
 * app without it, the bundled (TMDB) UI, or switched off with localStorage
 * `flick:native-player` = "0" (to compare against the web player).
 */
export function nativeCaps(): DeviceCaps | null {
  if (capsCache !== undefined) return capsCache
  capsCache = null
  try {
    const bridge = host()
    if (!isTV() || !bridge?.nativeCapabilities || bridge.source?.() !== "pc") return capsCache
    if (window.localStorage.getItem("flick:native-player") === "0") return capsCache
    capsCache = JSON.parse(bridge.nativeCapabilities()) as DeviceCaps
  } catch {
    capsCache = null
  }
  return capsCache
}

const VIDEO_MIMES: Record<string, string> = {
  h264: "video/avc",
  hevc: "video/hevc",
  vp9: "video/x-vnd.on2.vp9",
  av1: "video/av01",
  mpeg2video: "video/mpeg2",
  mpeg4: "video/mp4v-es",
}

const AUDIO_MIMES: Record<string, string> = {
  aac: "audio/mp4a-latm",
  mp3: "audio/mpeg",
  opus: "audio/opus",
  vorbis: "audio/vorbis",
  flac: "audio/flac",
  alac: "audio/alac",
  ac3: "audio/ac3",
  eac3: "audio/eac3",
  dts: "audio/vnd.dts",
  truehd: "audio/true-hd",
}

/** Containers ExoPlayer reads (Matroska/WebM, MP4/MOV, MPEG-TS/M2TS, AVI, FLV…). */
const NATIVE_CONTAINERS = /\.(mkv|webm|mp4|m4v|mov|ts|m2ts|mts|avi|flv)$/i

function tenBit(video: VideoFacts): boolean {
  return /10|12/.test(video.pixFmt) || /high 10/i.test(video.profile)
}

/** A hardware decoder that handles this stream at its size, frame rate and depth. */
export function videoDecodable(video: VideoFacts, caps: DeviceCaps): boolean {
  const mime = VIDEO_MIMES[video.codec]
  if (!mime) return false
  const needsTenBit = tenBit(video)
  const big = video.height > 1088 || video.width > 1920
  return (caps.video[mime] || []).some((decoder) => {
    if (!decoder.hardware) return false
    if (decoder.maxWidth < video.width || decoder.maxHeight < video.height) return false
    if (needsTenBit && !decoder.tenBit) return false
    const maxFps = big ? decoder.fps2160 : decoder.fps1080
    return !video.fps || !maxFps || maxFps + 0.5 >= video.fps
  })
}

export function audioDecodable(codec: string, caps: DeviceCaps): boolean {
  const mime = codec.startsWith("pcm_") ? "audio/raw" : AUDIO_MIMES[codec]
  if (!mime) return false
  return [caps.audio.platform, caps.audio.ffmpeg, caps.audio.passthrough].some((list) => list.includes(mime))
}

/**
 * How this file plays on this device:
 * - "native": the original file, decoded by the box (hardware video);
 * - "server": the server converts it (a video the box can't decode in hardware);
 * - "web": the browser path (anything else — the native player can't open it).
 */
export function decidePlayback(
  relPath: string,
  info: { video?: VideoFacts | null; audioTracks: { codec: string }[] },
  caps: DeviceCaps
): "native" | "server" | "web" {
  if (info.video && !videoDecodable(info.video, caps)) return "server"
  if (!NATIVE_CONTAINERS.test(relPath)) return "web"
  if (info.audioTracks.length && !info.audioTracks.some((track) => audioDecodable(track.codec, caps))) return "web"
  return "native"
}

// ---- The <video> stand-in ----

const OVERRIDDEN = [
  "currentTime", "duration", "paused", "ended", "seeking", "readyState", "networkState",
  "buffered", "seekable", "played", "videoWidth", "videoHeight", "playbackRate", "volume",
  "muted", "error", "play", "pause", "load", "requestVideoFrameCallback",
  "cancelVideoFrameCallback", "getVideoPlaybackQuality",
] as const

function timeRanges(start: number, end: number): TimeRanges {
  const empty = end <= start
  return {
    length: empty ? 0 : 1,
    start: () => start,
    end: () => end,
  } as TimeRanges
}

/** A subtitle track for the native player: its index among the file's subtitles and
 *  its Matroska track number (the stream's position among all streams, from 1). */
export interface NativeSubtitleChoice {
  index: number
  trackId: string
}

export interface NativeVideo {
  load(url: string, startSeconds: number, audioIndex: number, subtitle: NativeSubtitleChoice | null, play: boolean): void
  selectAudio(index: number): void
  selectSubtitle(subtitle: NativeSubtitleChoice | null): void
  /** Native session numbers (decoders, first frame…), once known. */
  metrics(): NativeMetrics | null
  /** Reads another file's layout ahead of its playback (the next episode). */
  prewarm(url: string): void
  detach(): void
}

const HTML_CLASS = "flick-native-video"

/** Makes `video` a stand-in for the native player until detach(). */
export function attachNativeVideo(video: HTMLVideoElement): NativeVideo | null {
  const bridge = host()
  if (!bridge) return null

  let state: NativeState = {
    type: "state", state: "idle", position: 0, duration: 0, buffered: 0, playWhenReady: false,
    playing: false, rate: 1, width: 0, height: 0, dropped: 0,
  }
  let receivedAt = performance.now()
  let lastTime = 0
  let wantPlaying = false
  let seeking = false
  let seekTarget = 0
  let ended = false
  let metadata = false
  let readyState = 0
  let rate = 1
  let volume = 1
  let muted = false
  let error: { code: number; message: string } | null = null
  let lastMetrics: NativeMetrics | null = null
  let detached = false
  // Where the file was opened (the resume point): the player's own "seek there"
  // before the first frame is then not a second seek.
  let openedAt = 0

  const fire = (name: string) => video.dispatchEvent(new Event(name))

  const currentTime = () => {
    if (seeking) return seekTarget
    if (!state.playing) return state.position
    const elapsed = ((performance.now() - receivedAt) / 1000) * state.rate
    const time = Math.min(state.position + Math.min(elapsed, 1), state.duration || Infinity)
    // Never backwards between two reports: subtitles and the seek bar would twitch.
    lastTime = Math.max(lastTime, time)
    return lastTime
  }

  // ---- Frames for JASSUB (requestVideoFrameCallback) ----
  const frameCallbacks = new Map<number, VideoFrameRequestCallback>()
  let nextCallbackId = 1
  let frameLoop = 0
  let lastFrameAt = 0
  let presentedFrames = 0
  let forceFrame = false
  const FRAME_INTERVAL_MS = 1000 / 30
  const runFrames = (now: number) => {
    frameLoop = 0
    if (detached || frameCallbacks.size === 0) return
    if ((state.playing && now - lastFrameAt >= FRAME_INTERVAL_MS) || forceFrame) {
      forceFrame = false
      lastFrameAt = now
      presentedFrames++
      const callbacks = [...frameCallbacks.values()]
      frameCallbacks.clear()
      const metadata = {
        mediaTime: currentTime(),
        width: state.width,
        height: state.height,
        presentationTime: now,
        expectedDisplayTime: now,
        presentedFrames,
        processingDuration: 0,
      }
      for (const callback of callbacks) {
        try {
          callback(now, metadata)
        } catch {
          // One subscriber's error must not stop the others.
        }
      }
    }
    if (frameCallbacks.size) frameLoop = requestAnimationFrame(runFrames)
  }
  const ensureFrameLoop = () => {
    if (!frameLoop && !detached) frameLoop = requestAnimationFrame(runFrames)
  }

  const define = (name: string, descriptor: PropertyDescriptor) =>
    Object.defineProperty(video, name, { configurable: true, ...descriptor })

  define("currentTime", {
    get: currentTime,
    set: (value: number) => {
      const target = Math.max(0, Math.min(Number(value) || 0, state.duration || Infinity))
      if (readyState < 3 && !seeking && Math.abs(target - openedAt) < 0.5) return
      seeking = true
      seekTarget = target
      lastTime = 0
      ended = false
      bridge.nativeSeek?.(target)
      fire("seeking")
      fire("timeupdate")
    },
  })
  define("duration", { get: () => (state.duration > 0 ? state.duration : NaN) })
  define("paused", { get: () => !wantPlaying || ended })
  define("ended", { get: () => ended })
  define("seeking", { get: () => seeking })
  define("readyState", { get: () => readyState })
  define("networkState", { get: () => 2 })
  define("buffered", { get: () => timeRanges(Math.min(state.position, state.buffered), state.buffered) })
  define("seekable", { get: () => timeRanges(0, state.duration) })
  define("played", { get: () => timeRanges(0, 0) })
  define("videoWidth", { get: () => state.width })
  define("videoHeight", { get: () => state.height })
  define("error", { get: () => error })
  define("playbackRate", {
    get: () => rate,
    set: (value: number) => {
      if (!(value > 0) || value === rate) return
      rate = value
      bridge.nativeSetRate?.(value)
      fire("ratechange")
    },
  })
  define("volume", {
    get: () => volume,
    set: (value: number) => {
      volume = Math.max(0, Math.min(1, Number(value)))
      bridge.nativeSetVolume?.(muted ? 0 : volume)
      fire("volumechange")
    },
  })
  define("muted", {
    get: () => muted,
    set: (value: boolean) => {
      if (Boolean(value) === muted) return
      muted = Boolean(value)
      bridge.nativeSetVolume?.(muted ? 0 : volume)
      fire("volumechange")
    },
  })
  define("play", {
    value: () => {
      if (ended) {
        ended = false
        bridge.nativeSeek?.(0)
      }
      if (!wantPlaying) {
        wantPlaying = true
        bridge.nativePlay?.()
        fire("play")
      }
      return Promise.resolve()
    },
  })
  define("pause", {
    value: () => {
      if (!wantPlaying) return
      wantPlaying = false
      bridge.nativePause?.()
      fire("pause")
    },
  })
  define("load", { value: () => {} })
  define("requestVideoFrameCallback", {
    value: (callback: VideoFrameRequestCallback) => {
      const id = nextCallbackId++
      frameCallbacks.set(id, callback)
      ensureFrameLoop()
      return id
    },
  })
  define("cancelVideoFrameCallback", { value: (id: number) => frameCallbacks.delete(id) })
  define("getVideoPlaybackQuality", {
    value: () => ({
      creationTime: performance.now(),
      droppedVideoFrames: state.dropped,
      totalVideoFrames: presentedFrames,
      corruptedVideoFrames: 0,
    }),
  })

  // ---- Native state → element state and events ----
  const onState = (next: NativeState) => {
    const previous = state
    state = next
    receivedAt = performance.now()
    if (!next.playing || Math.abs(next.position - previous.position) > 1.5) lastTime = 0

    if (!metadata && next.duration > 0) {
      metadata = true
      readyState = Math.max(readyState, 1)
      playerLog(`native metadata state=${next.state} playWhenReady=${next.playWhenReady}`)
      fire("durationchange")
      fire("loadedmetadata")
    }
    if (next.duration !== previous.duration && metadata && previous.duration > 0) fire("durationchange")
    if (next.width !== previous.width || next.height !== previous.height) fire("resize")

    if (next.state === "buffering") {
      readyState = metadata ? 2 : readyState
      if (wantPlaying && !seeking) fire("waiting")
    } else if (next.state === "ready") {
      const wasReady = readyState >= 3
      if (readyState < 2) fire("loadeddata")
      readyState = 4
      if (!wasReady) {
        fire("canplay")
        fire("canplaythrough")
      }
      if (seeking) {
        seeking = false
        forceFrame = true
        ensureFrameLoop()
        fire("seeked")
      }
    }
    if (next.playing && !previous.playing) {
      wantPlaying = true
      fire("playing")
    }
    // Paused by the app itself (left with Home): the page has to know.
    if (!next.playWhenReady && previous.playWhenReady && wantPlaying && next.state !== "ended") {
      playerLog(`native paused itself (state=${next.state})`)
      wantPlaying = false
      fire("pause")
    }
    if (next.rate !== rate && next.rate > 0) {
      rate = next.rate
      fire("ratechange")
    }
    if (next.buffered !== previous.buffered) fire("progress")
    fire("timeupdate")
    if (next.state === "ended" && !ended) {
      ended = true
      wantPlaying = false
      fire("pause")
      fire("ended")
    }
  }

  window.__flickNative = (event: NativeEvent) => {
    if (detached) return
    if (event.type === "state") onState(event)
    else if (event.type === "metrics") lastMetrics = event
    else if (event.type === "subs") dispatchNativeSubtitles(event)
    else if (event.type === "error") {
      error = { code: 4, message: event.message }
      fire("error")
    }
  }

  // ---- Where to draw: the element's box, kept up to date ----
  let rectFrame = 0
  const sendRect = () => {
    rectFrame = 0
    if (detached) return
    const box = video.getBoundingClientRect()
    bridge.nativeSetRect?.(box.left, box.top, box.width, box.height, window.innerWidth)
  }
  const scheduleRect = () => {
    if (!rectFrame) rectFrame = requestAnimationFrame(sendRect)
  }
  const resizeObserver = new ResizeObserver(scheduleRect)
  resizeObserver.observe(video)
  window.addEventListener("scroll", scheduleRect, true)
  window.addEventListener("resize", scheduleRect)

  // The page goes see-through over the video (global.css, html.flick-native-video).
  video.setAttribute("data-native-video", "")
  document.documentElement.classList.add(HTML_CLASS)

  return {
    load(url, startSeconds, audioIndex, subtitle, play) {
      playerLog(`native load start=${startSeconds} play=${play}`)
      // Opened playing = a <video autoplay>: "play" fires now, "playing" once it runs.
      const announcePlay = play && !wantPlaying
      wantPlaying = play
      openedAt = startSeconds
      state = { ...state, position: startSeconds }
      error = null
      ended = false
      metadata = false
      readyState = 0
      resetNativeSubtitles()
      bridge.nativeLoad?.(
        new URL(url, location.href).href,
        startSeconds,
        audioIndex,
        subtitle?.index ?? -1,
        subtitle?.trackId ?? "",
        play
      )
      // A load builds a new player at full volume: keep it muted if the page muted it
      // (VICIO Cast with the sound on the phone, or the person's own mute).
      bridge.nativeSetVolume?.(muted ? 0 : volume)
      sendRect()
      if (announcePlay) fire("play")
    },
    selectAudio(index) {
      bridge.nativeSelectAudio?.(index)
    },
    selectSubtitle(subtitle) {
      bridge.nativeSelectSubtitle?.(subtitle?.index ?? -1, subtitle?.trackId ?? "")
    },
    metrics: () => (lastMetrics ? { ...lastMetrics, droppedFrames: state.dropped } : null),
    prewarm(url) {
      bridge.nativePrewarm?.(new URL(url, location.href).href)
    },
    detach() {
      if (detached) return
      detached = true
      bridge.nativeStop?.()
      if (window.__flickNative) delete window.__flickNative
      resizeObserver.disconnect()
      window.removeEventListener("scroll", scheduleRect, true)
      window.removeEventListener("resize", scheduleRect)
      if (rectFrame) cancelAnimationFrame(rectFrame)
      if (frameLoop) cancelAnimationFrame(frameLoop)
      for (const name of OVERRIDDEN) delete (video as unknown as Record<string, unknown>)[name]
      video.removeAttribute("data-native-video")
      document.documentElement.classList.remove(HTML_CLASS)
    },
  }
}
