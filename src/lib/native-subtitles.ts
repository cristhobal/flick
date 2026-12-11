// Subtitles from the TV app's native player (RawSubtitleRenderer.kt).
//
// The player hands over the selected subtitle track's samples as it reads the file —
// with the picture, like VLC — instead of the server reading the file a second time to
// extract them (seconds for a window around the playhead, minutes for the whole track
// of a 12 GB movie). Here they become ASS lines for JASSUB (ass-renderer.ts): the
// file's own script for ASS tracks, and for SRT/WebVTT the same ASS ffmpeg produced
// on the server, so subtitles look exactly as before.
import type { NativeSubtitles } from "@/lib/native-video"

const listeners = new Set<(event: NativeSubtitles) => void>()

// Everything the player has handed over for the file being played, per track. The
// player starts reading (and sends the track's header, once) as soon as the file
// opens, usually before the page's subtitle renderer has finished starting up: a
// listener that subscribes late gets all of it replayed, instead of an ASS track
// waiting forever for a header that was already sent — the saved subtitle looked
// selected but nothing showed until it was picked again.
interface StoredTrack {
  mime: string
  header?: string
  samples: Map<string, [number, string]>
}
const store = new Map<string, StoredTrack>()

/** A new file: forget the previous one's subtitles. */
export function resetNativeSubtitles() {
  store.clear()
}

/** Fed by native-video.ts with every "subs" event. */
export function dispatchNativeSubtitles(event: NativeSubtitles) {
  let stored = store.get(event.track)
  if (!stored || stored.mime !== event.mime) {
    stored = { mime: event.mime, samples: new Map() }
    store.set(event.track, stored)
  }
  if (event.header) stored.header = event.header
  for (const [time, text] of event.samples) stored.samples.set(`${time}\u0000${text}`, [time, text])
  for (const listener of listeners) listener(event)
}

export function subscribeNativeSubtitles(listener: (event: NativeSubtitles) => void): () => void {
  listeners.add(listener)
  for (const [track, stored] of store) {
    listener({
      type: "subs",
      track,
      mime: stored.mime,
      ...(stored.header ? { header: stored.header } : {}),
      samples: [...stored.samples.values()],
    })
  }
  return () => {
    listeners.delete(listener)
  }
}

/** The pseudo-URL ass-renderer keys a native track by: `native:<track id>`. */
export const NATIVE_SUBTITLE_PREFIX = "native:"

/** Codecs the native player hands over as text (Matroska/WebM files). */
export function nativeSubtitleCodec(codec: string): boolean {
  return codec === "subrip" || codec === "ass" || codec === "ssa" || codec === "webvtt"
}

const EVENTS_FORMAT = "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"

// ffmpeg's header for text subtitles converted to ASS (what the server sent for SRT).
export const TEXT_SUBTITLE_HEADER = [
  "[Script Info]",
  "ScriptType: v4.00+",
  "PlayResX: 384",
  "PlayResY: 288",
  "ScaledBorderAndShadow: yes",
  "YCbCr Matrix: None",
  "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Serif,18,&Hffffff,&Hffffff,&Hff000000,&Hff000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1",
  "",
  "[Events]",
  EVENTS_FORMAT,
].join("\n")

/** An ASS track's own header (its Matroska codec private), ready for event lines. */
export function assTrackHeader(codecPrivate: string): string {
  const header = codecPrivate.replace(/\r\n?/g, "\n").trimEnd()
  const events = header.indexOf("[Events]")
  if (events === -1) return `${header}\n\n[Events]\n${EVENTS_FORMAT}`
  return /^Format:/m.test(header.slice(events)) ? header : `${header}\n${EVENTS_FORMAT}`
}

function assTime(ms: number): string {
  const centis = Math.max(0, Math.round(ms / 10))
  const h = Math.floor(centis / 360000)
  const m = Math.floor((centis % 360000) / 6000)
  const s = Math.floor((centis % 6000) / 100)
  const cs = centis % 100
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`
}

// A line with no duration in the file (rare): shown for this long.
const FALLBACK_DURATION_MS = 4000

const BACKSLASH = "\\"

/** SRT/WebVTT markup → ASS override tags, as ffmpeg's converter does. */
function textToAss(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .trim()
    .replace(/<\s*(i|b|u|s)\s*>/gi, (_, tag: string) => `{${BACKSLASH}${tag.toLowerCase()}1}`)
    .replace(/<\s*\/\s*(i|b|u|s)\s*>/gi, (_, tag: string) => `{${BACKSLASH}${tag.toLowerCase()}0}`)
    .replace(/<font[^>]*color\s*=\s*["']?#?([0-9a-f]{6})["']?[^>]*>/gi, (_, hex: string) =>
      `{${BACKSLASH}c&H${hex.slice(4, 6)}${hex.slice(2, 4)}${hex.slice(0, 2)}&}`)
    .replace(/<\s*\/\s*font\s*>/gi, `{${BACKSLASH}c}`)
    .replace(/<[^>]+>/g, "")
    .replace(/\n/g, `${BACKSLASH}N`)
}

/**
 * One raw sample → one ASS Dialogue line in absolute time, or null. The samples
 * carry their timing as a prefix relative to the sample's own start:
 * - SRT:    "1⏎00:00:00,000 --> 00:00:02,500⏎<text>"
 * - WebVTT: "WEBVTT⏎⏎00:00:00.000 --> 00:00:02.500⏎<text>"
 * - ASS:    "Dialogue: 0:00:00:00,0:00:02:50,ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text"
 */
export function sampleToAss(mime: string, startMs: number, sample: string): string | null {
  if (mime === "text/x-ssa") {
    const match = /^Dialogue:\s*[^,]*,(\d+):(\d\d):(\d\d):(\d\d),([\s\S]*)$/.exec(sample.trim())
    if (!match) return null
    const duration =
      ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4]) * 10
    const fields = match[5].split(",")
    if (fields.length < 9) return null
    const [, layer, style, name, marginL, marginR, marginV, effect] = fields
    const text = fields.slice(8).join(",").replace(/\r?\n/g, `${BACKSLASH}N`)
    const end = startMs + (duration || FALLBACK_DURATION_MS)
    return `Dialogue: ${layer || 0},${assTime(startMs)},${assTime(end)},${style},${name},${marginL},${marginR},${marginV},${effect},${text}`
  }
  if (mime === "application/x-subrip" || mime === "text/vtt") {
    const lines = sample.replace(/\r\n?/g, "\n").split("\n")
    const timing = lines.findIndex((line) => line.includes("-->"))
    if (timing === -1) return null
    const end = /-->\s*(\d+):(\d\d):(\d\d)[,.](\d{3})/.exec(lines[timing])
    const duration = end
      ? ((Number(end[1]) * 60 + Number(end[2])) * 60 + Number(end[3])) * 1000 + Number(end[4])
      : 0
    const text = textToAss(lines.slice(timing + 1).join("\n"))
    if (!text) return null
    return `Dialogue: 0,${assTime(startMs)},${assTime(startMs + (duration || FALLBACK_DURATION_MS))},Default,,0,0,0,,${text}`
  }
  return null
}
