// What a local video needs before its first picture, asked for while its page is still on
// screen (TvDetail): the tracks it has, the player's shortcut into the file and, with
// that, the library's disk awake — an external one that has gone to sleep takes seconds.

const VIDEO_API_PREFIX = "/api/local-video/"
/** Long enough to read a synopsis; a file replaced meanwhile is looked at again after it. */
const FRESH_MS = 10 * 60 * 1000

const asked = new Map<string, { at: number; answer: Promise<unknown> }>()

/** The file's tracks, duration… (/api/local-video-info), or what was asked ahead of it. */
export function localVideoInfo<T>(relPath: string): Promise<T> {
  const url = `/api/local-video-info?path=${encodeURIComponent(relPath)}&prewarm=0`
  const known = asked.get(url)
  if (known && Date.now() - known.at < FRESH_MS) return known.answer as Promise<T>
  const answer = fetch(url).then((response) => response.json())
  asked.set(url, { at: Date.now(), answer })
  answer.then(
    (info) => info?.error && asked.delete(url),
    () => asked.delete(url)
  )
  return answer as Promise<T>
}

const MP4 = /\.(mp4|m4v|mov)$/i

/** For the app's own player: an MP4 comes with its table in pieces (scripts/fast-mp4.mjs). */
export function nativePlayerUrl(src: string): string {
  return src.startsWith(VIDEO_API_PREFIX) && MP4.test(src) ? `${src}?fast=1` : src
}

/** Gets all that ready for `src`, if it's a video of the library. */
export function readVideoAhead(src: string) {
  if (!src.startsWith(VIDEO_API_PREFIX) || src.includes("?")) return
  localVideoInfo(decodeURIComponent(src.slice(VIDEO_API_PREFIX.length))).catch(() => {})
  const url = nativePlayerUrl(src)
  if (url === src) window.VicioTV?.nativePrewarm?.(new URL(src, location.href).href)
  // One byte is enough for the PC to work the table out.
  else fetch(url, { headers: { Range: "bytes=0-0" } }).then((response) => response.arrayBuffer()).catch(() => {})
}
