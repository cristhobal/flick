// The qualities a film of the library is sent in, and when to go from one to another.
// Shared by the player (adaptive-stream decisions, the "Quality" menu) and by the PC
// that converts them (scripts/quality-stream.mjs): no DOM and no Node in here.

/** @typedef {{ codec: string, profile?: string, level?: number, pixFmt?: string, fieldOrder?: string, colorTransfer?: string, width: number, height: number, fps?: number }} VideoFacts */
/** @typedef {{ id: string, width: number, kbps: number }} Rung  kbps: picture and sound together */

/** The file as it is: nothing converted. */
export const SOURCE = "source"

// Widths, not heights: a 2.40:1 film at "1080p" is 1920×800.
const LADDER = [
  { id: "480", width: 854, video: 1000, audio: 96 },
  { id: "720", width: 1280, video: 2500, audio: 128 },
  { id: "1080", width: 1920, video: 5000, audio: 192 },
]
/** What AV1 needs for the picture H.264 gives, on the PC's graphics card. */
const AV1_SHARE = 0.62

const COPYABLE_H264_PROFILES = new Set(["Baseline", "Constrained Baseline", "Main", "Extended", "High"])

/** Whether every browser plays the file's picture as it is (8-bit H.264): it can then be sent untouched. */
export function isCopyable(/** @type {VideoFacts | null | undefined} */ video) {
  if (!video) return false
  const progressive = !video.fieldOrder || video.fieldOrder === "progressive" || video.fieldOrder === "unknown"
  return video.codec === "h264" && video.pixFmt === "yuv420p" && COPYABLE_H264_PROFILES.has(video.profile ?? "") &&
    (video.level || 0) <= 52 && progressive
}

/** The bitrates `id` is converted at, or null for one that isn't a conversion. */
export function encodingOf(/** @type {string} */ id, av1 = false) {
  const step = LADDER.find((entry) => entry.id === id)
  return step ? { width: step.width, video: Math.round(step.video * (av1 ? AV1_SHARE : 1)), audio: step.audio } : null
}

/**
 * The qualities worth offering for a file, the lightest first. A conversion that would
 * weigh about as much as the file is left out: Dune at 2.3 Mbps has no "1080p".
 * @param {VideoFacts | null | undefined} video
 * @param {number} bitRate the file's, in bits per second
 * @returns {Rung[]}
 */
export function rungsFor(video, bitRate, av1 = false) {
  const file = bitRate > 0 ? bitRate / 1000 : Infinity
  const rungs = LADDER.map((step) => ({ id: step.id, width: step.width, kbps: (encodingOf(step.id, av1)?.video ?? 0) + step.audio }))
    .filter((step, i) => i === 0 || (step.width <= (video?.width || Infinity) * 1.05))
    .filter((step, i) => i === 0 || step.kbps < file * 0.8)
  return [...rungs, { id: SOURCE, width: video?.width ?? 0, kbps: file === Infinity ? 20000 : file }]
}

/**
 * Whether the player has to be sent a stream, instead of opening the file as it is: the
 * browser can't, it was asked for another quality, or the connection wouldn't keep up.
 * @param {{ video: VideoFacts | null | undefined, bitRate: number, heavyIndex?: boolean, plays: boolean }} file `plays`: this browser decodes its picture
 * @param {{ kbps: number | null, choice: string, cap: string | null }} viewer `choice`: "" = by itself; `cap`: the most to go up to by itself
 */
export function wantsStream({ video, bitRate, heavyIndex, plays }, { kbps, choice, cap }) {
  if (!plays) return true
  if (choice && choice !== SOURCE) return true
  const away = kbps !== null && kbps < HOME_KBPS
  // Its table is minutes of a slow connection; only a copy avoids it without converting.
  if (heavyIndex && (isCopyable(video) || kbps === null || away)) return true
  if (choice === SOURCE) return false
  // The same picture, copied: it starts and jumps without the browser looking through the
  // file from far away, keeps more stored, and can go down if the connection does.
  if (away && isCopyable(video)) return true
  const file = bitRate / 1000
  const most = cap ? encodingOf(cap) : null
  if (most && file > (most.video + most.audio) * 1.2) return true
  return kbps !== null && kbps < file * ORIGINAL_HEADROOM
}
const HOME_KBPS = 50_000

/** Spare capacity a quality needs over its own bitrate to be started, or gone up to. */
const HEADROOM = 1.35
/** What the connection must have to spare to open the file as it is. */
const ORIGINAL_HEADROOM = 1.6

/** The best of `rungs` that `kbps` can carry; the lightest if none. */
export function rungFor(/** @type {Rung[]} */ rungs, /** @type {number} */ kbps, headroom = HEADROOM) {
  let best = rungs[0]
  for (const rung of rungs) if (rung.kbps * headroom <= kbps) best = rung
  return best
}

const LOW_BUFFER_S = 8
const COMFORTABLE_BUFFER_S = 10
const SETTLE_MS = 6000

/**
 * Where to go from `current`, or null to stay. Down as soon as what is stored is running
 * out and the connection can't keep up; up only with plenty stored, a connection that
 * clearly can, and some time after the last change.
 * @param {{ rungs: Rung[], current: string, kbps: number, ahead: number, sinceChangeMs: number }} state
 * @returns {Rung | null}
 */
export function nextRung({ rungs, current, kbps, ahead, sinceChangeMs }) {
  const at = rungs.findIndex((rung) => rung.id === current)
  if (at < 0 || !(kbps > 0)) return null
  if (at > 0 && ahead < LOW_BUFFER_S && kbps < rungs[at].kbps * 1.1) {
    const lower = rungFor(rungs.slice(0, at), kbps, 1.2)
    return lower
  }
  if (at < rungs.length - 1 && ahead >= COMFORTABLE_BUFFER_S && sinceChangeMs >= SETTLE_MS) {
    const higher = rungFor(rungs, kbps)
    if (rungs.indexOf(higher) > at) return higher
  }
  return null
}
