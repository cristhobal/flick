// Thin wrapper around JASSUB (WASM libass) so subtitle tracks render with their real
// styling — fonts, colors, outlines, positioning, \tags — instead of being flattened
// to plain WebVTT text. Every text track goes through here: ASS/SSA as-is, SRT and
// friends converted to ASS server-side (see local-media-server.mjs).
//
// Timing: JASSUB draws on requestVideoFrameCallback, i.e. at the mediaTime of the
// frame actually on screen, so the line always matches the picture — including
// across seeks and in native two-element mode, where media-sync keeps that video
// locked to the <audio> the viewer hears.
//
// Why it's built the way it is — three things made subtitles slow or missing:
//
// 1. A subtitle track lives interleaved through the whole file, so the server needs a
//    full read of it (~30 s for a 1.3 GB episode on an external drive) to hand over
//    the complete track. JASSUB's `ready` waits for that download when given a
//    `subUrl`, and the previous wrapper tore the instance down after 6 s and gave up
//    after three tries — so a slow extraction meant subtitles that never showed.
//    Now the instance starts with an EMPTY track (ready as soon as the WASM and the
//    file's fonts are loaded) and track data is pushed in afterwards.
// 2. Instead of waiting for the full track, a *window* around the playhead is
//    fetched first (the server reads only that stretch: ~2 s cold) and shown at
//    once; further windows are fetched ahead of the playhead or after a seek, and
//    the full track — requested in parallel — replaces them all once it lands.
// 3. JASSUB only renders on a new video frame. A track picked while paused stayed
//    blank until playback resumed; every track change now forces a repaint at the
//    current position.
//
// Looks: what is said is drawn in VICIO's one style whatever the file asks for, and
// signs and songs as their author made them (subtitle-style.mjs). The track is kept as
// it came and dressed on its way to the screen, so another size only draws it again.
//
// One JASSUB instance lives for the whole player (switching track = `setTrack`, no
// worker restart), and every fetched track is kept in memory, so turning subtitles
// off and back on, or switching back to a language already seen, is immediate.
//
// Canvas ownership: JASSUB *transfers control of its canvas to an OffscreenCanvas*
// in its constructor, and a canvas can only be transferred once ever. So the canvas
// can NOT be a React-rendered element reused across instances. React owns a stable,
// empty container <div> (containerRef) and this hook creates a brand-new <canvas>
// inside it per instance, removing it on cleanup.
import { useCallback, useEffect, useRef, useState } from "react"
import JASSUB from "jassub"
import {
  NATIVE_SUBTITLE_PREFIX,
  TEXT_SUBTITLE_HEADER,
  assTrackHeader,
  sampleToAss,
  subscribeNativeSubtitles,
} from "@/lib/native-subtitles"
import { DIALOGUE, dialogueBottom, dialogueSize, dressHeader, fontsOf, lineDresser, readHeader, smallScreenBoost, splitAss, STYLE_BOTTOM, type Look } from "@/lib/subtitle-style.mjs"
// The worker script is dist/worker/worker.js — the RPC wrapper that actually exposes
// the ASSRenderer class (via abslink/comlink) for the main thread to talk to. It's easy
// to mistake dist/wasm/jassub-worker.js for the worker entry point since it also looks
// like a "worker" script, but that file is only the Emscripten-generated WASM glue that
// worker.js imports internally — pointing workerUrl at it spins up a worker that never
// answers the RPC handshake, so `instance.ready` just hangs forever with no error.
// It's loaded through ./jassub-worker.ts, which runs worker.js after a fix for
// Android fullscreen (no low-latency canvas — see jassub-worker-no-desync.ts).
import workerUrl from "./jassub-worker?worker&url"
// eslint-disable-next-line import/no-unresolved
import wasmUrl from "jassub/dist/wasm/jassub-worker.wasm?url"
// eslint-disable-next-line import/no-unresolved
import modernWasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url"
// JASSUB only auto-loads its bundled fallback font when you pass NEITHER
// `availableFonts['liberation sans']` NOR `defaultFont` — and even then it
// resolves `./default.woff2` against the wrong base under Vite and 404s. So load
// it explicitly. Without a real fallback font, any subtitle whose declared font
// isn't among the file's embedded attachments (or if those fail to fetch in the
// worker) renders as *nothing* — "failed to find any fallback with glyph 0x0".
// eslint-disable-next-line import/no-unresolved
import fallbackFontUrl from "jassub/dist/default.woff2?url"

// A valid track with no events: what the instance starts with, and what it shows
// while subtitles are off.
const EMPTY_TRACK = [
  "[Script Info]",
  "ScriptType: v4.00+",
  "PlayResX: 384",
  "PlayResY: 288",
  "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,16,&Hffffff,&Hffffff,&H0,&H0,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1",
  "",
  "[Events]",
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  "",
].join("\n")

export interface SubtitleLook extends Look {
  /** Seconds the lines are held back (or, below 0, brought forward). */
  delay?: number
}

// The complete track means reading the whole file, on the disk the film itself is coming
// from: it waits until that has started and has something stored.
const FULL_TRACK_DELAY_MS = 5000

// Window around the playhead: a little before it (a line that started just before
// still has to show) and a couple of minutes after.
const WINDOW_BEFORE_S = 15
const WINDOW_AFTER_S = 150
// Fetch the next window this long before the current one runs out.
const WINDOW_PREFETCH_S = 45
// If the worker hasn't come up by then (it occasionally never completes its
// handshake under heavy load), start a fresh one. Only WASM + fonts gate `ready`
// now — no subtitle download — so this never trips on a slow extraction.
const INIT_TIMEOUT_MS = 10000
const MAX_INIT_ATTEMPTS = 3
const WINDOW_RETRY_MS = 1500

interface TrackData {
  // The full track has arrived: `full` holds it and no more windows are needed.
  complete: boolean
  full: string
  // Partial state, from windows: the script header (styles…) and every distinct
  // event line seen so far, plus the time ranges those windows covered.
  header: string
  lines: Set<string>
  ranges: Array<[number, number]>
  /** The stretch being fetched now. */
  coming: { from: number; to: number; stop: AbortController } | null
  fullRequested: boolean
  // Native tracks: the current instance already has the header and lines so far.
  shown?: boolean
  // Set by whichever effect run currently displays this track. Network responses
  // only update the data above and then call this, so a response that lands after
  // the effect re-ran (new instance, …) still reaches the screen.
  onFull?: () => void
  onLines?: (fresh: string[], first: boolean) => void
  kick?: () => void
}

function newTrackData(): TrackData {
  return { complete: false, full: "", header: "", lines: new Set(), ranges: [], coming: null, fullRequested: false }
}

function partialTrack(data: TrackData): string {
  return `${data.header}\n${[...data.lines].join("\n")}\n`
}

// System fonts by family, fetched once per page from the server (fontconfig, or the
// Windows fonts folder). null = the server has none by that name.
const systemFontCache = new Map<string, Promise<Uint8Array | null>>()

function fetchSystemFont(family: string, style = ""): Promise<Uint8Array | null> {
  const key = `${family.toLowerCase()}:${style}`
  let pending = systemFontCache.get(key)
  if (!pending) {
    pending = fetch(`/api/subtitle-font?family=${encodeURIComponent(family)}${style && `&style=${style}`}`)
      .then(async (res) => (res.ok ? new Uint8Array(await res.arrayBuffer()) : null))
      .catch(() => null)
    systemFontCache.set(key, pending)
  }
  return pending
}

function withWindow(url: string, start: number, end: number): string {
  const separator = url.includes("?") ? "&" : "?"
  return `${url}${separator}parts=1&start=${start.toFixed(2)}&end=${end.toFixed(2)}`
}

// The file's embedded fonts by family name (lowercase) → their URLs, from the server
// (it reads each font's name table). null = unknown: then every embedded font is
// handed over at once, as before.
const embeddedFontIndexCache = new Map<string, Promise<Map<string, string[]> | null>>()

function embeddedFontIndex(fontUrls: string[]): Promise<Map<string, string[]> | null> {
  if (fontUrls.length === 0) return Promise.resolve(new Map())
  const key = fontUrls.join(",")
  let pending = embeddedFontIndexCache.get(key)
  if (!pending) {
    const byIndex = new Map<number, string>()
    for (const url of fontUrls) {
      const attachment = new URL(url, location.href).searchParams.get("attachment")
      if (attachment !== null) byIndex.set(Number(attachment), url)
    }
    const indexUrl = new URL(fontUrls[0], location.href)
    indexUrl.search = "?families=1"
    pending = fetch(indexUrl.pathname + indexUrl.search)
      .then(async (res) => {
        if (!res.ok) return null
        const list = (await res.json()) as Array<{ index: number; families: string[] }>
        const index = new Map<string, string[]>()
        for (const font of list) {
          const url = byIndex.get(font.index)
          if (!url) continue
          for (const family of font.families) {
            const urls = index.get(family) ?? []
            urls.push(url)
            index.set(family, urls)
          }
        }
        return index
      })
      .catch(() => null)
    embeddedFontIndexCache.set(key, pending)
  }
  return pending
}

// Families already handed to a given instance's libass.
const instanceFonts = new WeakMap<JASSUB, Set<string>>()
function loadedFontsFor(instance: JASSUB): Set<string> {
  let set = instanceFonts.get(instance)
  if (!set) {
    set = new Set()
    instanceFonts.set(instance, set)
  }
  return set
}

function repaintNow(instance: JASSUB, video: HTMLVideoElement | null) {
  if (!video || video.readyState < 2 || !video.videoWidth) return
  instance
    .manualRender({ mediaTime: video.currentTime, width: video.videoWidth, height: video.videoHeight, expectedDisplayTime: performance.now() }, true)
    .catch(() => {})
}

/**
 * Moves the spoken lines (never the signs) without loading the track again. A line
 * already on screen stays where libass first put it until the size it draws at changes:
 * so it does, by a hair, and back.
 */
async function moveSpeech(instance: JASSUB, canvas: HTMLElement | null, lift: number, look: Look) {
  const styles = await instance.renderer.getStyles()
  const at = styles.findIndex((style) => style.Name === STYLE_BOTTOM)
  if (at < 0) return
  const playResY = styles[at].FontSize / dialogueSize(look)
  const MarginV = Math.round((dialogueBottom(look) + lift) * playResY)
  if (styles[at].MarginV === MarginV) return
  await instance.renderer.setStyle({ ...styles[at], MarginV }, at)
  const { clientWidth = 0, clientHeight = 0 } = canvas ?? {}
  if (!clientWidth || !clientHeight) return
  await instance.resize(false, Math.round(clientWidth * devicePixelRatio), Math.round(clientHeight * devicePixelRatio) - 2)
  await instance.resize(true)
}

/** Hands over what has arrived so far, in whole lines, once the script's header is in. */
async function readLines(res: Response, take: (text: string) => void): Promise<void> {
  const reader = res.body?.getReader()
  if (!reader) return take(await res.text())
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    text += done ? decoder.decode() : decoder.decode(value, { stream: true })
    if (done) return take(text)
    const whole = text.slice(0, text.lastIndexOf("\n") + 1)
    if (/\[Events\]\s*\nFormat:.*\n/.test(whole)) take(whole)
  }
}

/** Letters grow a little where the picture is small: the phone upright, a corner of the window. */
function useSmallScreenBoost(containerRef: React.RefObject<HTMLElement | null>, width: number, height: number): number {
  const [boost, setBoost] = useState(1)
  useEffect(() => {
    const container = containerRef.current
    if (!container || !width || !height) return
    const observer = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = container
      setBoost(smallScreenBoost({ width, height }, Math.min(clientHeight, (clientWidth * height) / width)))
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [containerRef, width, height])
  return boost
}

export function useAssSubtitle(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  containerRef: React.RefObject<HTMLElement | null>,
  subUrl: string | null,
  fontUrls: string[],
  look: SubtitleLook = { width: 16, height: 9 }
) {
  const { width, height } = look
  const size = (look.size ?? 1) * useSmallScreenBoost(containerRef, width, height)
  const instanceRef = useRef<JASSUB | null>(null)
  const tracksRef = useRef(new Map<string, TrackData>())
  const subUrlRef = useRef(subUrl)
  const fontsKey = fontUrls.join(",")
  // Bumped each time a (new) instance becomes ready, so the track effect re-applies
  // the selected track to it.
  const [readyGeneration, setReadyGeneration] = useState(0)
  // The instance is only created once subtitles are first wanted — and then kept,
  // so switching them off and on again doesn't pay the WASM start-up a second time.
  const delayRef = useRef(look.delay ?? 0)
  const liftRef = useRef(look.lift ?? 0)
  // What is done to the renderer, one thing after another: a slower font fetch for an
  // earlier track can't land its setTrack after a later one, nor a style be moved in the
  // middle of a track's change.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  const enqueue = useCallback((step: () => Promise<unknown>) => {
    queueRef.current = queueRef.current.then(step).catch(() => {})
  }, [])
  const [wanted, setWanted] = useState(Boolean(subUrl))
  if (subUrl && !wanted) setWanted(true)

  useEffect(() => {
    subUrlRef.current = subUrl
  }, [subUrl])

  // ---- Instance lifecycle ----
  useEffect(() => {
    const video = videoRef.current
    const container = containerRef.current
    if (!video || !container || !wanted) return

    let cancelled = false
    let current: { instance: JASSUB; canvas: HTMLCanvasElement } | null = null
    let initTimer: ReturnType<typeof setTimeout> | undefined

    const teardown = () => {
      // What was being asked of this one may never be answered now.
      queueRef.current = Promise.resolve()
      if (initTimer) clearTimeout(initTimer)
      initTimer = undefined
      if (current) {
        current.instance.destroy().catch(() => {})
        current.canvas.remove()
        if (instanceRef.current === current.instance) instanceRef.current = null
        current = null
      }
    }

    const start = (attempt: number) => {
      if (cancelled) return
      const canvas = document.createElement("canvas")
      canvas.style.position = "absolute"
      canvas.style.pointerEvents = "none"
      container.appendChild(canvas)

      const instance = new JASSUB({
        video,
        canvas,
        subContent: EMPTY_TRACK,
        timeOffset: -delayRef.current,
        workerUrl,
        wasmUrl,
        modernWasmUrl,
        // Fonts embedded in the MKV (signs, and often the dialogue font too) are
        // handed over per family as tracks ask for them (prepareFonts below): all
        // of them up front could be tens of MB inside the WASM heap, which a TV box
        // can't hold — the worker crashed and no subtitle ever showed.
        fonts: [],
        // JASSUB defaults `defaultFont` to "liberation sans" when it's omitted, so
        // providing the font data under that exact key gives libass a guaranteed
        // fallback for every glyph. (Do NOT pass `defaultFont` — that suppresses
        // JASSUB's own fallback wiring.)
        availableFonts: { "liberation sans": fallbackFontUrl },
      })
      // When the script asks for a font that isn't embedded (very common — e.g.
      // "Trebuchet MS" on a Crunchyroll rip, or the "Arial" of a converted SRT),
      // JASSUB calls `_getLocalFont` to look it up. Route it to the server, which
      // resolves it from the system fonts (fontconfig, or the Windows fonts folder).
      const withFontResolver = instance as unknown as {
        _getLocalFont: (family: string) => Promise<Uint8Array | undefined>
      }
      withFontResolver._getLocalFont = async (family: string) => {
        try {
          const res = await fetch(`/api/subtitle-font?family=${encodeURIComponent(family)}`)
          if (!res.ok) return undefined
          return new Uint8Array(await res.arrayBuffer())
        } catch {
          return undefined
        }
      }
      current = { instance, canvas }

      let ready = false
      instance.ready
        .then(() => {
          ready = true
          if (cancelled || current?.instance !== instance) return
          if (initTimer) clearTimeout(initTimer)
          instanceRef.current = instance
          setReadyGeneration((generation) => generation + 1)
        })
        .catch(() => {})
      initTimer = setTimeout(() => {
        if (cancelled || ready) return
        teardown()
        if (attempt + 1 < MAX_INIT_ATTEMPTS) start(attempt + 1)
      }, INIT_TIMEOUT_MS)
    }

    start(0)

    return () => {
      cancelled = true
      teardown()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef, containerRef, wanted, fontsKey])

  // ---- Track data: windows around the playhead + the full track ----
  useEffect(() => {
    const video = videoRef.current
    const instance = instanceRef.current
    if (!video || !instance) return

    let cancelled = false
    const timers = new Set<ReturnType<typeof setTimeout>>()

    // Draw right now at the current position instead of waiting for the next video
    // frame — which never comes while paused.
    const repaint = () => {
      if (!cancelled && instanceRef.current === instance) repaintNow(instance, video)
    }

    // Hand libass every font the text asks for BEFORE drawing it. Left to itself,
    // JASSUB fetches a missing font lazily during a render: that first render comes
    // out blank ("failed to find any fallback … for font: Arial") and only the NEXT
    // frame shows the line — and while paused there is no next frame, so a subtitle
    // picked on a paused video stayed invisible until playback resumed.
    const loadedFonts = loadedFontsFor(instance)
    const prepareFonts = async (families: string[]) => {
      const embedded = await embeddedFontIndex(fontUrls)
      if (cancelled) return
      const urls: string[] = []
      // Index unknown: every embedded font, once (the old behaviour).
      if (!embedded && !loadedFonts.has("\u0000embedded")) {
        loadedFonts.add("\u0000embedded")
        urls.push(...fontUrls)
      }
      const wanted = families.filter((family) => !loadedFonts.has(family.toLowerCase()))
      for (const family of wanted) loadedFonts.add(family.toLowerCase())
      // Embedded fonts first (every file of the family: regular, bold, italic…),
      // the system's only for families the file doesn't carry.
      const system: string[] = []
      for (const family of wanted) {
        const own = embedded?.get(family.toLowerCase())
        // What is said is drawn in this one, and a file may carry only its bold.
        if (!own || family === DIALOGUE.font) system.push(family)
        if (!own) continue
        for (const url of own) {
          if (loadedFonts.has(url)) continue
          loadedFonts.add(url)
          urls.push(url)
        }
      }
      const fonts = (await Promise.all(system.flatMap((family) => [
        fetchSystemFont(family),
        // The real bold and its italics, or libass would thicken and slant the plain one.
        ...(family === DIALOGUE.font ? [fetchSystemFont(family, "bold"), fetchSystemFont(family, "bold-italic")] : []),
      ]))).filter((font): font is Uint8Array => font !== null)
      if (cancelled) return
      if (urls.length > 0) await instance.renderer.addFonts(urls).catch(() => {})
      if (fonts.length > 0) await instance.renderer.addFonts(fonts).catch(() => {})
    }

    let header = ""
    let dress = (line: string) => line
    const show = (content: string) => {
      enqueue(async () => {
        if (cancelled || instanceRef.current !== instance) return
        const split = splitAss(content)
        header = dressHeader(split.header, { width, height, size, lift: liftRef.current })
        dress = lineDresser(readHeader(split.header), { width, height, size })
        const lines = split.lines.map(dress)
        await prepareFonts(fontsOf(header, lines))
        if (cancelled || instanceRef.current !== instance) return
        await instance.renderer.setTrack(`${header}\n${lines.join("\n")}\n`)
        repaint()
      })
    }
    const append = (fresh: string[]) => {
      enqueue(async () => {
        if (cancelled || instanceRef.current !== instance) return
        const lines = fresh.map(dress)
        await prepareFonts(fontsOf(header, lines))
        if (cancelled || instanceRef.current !== instance) return
        await instance.renderer.processData(lines.join("\n"))
        repaint()
      })
    }

    if (!subUrl) {
      show(EMPTY_TRACK)
      return () => {
        cancelled = true
      }
    }

    const url = subUrl
    let data = tracksRef.current.get(url)
    if (!data) {
      data = newTrackData()
      tracksRef.current.set(url, data)
    }
    const track = data
    const isCurrent = () => !cancelled && subUrlRef.current === url

    // Whatever is already known about this track goes up immediately.
    if (track.complete) show(track.full)
    else if (track.header) show(partialTrack(track))
    else show(EMPTY_TRACK)

    // TV app: the lines come from the native player as it reads the file (see
    // native-subtitles.ts) — nothing to fetch, and they arrive ahead of the playhead.
    if (url.startsWith(NATIVE_SUBTITLE_PREFIX)) {
      const trackId = url.slice(NATIVE_SUBTITLE_PREFIX.length)
      // Already up through the block above when the header was known.
      track.shown = Boolean(track.header)
      const unsubscribe = subscribeNativeSubtitles((event) => {
        if (event.track !== trackId || !isCurrent()) return
        const ass = event.mime === "text/x-ssa"
        if (!track.header) {
          if (ass && event.header) track.header = assTrackHeader(event.header)
          else if (!ass) track.header = TEXT_SUBTITLE_HEADER
        }
        const fresh: string[] = []
        for (const [time, sample] of event.samples) {
          const line = sampleToAss(event.mime, time, sample)
          if (line && !track.lines.has(line)) {
            track.lines.add(line)
            fresh.push(line)
          }
        }
        // An ASS track's lines wait for its header (styles) before going up.
        if (!track.header) return
        if (!track.shown) {
          track.shown = true
          show(partialTrack(track))
        } else if (fresh.length > 0) {
          append(fresh)
        }
      })
      return () => {
        cancelled = true
        unsubscribe()
      }
    }

    const acceptFull = (text: string) => {
      track.complete = true
      track.full = text
      track.lines.clear()
      track.ranges = []
      track.onFull?.()
    }

    track.onFull = () => {
      if (isCurrent()) show(track.full)
    }
    track.onLines = (fresh, first) => {
      if (track.complete || !isCurrent()) return
      if (first) show(partialTrack(track))
      else if (fresh.length > 0) append(fresh)
    }

    const requestFull = () => {
      if (track.complete || track.fullRequested) return
      // Not started, or with nothing stored yet: the film first.
      if (video.readyState < 4 || video.seeking) {
        later(requestFull, 1000)
        return
      }
      track.fullRequested = true
      // Not tied to this effect's lifetime: if the viewer switches away and back,
      // the result is still cached for them.
      fetch(`${url}&parts=1`)
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status))
          // 204: too big to take whole (a karaoke of 50 MB); it goes on in stretches.
          if (res.status !== 204) acceptFull(await res.text())
        })
        .catch(() => {
          track.fullRequested = false
        })
    }

    const later = (what: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (!cancelled) what()
      }, ms)
      timers.add(timer)
    }

    const covered = (time: number) =>
      track.ranges.some(([from, to]) => from <= time && time < to - WINDOW_PREFETCH_S)

    const ensureWindow = () => {
      if (!isCurrent() || track.complete) return
      const time = video.currentTime
      if (!Number.isFinite(time)) return
      if (track.coming) {
        // Jumped out of it: the PC stops reading that part and goes on to this one.
        if (time < track.coming.from || time > track.coming.to) track.coming.stop.abort()
        return
      }
      if (covered(time)) return
      const start = Math.max(0, time - WINDOW_BEFORE_S)
      const end = time + WINDOW_AFTER_S
      const stop = new AbortController()
      track.coming = { from: start, to: end, stop }
      fetch(withWindow(url, start, end), { signal: stop.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status))
          if (res.headers.get("X-Subtitle-Complete") === "1") {
            acceptFull(await res.text())
            return true
          }
          // Shown as they arrive: the server is still reading the rest of the stretch.
          await readLines(res, (text) => {
            const { header, lines } = splitAss(text)
            const fresh = lines.filter((line) => !track.lines.has(line))
            const first = !track.header
            if (first) track.header = header
            for (const line of fresh) track.lines.add(line)
            if (first || fresh.length > 0) track.onLines?.(fresh, first)
          })
          track.ranges.push([start, end])
          return true
        })
        .catch(() => stop.signal.aborted)
        .then((goOn) => {
          track.coming = null
          // The playhead may have moved on (or jumped) while this one was loading.
          if (goOn) track.kick?.()
          // Transient (server busy, network hiccup): try again shortly.
          else later(() => track.kick?.(), WINDOW_RETRY_MS)
        })
    }
    track.kick = ensureWindow

    later(requestFull, FULL_TRACK_DELAY_MS)
    ensureWindow()
    video.addEventListener("timeupdate", ensureWindow)
    video.addEventListener("seeking", ensureWindow)
    return () => {
      cancelled = true
      if (track.kick === ensureWindow) {
        track.kick = undefined
        track.onFull = undefined
        track.onLines = undefined
      }
      video.removeEventListener("timeupdate", ensureWindow)
      video.removeEventListener("seeking", ensureWindow)
      for (const timer of timers) clearTimeout(timer)
    }
    // The rest of what it uses is refs, or changes together with these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef, subUrl, readyGeneration, width, height, size])

  // Out of the way of the control bar while it's up, and back; only what is said moves.
  const lift = look.lift ?? 0
  useEffect(() => {
    liftRef.current = lift
    const instance = instanceRef.current
    if (!instance?.renderer) return
    enqueue(async () => {
      if (instanceRef.current !== instance || liftRef.current !== lift) return
      await moveSpeech(instance, containerRef.current?.querySelector("canvas") ?? null, lift, { width, height, size })
    })
  }, [lift, width, height, size, containerRef, enqueue])

  const delay = look.delay ?? 0
  useEffect(() => {
    delayRef.current = delay
    const instance = instanceRef.current
    if (!instance) return
    instance.timeOffset = -delay
    repaintNow(instance, videoRef.current)
  }, [delay, videoRef])

  // Forget cached tracks when the player goes away.
  useEffect(() => {
    const tracks = tracksRef.current
    return () => tracks.clear()
  }, [])
}
