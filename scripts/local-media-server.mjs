// Dev-only Vite middleware that exposes the local movie library on disk so `npm run dev`
// can browse and stream real files instead of TMDB trailers. Registered with `apply: "serve"`
// so it never runs (and never ships) during `astro build` / production.
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { Readable } from "node:stream"
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash, randomBytes } from "node:crypto"
import { promisify } from "node:util"
import { constants as zlibConstants, createGzip, gzip } from "node:zlib"
import { spawn } from "node:child_process"
import { constants as osConstants, homedir, setPriority } from "node:os"
import { titleFromName } from "./title-from-name.mjs"
import { attachCastHub, remoteStatus } from "./cast-hub.mjs"
import { remoteApiMiddleware } from "./remote-api.mjs"
import { detectLanguage, spanishVariant } from "./subtitle-language.mjs"
import { sampleMatroskaSubtitles } from "./matroska-subtitle-sample.mjs"
import { cachedFastMp4, readFastMp4 } from "./fast-mp4.mjs"
import { factsStore } from "./file-facts.mjs"
import { leanMatroska, readLean } from "./lean-matroska.mjs"
import { asUtf8, linesBetween, RAW_TEXT, utf8Lines } from "./subtitle-text.mjs"
import { convertArgs, hardware } from "./quality-stream.mjs"
import { isCopyable, SOURCE } from "../src/lib/stream-quality.mjs"
import { feed, readsStraight } from "./paced-read.mjs"
import { anyWatched, backgroundJob, isWatched, takeTurn, watch } from "./watched-files.mjs"
import { cachedMatroskaAttachments, cachedMatroskaLayout, fontNameTableBytes, readFileRange } from "./matroska-layout.mjs"

// Includes the MPEG-TS family (.m2ts/.mts/.ts — Blu-ray remuxes and camcorder
// rips) and MPEG program streams. Browsers can't demux those natively, so they
// are played through the on-the-fly remux pipeline (see streamRemux below).
const VIDEO_EXTENSIONS = new Set([
  ".mp4", ".mkv", ".avi", ".mov", ".wmv", ".flv", ".webm", ".m4v",
  ".m2ts", ".mts", ".ts", ".mpg", ".mpeg", ".ogv", ".3gp",
])
// Containers Chrome/Firefox can't open in a <video> element at all. Everything
// else is tried natively first (see needsRemux for the codec-level fallback).
const NON_NATIVE_CONTAINERS = new Set([".m2ts", ".mts", ".ts", ".mpg", ".mpeg", ".avi", ".wmv", ".flv"])
const MIME_TYPES = {
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".m2ts": "video/mp2t",
  ".mts": "video/mp2t",
  ".ts": "video/mp2t",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".ogv": "video/ogg",
  ".3gp": "video/3gpp",
}

const LIBRARY_FOLDER_NAME = "Peliculas"
const LIBRARY_API_PATH = "/api/local-library"
const VIDEO_API_PREFIX = "/api/local-video/"
// What the TV app's player can skip in a Matroska file (scripts/matroska-layout.mjs).
const MKV_LAYOUT_API_PREFIX = "/api/local-mkv-layout/"
const AUDIO_API_PREFIX = "/api/local-audio/"
const REMUX_API_PREFIX = "/api/local-remux/"
const PREFS_API_PATH = "/api/local-prefs"
const PROGRESS_API_PATH = "/api/local-progress"
const FEATURED_API_PATH = "/api/local-featured"
const METRICS_API_PATH = "/api/local-playback-metrics"
const VIDEO_INFO_API_PATH = "/api/local-video-info"
const NETWORK_API_PATH = "/api/local-network"
const NETWORK_BYTES = 768 * 1024
let networkBytes = null
const SUBTITLE_API_PREFIX = "/api/local-subtitle/"
const SUBTITLE_RAW_API_PREFIX = "/api/local-subtitle-raw/"
const SUBTITLE_PGS_API_PREFIX = "/api/local-subtitle-pgs/"
const FONT_API_PREFIX = "/api/local-font/"
const SUBTITLE_FONT_API_PATH = "/api/subtitle-font"
const THUMBNAIL_API_PREFIX = "/api/local-thumbnail/"
const THUMBNAIL_PREGEN_API_PREFIX = "/api/local-thumbnail-pregenerate/"
const THUMBNAIL_WIDTH = 320
// Caps how many thumbnails a pregeneration pass produces for one file: the
// interval between frames grows with duration so a 20-minute episode and a
// 3-hour movie both end up with a reasonable, scrub-friendly frame count
// instead of one every 2s regardless of length.
const THUMBNAIL_MIN_INTERVAL_S = 5
const THUMBNAIL_TARGET_COUNT = 300
const CACHE_DIR = resolve(process.cwd(), ".media-cache", "subs")
const FONT_CACHE_DIR = resolve(process.cwd(), ".media-cache", "fonts")
const THUMB_CACHE_DIR = resolve(process.cwd(), ".media-cache", "thumbs")
// Viewer choices (audio/subtitle per title) live outside .media-cache on purpose:
// that folder is disposable cache, this is user data that must survive clearing it.
const PREFS_FILE = resolve(process.cwd(), ".vicio-data", "media-prefs.json")
// One JSON line per playback session (start time, stalls, dropped frames, seeks…),
// sent by the player when a session ends — the numbers behind any tuning.
const METRICS_FILE = resolve(process.cwd(), ".vicio-data", "playback-metrics.jsonl")
// The titles the VICIO UI features, already matched to TMDB (ids, artwork, synopsis):
// the TV launcher (MyOS) shows them in its hero and opens them in VICIO.
const PROGRESS_FILE = resolve(process.cwd(), ".vicio-data", "watch-history.json")
const FEATURED_FILE = resolve(process.cwd(), ".vicio-data", "featured.json")

function thumbnailInterval(duration) {
  if (!duration || duration <= 0) return THUMBNAIL_MIN_INTERVAL_S
  return Math.max(THUMBNAIL_MIN_INTERVAL_S, Math.ceil(duration / THUMBNAIL_TARGET_COUNT))
}
const FONT_MIME_TYPES = {
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
}
// ASS/SSA carry their own full style block and are stream-copied as-is. Every other
// text codec (SRT, mov_text, WebVTT) is converted to ASS by ffmpeg — the same
// conversion mpv/VLC/MPC go through — so its inline markup survives ({an8}
// top-of-frame lines, <i>/<b>, <font color/size/face>) and libass draws it with the
// standard player look (white Arial, black outline, scaled to the video's height)
// instead of our own restyled overlay.
const STYLED_SUBTITLE_CODECS = new Set(["ass", "ssa"])

function assCodecArgs(codec) {
  return ["-c:s", STYLED_SUBTITLE_CODECS.has(codec) ? "copy" : "ass"]
}

function isVideoFile(name) {
  return VIDEO_EXTENSIONS.has(extname(name).toLowerCase())
}

function stripExt(name) {
  return name.slice(0, name.length - extname(name).length)
}

// "E12 - Episode Title" -> { episode: 12, title: "Episode Title" }
// Also handles fractional "special" numbering ("E7.5 - ...") — common for
// recap/OVA episodes — so E7 and E7.5 stay distinct instead of both collapsing
// to episode 7 (which produced duplicate React keys downstream).
//
// Other common namings are recognised too, so the episode number can be matched
// against TMDB for its real title instead of showing the raw filename:
//   "Episodio 1 Líneas y muros", "Episode 01 - Title", "Ep. 3", "Capítulo 4"
//   "S01E05 - Title", "Show S01E05", "1x05 - Title", "05 - Title"
//   "[Group] Show - 05 [1080p]"
// `season` is only set when the filename itself carries one (SxxEyy / NxNN).
// The fractional part is a single digit ("7.5") so "S01E12.1080p" stays episode 12.
const EP_NUM = String.raw`(\d{1,4}(?:\.\d(?!\d))?)`
const EPISODE_PATTERNS = [
  { re: new RegExp(String.raw`\bS(\d{1,2})\s*E${EP_NUM}(.*)$`, "i"), season: 1, episode: 2, title: 3 },
  { re: new RegExp(String.raw`\b(\d{1,2})x(\d{1,3})\b(.*)$`, "i"), season: 1, episode: 2, title: 3 },
  {
    re: new RegExp(String.raw`^(?:Episodio|Episode|Cap[ií]tulo|Cap\.?|Ep\.?|E)\s*${EP_NUM}(?!\d)(.*)$`, "i"),
    episode: 1,
    title: 2,
  },
  { re: new RegExp(String.raw`^${EP_NUM}(?:\s*[-._]\s*|\s+)(.*)$`), episode: 1, title: 2 },
  { re: new RegExp(String.raw`\s-\s${EP_NUM}(?:v\d)?(?=\s|\[|\(|$)`), episode: 1 },
]

function cleanEpisodeTitle(raw) {
  return (raw || "")
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\b(?:\d{3,4}p|[xh]\.?26[45]|HEVC|WEB-?DL|BluRay)\b/gi, " ")
    .replace(/^[\s\-–—:._]+|[\s\-–—:._]+$/g, "")
    .replace(/\s{2,}/g, " ")
}

function parseEpisode(name) {
  const base = stripExt(name)
  for (const pattern of EPISODE_PATTERNS) {
    const match = base.match(pattern.re)
    if (!match) continue
    const title = pattern.title ? cleanEpisodeTitle(match[pattern.title]) : ""
    return {
      season: pattern.season ? Number(match[pattern.season]) : null,
      episode: Number(match[pattern.episode]),
      title: title || base,
    }
  }
  return { season: null, episode: 0, title: base }
}

function parseSeasonFolder(name) {
  const match = name.match(/temporada\s*(\d+)/i) || name.match(/season\s*(\d+)/i)
  return match ? Number(match[1]) : null
}

function slugId(relPath) {
  return relPath.replace(/[\\/]/g, "-").replace(/[^a-zA-Z0-9._-]/g, "_")
}

async function safeReaddir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

// A ripped Blu-ray keeps its film in `<Movie (2016)>/BDMV/STREAM/00000.m2ts`,
// next to menu clips and extras. Treat the whole disc folder as ONE movie —
// named after the folder that holds BDMV, playing its biggest stream (the
// feature) — instead of listing every numbered clip as a title of its own.
async function findBlurayFeature(bdmvDir) {
  const streams = await safeReaddir(join(bdmvDir, "STREAM"))
  let best = null
  for (const stream of streams) {
    if (!stream.isFile() || !isVideoFile(stream.name)) continue
    const full = join(bdmvDir, "STREAM", stream.name)
    let size = 0
    try {
      size = statSync(full).size
    } catch {
      continue
    }
    if (!best || size > best.size) best = { full, size }
  }
  return best ? best.full : null
}

// Recursively collect every video file under `dir` as an individual movie entry.
async function collectMoviesRecursive(baseDir, dir) {
  const movies = []
  const entries = await safeReaddir(dir)
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory() && entry.name.toUpperCase() === "BDMV") {
      const feature = await findBlurayFeature(full)
      if (feature) {
        const relPath = relative(baseDir, feature)
        const { title, year } = titleFromName(basename(dir))
        movies.push({ id: slugId(relPath), relPath, title: title || basename(dir), year })
      }
    } else if (entry.isDirectory()) {
      movies.push(...(await collectMoviesRecursive(baseDir, full)))
    } else if (entry.isFile() && isVideoFile(entry.name)) {
      const relPath = relative(baseDir, full)
      const { title, year } = titleFromName(stripExt(entry.name))
      movies.push({ id: slugId(relPath), relPath, title: title || stripExt(entry.name), year })
    }
  }
  return movies
}

// A "show" folder contains either episode files directly, or "Temporada N" subfolders.
async function collectShow(baseDir, showDir, showName) {
  const { title, year } = titleFromName(showName)
  const episodes = []
  const entries = await safeReaddir(showDir)
  for (const entry of entries) {
    const full = join(showDir, entry.name)
    if (entry.isFile() && isVideoFile(entry.name)) {
      const relPath = relative(baseDir, full)
      const { season, episode, title: episodeTitle } = parseEpisode(entry.name)
      episodes.push({ id: slugId(relPath), relPath, season: season || 1, episode, title: episodeTitle })
    } else if (entry.isDirectory()) {
      const season = parseSeasonFolder(entry.name) || 1
      const seasonEntries = await safeReaddir(full)
      for (const seasonEntry of seasonEntries) {
        if (seasonEntry.isFile() && isVideoFile(seasonEntry.name)) {
          const seasonFull = join(full, seasonEntry.name)
          const relPath = relative(baseDir, seasonFull)
          const { episode, title: episodeTitle } = parseEpisode(seasonEntry.name)
          episodes.push({ id: slugId(relPath), relPath, season, episode, title: episodeTitle })
        }
      }
    }
  }
  episodes.sort((a, b) => a.season - b.season || a.episode - b.episode)
  return { id: slugId(relative(baseDir, showDir)), title: title || showName, year, episodes }
}

async function collectShowsUnder(baseDir, dir) {
  const shows = []
  const entries = await safeReaddir(dir)
  for (const entry of entries) {
    if (entry.isDirectory()) {
      shows.push(await collectShow(baseDir, join(dir, entry.name), entry.name))
    }
  }
  return shows.filter((show) => show.episodes.length > 0)
}

async function isShowDirectory(dir) {
  const entries = await safeReaddir(dir)
  return entries.some(
    (entry) =>
      (entry.isFile() && isVideoFile(entry.name)) ||
      (entry.isDirectory() && parseSeasonFolder(entry.name) !== null)
  )
}

async function buildLibrary(baseDir) {
  const movies = []
  const series = []
  const animeMovies = []
  const animeSeries = []

  // Throws if it can't be read: a disk being unplugged isn't an empty library.
  const rootEntries = await readdir(baseDir, { withFileTypes: true })
  for (const entry of rootEntries) {
    const full = join(baseDir, entry.name)
    if (entry.isFile() && isVideoFile(entry.name)) {
      const relPath = relative(baseDir, full)
      const { title, year } = titleFromName(stripExt(entry.name))
      movies.push({ id: slugId(relPath), relPath, title: title || stripExt(entry.name), year })
      continue
    }
    if (!entry.isDirectory()) continue

    const lowerName = entry.name.toLowerCase()
    if (lowerName === "series") {
      series.push(...(await collectShowsUnder(baseDir, full)))
    } else if (lowerName === "animes" || lowerName === "anime") {
      const animeEntries = await safeReaddir(full)
      for (const animeEntry of animeEntries) {
        const animeFull = join(full, animeEntry.name)
        const animeLower = animeEntry.name.toLowerCase()
        if (animeEntry.isFile() && isVideoFile(animeEntry.name)) {
          const relPath = relative(baseDir, animeFull)
          const { title, year } = titleFromName(stripExt(animeEntry.name))
          animeMovies.push({ id: slugId(relPath), relPath, title: title || stripExt(animeEntry.name), year })
        } else if (animeEntry.isDirectory() && /pel[ií]cula/i.test(animeLower)) {
          animeMovies.push(...(await collectMoviesRecursive(baseDir, animeFull)))
        } else if (animeEntry.isDirectory()) {
          if (await isShowDirectory(animeFull)) {
            animeSeries.push(await collectShow(baseDir, animeFull, animeEntry.name))
          } else {
            animeSeries.push(...(await collectShowsUnder(baseDir, animeFull)))
          }
        }
      }
    } else {
      // Genre folder (or franchise subfolder tree) — every video file inside is a movie.
      movies.push(...(await collectMoviesRecursive(baseDir, full)))
    }
  }

  return { movies, series, animeMovies, animeSeries }
}

// The open pages ask every few seconds whether the library changed (use-local-catalog.ts):
// one look at the disk (some 5 ms) serves all who ask at about the same time.
const LIBRARY_FRESH_MS = 1000
let lastLook = null

function currentLibrary(baseDir) {
  if (lastLook?.baseDir === baseDir && Date.now() - lastLook.at < LIBRARY_FRESH_MS) return lastLook.answer
  const look = {
    baseDir,
    at: Date.now(),
    answer: buildLibrary(baseDir).then((library) => {
      const text = JSON.stringify(library)
      return { text, version: createHash("sha1").update(text).digest("hex").slice(0, 16) }
    }),
  }
  lastLook = look
  look.answer.catch(() => {
    if (lastLook === look) lastLook = null
  })
  return look.answer
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.statusCode = status
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  res.end(payload)
}

// Resolve an encoded relative path from a request URL and guard against path traversal.
function resolveLibraryPath(baseDir, encodedRelPath) {
  if (!baseDir) return null
  const relPath = decodeURIComponent(encodedRelPath)
  const absolute = normalize(resolve(baseDir, relPath))
  const baseWithSep = baseDir.endsWith(sep) ? baseDir : baseDir + sep
  if (absolute !== baseDir && !absolute.startsWith(baseWithSep)) return null
  return absolute
}

// Read size for the raw video file. Node's default (64 KB) means one disk request
// per 64 KB; on a USB hard drive each costs a round trip. Measured on the library
// drive: 15-16 MB/s sequential against 33-35 MB/s with 1 MB reads, and a random
// 4 MB range in 388 ms against 148 ms.
const VIDEO_READ_CHUNK = 1024 * 1024

/** The TV app's player asks for an MP4 with its table in pieces (scripts/fast-mp4.mjs). */
async function streamFastMp4(req, res, filePath) {
  const film = await cachedFastMp4(filePath, statSync(filePath))
  if (film) streamMade(req, res, film, readFastMp4, "video/mp4")
  return Boolean(film)
}

/** Browsers and ffmpeg ask for a Matroska file without its fonts (scripts/lean-matroska.mjs). */
async function streamLean(req, res, filePath) {
  const film = await leanFilm(filePath)
  if (film) streamMade(req, res, film, readLean, MIME_TYPES[extname(filePath).toLowerCase()])
  return Boolean(film)
}

// Whether there is anything to leave out is kept (file-facts.mjs): looking costs a few
// jumps of the drive, for the many films that have nothing.
async function leanFilm(filePath) {
  const lean = await fact(filePath, "lean", async () => Boolean(await leanMatroska(filePath))).catch(() => false)
  return lean ? leanMatroska(filePath).catch(() => null) : null
}

/** A film put together here (`film.size` bytes, read with `read`), or the range asked for. */
function streamMade(req, res, film, read, contentType) {
  const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "")
  const start = match ? Number(match[1]) : 0
  const end = match?.[2] ? Math.min(Number(match[2]), film.size - 1) : film.size - 1
  res.setHeader("Accept-Ranges", "bytes")
  if (start > end) {
    res.statusCode = 416
    res.setHeader("Content-Range", `bytes */${film.size}`)
    res.end()
    return
  }
  res.statusCode = match ? 206 : 200
  if (match) res.setHeader("Content-Range", `bytes ${start}-${end}/${film.size}`)
  res.setHeader("Content-Length", end - start + 1)
  res.setHeader("Content-Type", contentType)
  const bytes = Readable.from(read(film, start, end), { objectMode: false, highWaterMark: VIDEO_READ_CHUNK })
  sendFrom(bytes, res)
}

/** The player leaves a request halfway on every jump: the file is let go of then. */
function sendFrom(bytes, res) {
  // Gone already, while the film was being looked at: its "close" won't come again, and
  // a file left open ends the whole server when Node finds it.
  if (res.destroyed) {
    bytes.destroy()
    return
  }
  bytes.on("error", () => res.destroy())
  res.on("close", () => bytes.destroy())
  bytes.pipe(res)
}

/** Where this server is and which folder it serves, known from the first request. */
const own = { port: 0, folder: "" }

/**
 * ffmpeg's input for a film it only wants a part of: without its fonts when it has many
 * (it reads them all each time it opens the file). `ahead`: it will read a long stretch.
 */
async function partialInput(filePath, { ahead = false } = {}) {
  if (!own.port || !(await leanFilm(filePath))) return [...(ahead ? LONG_READS : []), "-i", filePath]
  return ["-i", `http://127.0.0.1:${own.port}${VIDEO_API_PREFIX}${encodeURIComponent(relative(own.folder, filePath))}?lean=1`]
}

function streamVideo(req, res, filePath) {
  let stats
  try {
    stats = statSync(filePath)
  } catch {
    res.statusCode = 404
    res.end("Not found")
    return
  }
  const contentType = MIME_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream"
  const range = req.headers.range

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    const start = match && match[1] ? Number(match[1]) : 0
    const end = match && match[2] ? Number(match[2]) : stats.size - 1
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= stats.size) {
      res.statusCode = 416
      res.setHeader("Content-Range", `bytes */${stats.size}`)
      res.end()
      return
    }
    res.statusCode = 206
    res.setHeader("Content-Range", `bytes ${start}-${end}/${stats.size}`)
    res.setHeader("Accept-Ranges", "bytes")
    res.setHeader("Content-Length", end - start + 1)
    res.setHeader("Content-Type", contentType)
    sendFrom(createReadStream(filePath, { start, end, highWaterMark: VIDEO_READ_CHUNK }), res)
    return
  }

  res.statusCode = 200
  res.setHeader("Accept-Ranges", "bytes")
  res.setHeader("Content-Length", stats.size)
  res.setHeader("Content-Type", contentType)
  sendFrom(createReadStream(filePath, { highWaterMark: VIDEO_READ_CHUNK }), res)
}

const TEXT_SUBTITLE_CODECS = new Set(["subrip", "ass", "ssa", "mov_text", "webvtt", "text"])

// Every ffmpeg/ffprobe we start is tracked so none outlives the dev server — a
// remux of a 27 GB file left running after Ctrl+C would keep hammering the disk.
const liveChildren = new Set()
function trackChild(child) {
  liveChildren.add(child)
  child.on("close", () => liveChildren.delete(child))
  return child
}
function killLiveChildren() {
  for (const child of liveChildren) child.kill("SIGKILL")
}
process.on("exit", killLiveChildren)
// Ctrl+C / `kill` end the process without running "exit" handlers unless the signal
// is caught. Kill the children, then re-raise so the normal shutdown still happens.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, () => {
    killLiveChildren()
    process.kill(process.pid, signal)
  })
}

// Background work (subtitle extraction, thumbnail passes) must never starve the
// stream the viewer is actually watching, so it runs at reduced CPU priority.
// On Windows that is the idle priority class (CPU only: measured, it barely changes
// how much a thumbnail pass slows the video's own reads on the same drive).
function spawnLowPriority(command, args, options) {
  if (process.platform === "win32") {
    const child = trackChild(spawn(command, args, options))
    if (child.pid) {
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_LOW)
      } catch {
        // Already gone, or not allowed: it just runs at normal priority.
      }
    }
    return child
  }
  return trackChild(spawn("nice", ["-n", "12", command, ...args], options))
}

// For reading a long stretch of a film: 4 MB at a time instead of ffmpeg's few KB. A hard
// drive with more than one reader spends its time moving between them, and this way each
// move brings something back (measured with the drive busy: 20 s → 7 s).
const LONG_READS = ["-pkt_size", String(4 * 1024 * 1024)]

/**
 * The input of a whole pass over a film nobody is waiting for: at a pace the film being
 * watched doesn't notice (paced-read.mjs), fed by us when the format can be read straight
 * through. `fed` is what to start the feeding with once the process is up.
 */
function wholePassInput(filePath, options = []) {
  if (!readsStraight(filePath)) return { input: [...LONG_READS, ...options, "-i", filePath], fed: () => {} }
  return {
    input: [...options, "-i", "pipe:0"],
    fed: (child) => {
      if (child.stdin) feed(child.stdin, filePath).catch(() => child.kill("SIGKILL"))
    },
  }
}

// Run ffprobe/ffmpeg and collect stdout as a Buffer; rejects on non-zero exit.
// `aheadFor`: the film this is work done ahead for; it stops when nobody watches it any more.
// `askedBy`: the response waiting for this and nothing else; it stops if the client leaves.
// `fed`: from wholePassInput, what writes the film into it.
function runCapture(command, args, { lowPriority = false, aheadFor = null, askedBy = null, fed = null } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const spawnFn = lowPriority ? spawnLowPriority : (cmd, cmdArgs, opts) => trackChild(spawn(cmd, cmdArgs, opts))
    const child = spawnFn(command, args, { stdio: [fed ? "pipe" : "ignore", "pipe", "pipe"] })
    fed?.(child)
    if (aheadFor) backgroundJob(aheadFor, child)
    if (askedBy) {
      const stop = () => child.kill("SIGKILL")
      if (askedBy.destroyed) stop()
      askedBy.once("close", stop)
      child.on("close", () => askedBy.off("close", stop))
    }
    const chunks = []
    let stderr = ""
    child.stdout.on("data", (chunk) => chunks.push(chunk))
    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.on("error", rejectPromise)
    child.on("close", (code) => {
      if (code === 0) resolvePromise(Buffer.concat(chunks))
      else rejectPromise(new Error(`${command} exited with ${code}: ${stderr.slice(0, 500)}`))
    })
  })
}

// What each file holds, kept between runs (file-facts.mjs). Playback fires several
// requests (video-info, then a remux stream per seek) that all need the same.
const { fact } = factsStore()

function probeRaw(filePath) {
  return fact(filePath, "probe", async () => {
    const output = await runCapture("ffprobe", [
      "-v", "error",
      "-show_entries",
      "stream=index,codec_type,codec_name,profile,level,channels,pix_fmt,field_order,color_transfer,width,height,avg_frame_rate:stream_tags=language,title,filename,mimetype,NUMBER_OF_FRAMES,NUMBER_OF_FRAMES-eng:stream_disposition=default,forced,hearing_impaired,attached_pic",
      "-show_entries", "format=duration,start_time,bit_rate",
      "-show_chapters",
      "-of", "json",
      filePath,
    ])
    return JSON.parse(output.toString("utf8"))
  })
}

// H.264 8-bit 4:2:0 up to level 5.2 decodes in every browser's MSE pipeline, so it
// can be stream-copied (isCopyable). Anything else (MPEG-2/VC-1 from older Blu-rays,
// HEVC, 10-bit, 4:2:2, interlaced) is converted to a browser-safe one on the fly.
function pickVideoMode(video) {
  return !video || isCopyable(video) ? "copy" : "transcode"
}

function frameRate(value) {
  const [num, den] = String(value || "").split("/").map(Number)
  return num > 0 && den > 0 ? Math.round((num / den) * 1000) / 1000 : 0
}

// Facts the remux pipeline and the client need about one file's video stream.
async function getStreamPlan(filePath) {
  const data = await probeRaw(filePath)
  const streams = Array.isArray(data.streams) ? data.streams : []
  const rawVideo = streams.find((stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1)
  const video = rawVideo
    ? {
        codec: rawVideo.codec_name,
        profile: rawVideo.profile || "",
        level: Number(rawVideo.level) || 0,
        pixFmt: rawVideo.pix_fmt || "",
        fieldOrder: rawVideo.field_order || "",
        colorTransfer: rawVideo.color_transfer || "",
        width: Number(rawVideo.width) || 0,
        height: Number(rawVideo.height) || 0,
        fps: frameRate(rawVideo.avg_frame_rate),
      }
    : null
  return {
    startTime: Number(data.format?.start_time) || 0,
    duration: Number(data.format?.duration) || 0,
    bitRate: Number(data.format?.bit_rate) || 0,
    audioCount: streams.filter((stream) => stream.codec_type === "audio").length,
    video,
    videoMode: pickVideoMode(video),
  }
}

// Whether <video src=file> is hopeless and the stream must be remuxed instead: a
// container browsers can't open (MPEG-TS, AVI, …). Deliberately NOT decided by codec:
// whether a browser can decode e.g. HEVC depends on the machine (hardware decoders),
// which only the browser knows — so a native <video> that errors falls back to remux
// on the client (LocalVideoPlayer's onError), and one that works is left alone.
function needsRemux(filePath) {
  return NON_NATIVE_CONTAINERS.has(extname(filePath).toLowerCase())
}

const AUDIO_CODEC_LABELS = { dts: "DTS", truehd: "TrueHD", eac3: "E-AC-3", ac3: "AC-3", aac: "AAC", flac: "FLAC", opus: "Opus", mp3: "MP3", pcm_bluray: "LPCM", pcm_s16le: "PCM", pcm_s24le: "PCM" }
function channelLabel(channels) {
  if (channels === 6) return "5.1"
  if (channels === 8) return "7.1"
  if (channels === 2) return "2.0"
  if (channels === 1) return "1.0"
  return channels ? `${channels}ch` : ""
}

// Lines per subtitle stream (ffprobe stream index -> count), to tell a full subtitle
// from a forced (signs-only) one that the file doesn't label as forced — Dune (2021)
// ships two untagged Spanish tracks, the DEFAULT one with 134 lines, the other with
// 2676. Matroska carries the count in its statistics tags (already in the probe);
// MP4/MOV count it from the sample index. Kept per file.
async function subtitleLineCounts(filePath, streams) {
  const counts = new Map()
  for (const stream of streams) {
    const tags = stream.tags || {}
    const value = Number(tags.NUMBER_OF_FRAMES ?? tags["NUMBER_OF_FRAMES-eng"])
    if (Number.isFinite(value) && value > 0) counts.set(Number(stream.index), value)
  }
  if (counts.size > 0 || !/\.(mp4|m4v|mov)$/i.test(filePath)) return counts
  const counted = await fact(filePath, "subtitleLines", async () => {
    const output = await runCapture("ffprobe", [
      "-v", "error", "-count_packets", "-select_streams", "s",
      "-show_entries", "stream=index,nb_read_packets", "-of", "csv=p=0", filePath,
    ])
    return output.toString("utf8").split(/\r?\n/).map((line) => line.split(",").map(Number)).filter(([index, packets]) => Number.isInteger(index) && packets > 0)
  }).catch(() => [])
  return new Map(counted)
}

// A track with under 30% of the lines of the fullest track in its language is a
// forced one, whatever the file says. Only looked at when a language has 2+ tracks.
async function markUnlabeledForced(filePath, streams, subtitleTracks) {
  const byLanguage = new Map()
  for (const track of subtitleTracks) {
    if (track.format === "pgs") continue
    const key = track.language || ""
    byLanguage.set(key, [...(byLanguage.get(key) || []), track])
  }
  const groups = [...byLanguage.values()].filter((group) => group.filter((track) => !track.forced).length > 1)
  if (groups.length === 0) return
  const counts = await subtitleLineCounts(filePath, streams)
  for (const group of groups) {
    for (const track of group) {
      const lines = counts.get(track.streamIndex)
      if (lines) track.lines = lines
    }
    const most = Math.max(0, ...group.map((track) => track.lines || 0))
    for (const track of group) {
      if (!track.forced && track.lines && most > 0 && track.lines < most * 0.3) {
        track.forced = true
        track.forcedGuessed = true
      }
    }
  }
}

// ---- subtitle language read from the text itself ----
// Tags lie or are missing (no language, the wrong one, a site name as the title), so
// each text subtitle track's language is detected from a sample of its lines and kept
// in .vicio-data (user data: it costs a read of the file to get). Keyed by file + size
// + mtime + stream, so a replaced file is read again.
const SUBTITLE_LANG_FILE = resolve(process.cwd(), ".vicio-data", "subtitle-languages.json")
// Languages so close the detector can't be trusted to tell them apart: a tag naming
// one of the group is kept even if the text read as another.
const LANGUAGE_FAMILIES = [["ind", "may", "msa"], ["dan", "nob", "nor", "nno", "swe"], ["hrv", "srp", "bos", "scr", "scc"], ["cze", "ces", "slo", "slk"], ["glg", "por"]]
const LANGUAGE_ALIASES = { fra: "fre", deu: "ger", nld: "dut", ces: "cze", ron: "rum", eus: "baq", ell: "gre", zho: "chi", msa: "may", slk: "slo", es: "spa", en: "eng", pt: "por", fr: "fre", de: "ger", it: "ita", ja: "jpn", ko: "kor", zh: "chi", ru: "rus" }
let subtitleLanguages = null
let subtitleLanguagesSave = null
const subtitleLanguageJobs = new Map()

function languageStore() {
  if (subtitleLanguages) return subtitleLanguages
  try {
    subtitleLanguages = JSON.parse(readFileSync(SUBTITLE_LANG_FILE, "utf8"))
  } catch {
    subtitleLanguages = {}
  }
  return subtitleLanguages
}

function saveLanguageStore() {
  clearTimeout(subtitleLanguagesSave)
  subtitleLanguagesSave = setTimeout(async () => {
    try {
      await mkdir(dirname(SUBTITLE_LANG_FILE), { recursive: true })
      await writeFile(`${SUBTITLE_LANG_FILE}.tmp`, JSON.stringify(languageStore()))
      await rename(`${SUBTITLE_LANG_FILE}.tmp`, SUBTITLE_LANG_FILE)
    } catch {
      // Detection runs again next time; nothing lost but time.
    }
  }, 500)
}

function languageKey(filePath, streamIndex) {
  let signature = ""
  try {
    const stats = statSync(filePath)
    signature = `${stats.size}:${Math.round(stats.mtimeMs)}`
  } catch {
    // Unreadable now: the key won't match anything stored, which is right.
  }
  return `${filePath}|${signature}|${streamIndex}`
}

const canonicalLanguage = (code) => LANGUAGE_ALIASES[String(code || "").toLowerCase()] || String(code || "").toLowerCase()
const sameFamily = (a, b) => a === b || LANGUAGE_FAMILIES.some((group) => group.includes(a) && group.includes(b))

// Puts what was detected on the tracks: `language` becomes the detected one when the
// tag is missing or clearly wrong (the tag stays in `taggedLanguage`), and Spanish gets
// `variant` ("latino" / "espana") when its text shows which.
function applyDetectedLanguages(filePath, subtitleTracks) {
  const store = languageStore()
  let missing = 0
  for (const track of subtitleTracks) {
    if (track.format === "pgs") continue
    const found = store[languageKey(filePath, track.streamIndex)]
    if (found === undefined) {
      missing++
      continue
    }
    if (!found || !found.language) continue
    const tagged = canonicalLanguage(track.language)
    track.detectedLanguage = found.language
    if (found.variant) track.variant = found.variant
    const untagged = !tagged || ["und", "unk", "mul", "zxx", "mis"].includes(tagged)
    const clearlyOther = !sameFamily(tagged, found.language) && found.confidence >= 0.5 && found.words >= 300
    if (untagged || clearlyOther) {
      track.taggedLanguage = track.language
      track.language = found.language
    }
  }
  return missing
}

// Reads a sample of every text subtitle track not yet known (one ffmpeg pass, low
// priority) and stores what each turns out to be. A track already extracted whole for
// playback is read from that cache instead of the file.
function detectSubtitleLanguages(filePath, subtitleTracks, duration) {
  if (subtitleLanguageJobs.has(filePath)) return subtitleLanguageJobs.get(filePath)
  const store = languageStore()
  const pending = subtitleTracks.filter((track) => track.format !== "pgs" && store[languageKey(filePath, track.streamIndex)] === undefined)
  if (pending.length === 0) return Promise.resolve()
  const job = (async () => {
    const dir = join(CACHE_DIR, "lang-sample")
    await mkdir(dir, { recursive: true }).catch(() => {})
    const texts = new Map()
    const toExtract = []
    for (const track of pending) {
      const cached = [subtitleCachePath(filePath, track.index, true), subtitleCachePath(filePath, track.index, false)].find((path) => existsSync(path))
      if (cached) texts.set(track, await readFile(cached, "utf8").catch(() => ""))
      else toExtract.push(track)
    }
    if (toExtract.length > 0 && /\.(mkv|webm)$/i.test(filePath)) {
      // Matroska: each line read where the index says it is (~1 s a movie).
      const sampled = await sampleMatroskaSubtitles(filePath).catch(() => null)
      if (sampled) {
        // A track whose index doesn't say where in its cluster each line is (older
        // muxers) comes back empty: ffmpeg reads that one below.
        for (const track of toExtract.splice(0)) {
          if (sampled.get(track.streamIndex)) texts.set(track, sampled.get(track.streamIndex))
          else toExtract.push(track)
        }
        // Spanish: Spain vs Latin American shows in a few words (vosotros, ustedes…) that
        // 60 lines may not contain; those tracks get a bigger sample.
        const spanish = [...texts].filter(([, text]) => detectLanguage(text)?.language === "spa").map(([track]) => track)
        if (spanish.length > 0) {
          const more = await sampleMatroskaSubtitles(filePath, Infinity, spanish.map((track) => track.streamIndex)).catch(() => null)
          for (const track of spanish) if (more?.get(track.streamIndex)) texts.set(track, more.get(track.streamIndex))
        }
      }
    }
    if (toExtract.length > 0) {
      // MP4 and the rest: ffmpeg reads them from their sample index quickly. The video
      // goes along (to nowhere) as the clock that ends the window: a sparse subtitle
      // track alone would keep it reading to the end of the file.
      const tag = createHash("sha1").update(filePath).digest("hex").slice(0, 12)
      const out = (track) => join(dir, `${tag}-${track.index}.srt`)
      // Matroska here is the fallback above: its demuxer can't start mid-file for
      // subtitles anyway, so it reads the whole file once (low priority, cached after).
      const matroska = /\.(mkv|webm)$/i.test(filePath)
      const start = duration > 1800 && !matroska ? 300 : 0
      // MP4 reads subtitles from its sample table (no need for it there, and it would
      // read the video too).
      const clock = /\.(mp4|m4v|mov)$/i.test(filePath) ? [] : ["-map", "0:v:0?", "-c", "copy", "-f", "null", "-"]
      const window = matroska ? [] : ["-ss", String(start), "-t", "1200"]
      const args = ["-hide_banner", "-loglevel", "error", "-y", ...window, "-i", filePath, ...(matroska ? [] : clock)]
      for (const track of toExtract) args.push("-map", `0:s:${track.index}`, "-c:s", "srt", "-f", "srt", out(track))
      await runCapture("ffmpeg", args, { lowPriority: true }).catch(() => {})
      for (const track of toExtract) {
        texts.set(track, await readFile(out(track), "utf8").catch(() => ""))
        await rm(out(track), { force: true }).catch(() => {})
      }
    }
    for (const [track, text] of texts) {
      // null = read, but too little text to say: not retried for this file.
      store[languageKey(filePath, track.streamIndex)] = text ? detectLanguage(text) : null
    }
    saveLanguageStore()
  })().finally(() => subtitleLanguageJobs.delete(filePath))
  subtitleLanguageJobs.set(filePath, job)
  return job
}

// ---- audio language heard, not read from tags ----
// scripts/detect-audio-language.py listens to a few clips of each audio track with
// Whisper (faster-whisper, CPU, low priority). It runs on the Python that has it —
// Hermes's — unless VICIO_WHISPER_PYTHON says otherwise. Results share the store above
// under "|a<stream>" keys.
const WHISPER_PYTHON = process.env.VICIO_WHISPER_PYTHON ||
  "D:\\Dev\\Tools\\Hermes\\installs\\d0180197412a61b3\\environments\\4960a1a1c9ee4fe29b096366c91eaa5b\\venv\\Scripts\\python.exe"
const AUDIO_DETECT_SCRIPT = resolve(process.cwd(), "scripts", "detect-audio-language.py")
// Whisper's ISO 639-1 codes → the ISO 639-2 codes files are tagged with.
const ISO1_TO_2 = {
  es: "spa", en: "eng", pt: "por", fr: "fre", de: "ger", it: "ita", ja: "jpn", ko: "kor", zh: "chi", ru: "rus",
  ar: "ara", he: "heb", el: "gre", th: "tha", hi: "hin", vi: "vie", tr: "tur", pl: "pol", nl: "dut", sv: "swe",
  da: "dan", no: "nor", nn: "nno", fi: "fin", hu: "hun", ro: "rum", cs: "cze", sk: "slo", uk: "ukr", id: "ind",
  ms: "may", tl: "fil", ca: "cat", eu: "baq", gl: "glg", hr: "hrv", sr: "srp", bs: "bos", bg: "bul", sl: "slv",
  et: "est", lv: "lav", lt: "lit", fa: "per", ur: "urd", bn: "ben", ta: "tam", te: "tel", ml: "mal", kn: "kan",
  mr: "mar", gu: "guj", pa: "pan", sw: "swa", af: "afr", is: "ice", ga: "gle", cy: "wel", mk: "mac", sq: "alb",
  hy: "arm", ka: "geo", az: "aze", kk: "kaz", uz: "uzb", mn: "mon", ne: "nep", si: "sin", km: "khm", lo: "lao",
  my: "bur", yue: "chi", haw: "haw", la: "lat", yi: "yid", be: "bel",
}
const audioLanguageJobs = new Map()
let whisperMissing = false

function applyDetectedAudio(filePath, audioTracks) {
  const store = languageStore()
  let missing = 0
  for (const track of audioTracks) {
    const found = store[languageKey(filePath, `a${track.streamIndex}`)]
    if (found === undefined) {
      missing++
      continue
    }
    if (!found || !found.language) continue
    const tagged = canonicalLanguage(track.language)
    track.detectedLanguage = found.language
    if (found.variant) track.variant = found.variant
    const untagged = !tagged || ["und", "unk", "mul", "zxx", "mis"].includes(tagged)
    // Whisper on 4 clips of speech: ≥ 0.8 averaged is a clear call.
    if (untagged || (!sameFamily(tagged, found.language) && found.prob >= 0.8)) {
      track.taggedLanguage = track.language
      track.language = found.language
    }
  }
  return whisperMissing ? 0 : missing
}

// Always on the CPU (the 8 GB GPU is only for Hermes's LLM; measured: language ID of a
// 30 s clip takes ~0.9 s there). `device` is kept for the call sites and ignored.
function detectAudioLanguages(filePath, audioTracks, duration, device = "cpu") {
  if (whisperMissing || !existsSync(WHISPER_PYTHON)) {
    whisperMissing = true
    return Promise.resolve()
  }
  if (audioLanguageJobs.has(filePath)) return audioLanguageJobs.get(filePath)
  const store = languageStore()
  const pending = audioTracks.filter((track) => store[languageKey(filePath, `a${track.streamIndex}`)] === undefined)
  if (pending.length === 0) return Promise.resolve()
  const job = (async () => {
    const pairs = pending.map((track) => `${track.index}:${track.streamIndex}`).join(",")
    let output
    try {
      output = await runCapture(WHISPER_PYTHON, [AUDIO_DETECT_SCRIPT, filePath, String(duration || 0), pairs, "cpu"], { lowPriority: true })
    } catch {
      return // not stored: tried again next time
    }
    let heard = {}
    try {
      heard = JSON.parse(output.toString("utf8").trim().split(/\r?\n/).pop() || "{}")
    } catch {
      return
    }
    for (const track of pending) {
      const entry = heard[String(track.streamIndex)]
      store[languageKey(filePath, `a${track.streamIndex}`)] = entry
        ? {
            language: ISO1_TO_2[entry.language] || entry.language,
            prob: entry.prob,
            variant: entry.language === "es" ? spanishVariant(entry.transcript || "") : "",
          }
        : null // no speech found in any clip
    }
    saveLanguageStore()
  })().finally(() => audioLanguageJobs.delete(filePath))
  audioLanguageJobs.set(filePath, job)
  return job
}

const tvPlaying = () => remoteStatus().some((tv) => tv.now && tv.now.playing)
const wait = (ms) => new Promise((done) => setTimeout(done, ms).unref())

function filesOf(library) {
  const relPaths = new Set()
  for (const group of Object.values(library)) {
    for (const item of group || []) {
      if (item.relPath) relPaths.add(item.relPath)
      for (const episode of item.episodes || []) if (episode.relPath) relPaths.add(episode.relPath)
      for (const season of item.seasons || []) for (const episode of season.episodes || []) if (episode.relPath) relPaths.add(episode.relPath)
    }
  }
  return [...relPaths]
}

// What each file holds, found out before anybody opens it: soon after starting, and when
// the library changes. A few reads per file, only the first time (file-facts.mjs), one
// file after another and never while something is being watched.
let learning = Promise.resolve()
let learned = ""
function learnLibrary(baseDir, { text, version }) {
  if (version === learned) return
  learned = version
  learning = learning.then(async () => {
    await wait(LEARN_DELAY_MS)
    for (const relPath of filesOf(JSON.parse(text))) {
      while (tvPlaying() || anyWatched()) await wait(5000)
      if (learned !== version) return // changed again: the next one goes over it
      const filePath = join(baseDir, relPath)
      await probeTracks(filePath).catch(() => {}) // still being copied, damaged…
      await leanFilm(filePath)
    }
  }).catch(() => {})
}
const LEARN_DELAY_MS = 10_000

// Every file of the library, once: subtitle and audio languages found ahead of time,
// so asking Hermes never waits on them. One file at a time, low priority, and on hold
// while something is being watched (the disk and CPU are the movie's then).
async function scanLibraryLanguages(baseDir) {
  let library
  try {
    library = await buildLibrary(baseDir)
  } catch {
    return
  }
  for (const relPath of filesOf(library)) {
    while (tvPlaying() || anyWatched()) await wait(60000)
    const filePath = join(baseDir, relPath)
    try {
      const info = await probeTracks(filePath)
      if (info.undetectedSubtitles > 0) await detectSubtitleLanguages(filePath, info.subtitleTracks, info.duration)
      if (info.undetectedAudio > 0) await detectAudioLanguages(filePath, info.audioTracks, info.duration)
    } catch {
      // A file that can't be read now is tried on the next start.
    }
  }
}

// List embedded audio/subtitle streams, each with both its absolute ffprobe index
// (for display) and its 0-based per-type index (what ffmpeg's `-map 0:a:N` expects).
async function probeTracks(filePath) {
  const data = await probeRaw(filePath)
  const streams = Array.isArray(data.streams) ? data.streams : []
  // Chapter markers, when present, are the most reliable way to know where credits
  // actually start — far better than guessing from a fixed "last N seconds" offset,
  // since credits length varies a lot between shows. Exposed as-is; the client
  // decides how to interpret them (named "Credits" chapter, or a short final one).
  const chapters = (Array.isArray(data.chapters) ? data.chapters : []).map((chapter) => ({
    title: chapter.tags?.title || "",
    start: Number(chapter.start_time) || 0,
    end: Number(chapter.end_time) || 0,
  }))
  const audioTracks = []
  const subtitleTracks = []
  const fonts = []
  let audioTypeIndex = 0
  let subtitleTypeIndex = 0
  let attachmentTypeIndex = 0
  for (const stream of streams) {
    const tags = stream.tags || {}
    if (stream.codec_type === "audio") {
      const codecLabel = AUDIO_CODEC_LABELS[stream.codec_name] || stream.codec_name || ""
      const profile = stream.profile && /dts-hd|atmos|x/i.test(stream.profile) ? stream.profile : ""
      audioTracks.push({
        index: audioTypeIndex,
        streamIndex: Number(stream.index),
        codec: stream.codec_name,
        language: tags.language || "",
        title: tags.title || "",
        channels: Number(stream.channels) || 0,
        // Untagged tracks (common in Blu-ray rips: the TS carries no language) still
        // need something recognisable in the menu — "DTS-HD MA 5.1", not just "Audio 2".
        detail: [profile || codecLabel, channelLabel(Number(stream.channels) || 0)].filter(Boolean).join(" "),
        // The file's own "default" flag — what the player starts on when the viewer
        // has no saved choice.
        default: Boolean(stream.disposition?.default),
      })
      audioTypeIndex++
    } else if (stream.codec_type === "subtitle") {
      const disp = stream.disposition || {}
      // Image-based subtitle codecs can't become text. PGS (Blu-ray) is drawn by the
      // client's own bitmap renderer; DVD/VOB subtitles stay hidden — but the
      // type-relative index is still counted so `-map 0:s:N` stays in sync.
      const isText = TEXT_SUBTITLE_CODECS.has(stream.codec_name)
      const isPgs = stream.codec_name === "hdmv_pgs_subtitle"
      if (isText || isPgs) {
        subtitleTracks.push({
          index: subtitleTypeIndex,
          // Position among ALL the file's streams: Matroska numbers its tracks from
          // 1 in that order, which is how the TV app's player identifies them.
          streamIndex: Number(stream.index),
          codec: stream.codec_name,
          format: isPgs ? "pgs" : "ass",
          language: tags.language || "",
          title: tags.title || "",
          // So the client can tell two same-language tracks apart (e.g. a full
          // dialogue track vs a forced signs-only one that otherwise both show
          // as just "spa").
          forced: Boolean(disp.forced),
          hearingImpaired: Boolean(disp.hearing_impaired),
          default: Boolean(disp.default),
        })
      }
      subtitleTypeIndex++
    } else if (stream.codec_type === "attachment") {
      const filename = tags.filename || ""
      if (/\.(ttf|otf|woff2?|ttc)$/i.test(filename)) {
        fonts.push({ index: attachmentTypeIndex, filename, mimetype: tags.mimetype || "" })
      }
      attachmentTypeIndex++
    }
  }
  const undetected = applyDetectedLanguages(filePath, subtitleTracks)
  const undetectedAudio = applyDetectedAudio(filePath, audioTracks)
  await markUnlabeledForced(filePath, streams, subtitleTracks)
  const plan = await getStreamPlan(filePath)
  return {
    // Text subtitle tracks whose language hasn't been read from their text yet.
    undetectedSubtitles: undetected,
    // Audio tracks not yet listened to (0 when Whisper isn't available).
    undetectedAudio,
    audioTracks,
    subtitleTracks,
    fonts,
    chapters,
    duration: plan.duration,
    // Container clock origin: MPEG-TS files start at e.g. 0.54s, not 0. The remux
    // stream keeps those raw timestamps, so the player maps them back with this.
    startTime: plan.startTime,
    remux: needsRemux(filePath),
    thumbnailInterval: thumbnailInterval(plan.duration),
    // What a player needs to decide whether it can play the file as it is (the
    // VICIO TV app checks it against the box's decoders).
    video: plan.video,
    bitRate: plan.bitRate,
    // An MP4 whose table a browser has to download whole before the first picture
    // (12 MB for a long film): it is better sent as a stream.
    heavyIndex: await fact(filePath, "heavyIndex", async () => Boolean(await cachedFastMp4(filePath, statSync(filePath)))).catch(() => false),
  }
}

// Audio-only stream for one track, always transcoded to AAC/ADTS so it's guaranteed
// browser-playable regardless of the source codec (AC-3/DTS are common in these
// files). This is intentionally separate from the video: the <video> element stays
// on the raw, byte-range-seekable file the whole time as the sync "master clock",
// and only this small <audio> element gets reloaded when the user switches language
// — see MediaSyncManager (src/lib/media-sync.ts) for how the two stay locked together.
async function streamAudioOnly(res, filePath, audioIndex, startSeconds) {
  const input = await partialInput(filePath)
  if (res.destroyed) return
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    // Survive malformed/unusual streams (odd timestamps, truncated frames) instead
    // of aborting the whole transcode over a single bad packet.
    "-err_detect", "ignore_err",
    "-fflags", "+genpts+igndts",
    ...(startSeconds > 0 ? ["-ss", startSeconds.toFixed(3)] : []),
    // The audio is interleaved with the video, so extracting it reads the whole
    // file. Unthrottled, that ran at the disk's full speed (~110 MB/s, minutes of
    // movie per second) and starved the <video> element reading the same file —
    // on a USB hard drive, a range request for the picture then waited seconds.
    // A short burst gets the sound ready at once; after that, 2x real time keeps
    // ahead of playback while leaving the disk to the video.
    "-readrate_initial_burst", "45",
    "-readrate", "2",
    ...input,
    "-map", `0:a:${audioIndex}`,
    "-vn", "-sn",
    // Force a sample rate AAC always accepts — some sources (48kHz DTS-HD cores,
    // 44.1kHz commentary tracks, odd downsampled dubs) would otherwise occasionally
    // produce an encoder we silently couldn't play back.
    "-ar", "48000", "-ac", "2", "-c:a", "aac", "-b:a", "192k",
    "-avoid_negative_ts", "make_zero",
    "-f", "adts",
    "pipe:1",
  ]
  pipeFfmpeg(res, args, "audio/aac")
}

// Run ffmpeg and pipe its stdout into the HTTP response with real backpressure:
// when the browser stops reading (its media buffer is full) the pipe fills, ffmpeg
// blocks on its own write, and it stops decoding/reading the source. The previous
// per-chunk `res.write` ignored that signal, so a fast transcode of a long file was
// buffered whole in Node's memory whenever the browser lagged behind it.
//
// Headers are held back until the first byte so a failure that happens before any
// output (bad track index, undecodable codec, corrupt file) becomes a real 500 the
// client can react to, instead of an empty 200 that leaves playback silently stuck.
function pipeFfmpeg(res, args, contentType, { lowPriority = false, otherwise = null } = {}) {
  // The client may already be gone (e.g. it aborted while the caller was probing the
  // file). Its "close" event has fired by now, so nothing would ever kill the child.
  if (res.destroyed || res.closed) return
  const spawnFn = lowPriority ? spawnLowPriority : (cmd, cmdArgs, opts) => trackChild(spawn(cmd, cmdArgs, opts))
  const child = spawnFn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] })
  let stderr = ""
  let started = false
  let closed = false

  child.stderr.on("data", (chunk) => {
    if (stderr.length < 4000) stderr += chunk.toString()
  })
  child.stdout.once("data", () => {
    started = true
    res.statusCode = 200
    res.setHeader("Content-Type", contentType)
    res.setHeader("Cache-Control", "no-store")
  })
  // `end: false` — the response is closed by hand below, once the exit status is
  // known, so a crash mid-stream can be told apart from a normal end of file.
  child.stdout.pipe(res, { end: false })
  child.on("error", () => {
    if (!res.headersSent) res.statusCode = 500
    res.end()
  })
  child.on("close", (code) => {
    if (closed) return
    if (started) {
      // Clean exit: finish the response. Failure partway through: drop the
      // connection so the client sees a network error (and retries) instead of
      // mistaking a truncated stream for the whole file.
      if (code === 0) res.end()
      else res.destroy()
      return
    }
    // ffmpeg died before producing any output at all: the other way of doing it, if
    // there is one, or a real error.
    if (code !== 0 && otherwise && !res.headersSent && !res.destroyed) {
      console.warn(`[vicio] ${stderr.trim().split("\n")[0].slice(0, 160)}`)
      pipeFfmpeg(res, otherwise(), contentType, { lowPriority })
      return
    }
    if (!res.headersSent && !res.writableEnded) {
      res.statusCode = code === 0 ? 200 : 500
      res.setHeader("Content-Type", code === 0 ? contentType : "text/plain")
      res.end(code === 0 ? undefined : stderr.slice(0, 500) || `ffmpeg exited with ${code}`)
    }
  })
  res.on("close", () => {
    closed = true
    child.kill("SIGKILL")
  })
}

// Live remux for files the browser can't play directly (MPEG-TS/.m2ts, AVI, …, or
// unsupported video codecs): one ffmpeg process turns the source into a fragmented
// MP4 — video + the chosen audio track (always AAC) — starting at `startSeconds`, and
// the client feeds it to a MediaSource (src/lib/remux-stream.ts). Because video and
// audio come out of the same process on the same timeline, they cannot drift apart.
//
// Video is stream-copied whenever the codec is browser-safe (a Blu-ray's H.264 costs
// no CPU and starts instantly); otherwise it is re-encoded to H.264.
//
// Timestamps are the source's own (`-copyts`), made absolute in the fMP4 by
// `frag_discont`, so the client can map them back to movie time with just the
// container's start offset. Two details keep that exact:
//   - Timing note: `-use_editlist 0` + `negative_cts_offsets` is what keeps picture and
//     sound aligned. Measured in Chrome with a test file whose picture flashes and
//     sound beeps on the same whole seconds: A/V offset ~3ms (the same as a native mp4)
//     for sources with 0, 1, 2 and 3 B-frames. Trying to pre-compensate the muxer's
//     composition shift by hand (ffmpeg's `setts`) made it WORSE, by 40-80ms, and
//     `ffprobe` on the output is misleading here (it applies the MP4 edit list, which
//     browsers treat differently) — verify changes to these flags in a browser.
//   - Copying can only cut on a keyframe. With an index (Matroska, MP4) ffmpeg takes the
//     one at or before the requested time; without one (MPEG-TS, AVI…) it lands on the
//     first one AFTER it. Starting a few seconds early guarantees a keyframe at or before
//     the point the viewer asked for; the player starts playback at the real target.
const REMUX_PREROLL_S = 4
const INDEXED_CONTAINER = /\.(mkv|webm|mp4|m4v|mov)$/i
/**
 * `quality`: one of the player's (src/lib/stream-quality.mjs), or "" for whatever the browser
 * needs. `exact`: it joins what the player already has, so nothing from before.
 */
async function streamRemux(res, filePath, startSeconds, audioIndex, { quality = "", av1 = false, exact = false } = {}) {
  let plan
  let card = null
  let input
  try {
    ;[plan, card, input] = await Promise.all([getStreamPlan(filePath), hardware(), partialInput(filePath)])
  } catch (err) {
    res.statusCode = 500
    res.end(String(err))
    return
  }
  const copy = plan.videoMode === "copy" && (quality === "" || quality === SOURCE)
  const seekTo = Math.max(0, startSeconds - (copy && !exact && !INDEXED_CONTAINER.test(filePath) ? REMUX_PREROLL_S : 0))
  const withAudio = audioIndex >= 0 && audioIndex < plan.audioCount

  const commandFor = (withCard) => {
    const convert = copy ? null : convertArgs({ video: plan.video, quality, av1: av1 && Boolean(withCard?.av1), card: withCard })
    return [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-err_detect", "ignore_err",
      "-fflags", "+genpts",
      ...(convert?.input ?? []),
      ...(seekTo > 0 ? ["-ss", seekTo.toFixed(3)] : []),
      "-copyts",
      ...input,
      "-map", "0:v:0",
      ...(withAudio ? ["-map", `0:a:${audioIndex}`] : []),
      "-sn", "-dn",
      ...(convert?.output ?? ["-c:v", "copy"]),
      ...(withAudio ? ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", `${convert?.audioKbps ?? 192}k`] : []),
      // No edit list: the timeline is then just tfdt + per-sample composition offsets,
      // which every browser reads the same way (see the timing note above).
      "-use_editlist", "0",
      "-avoid_negative_ts", "disabled",
      "-max_muxing_queue_size", "4096",
      // A piece every half second, not only every keyframe: those of a film can be ten
      // seconds apart, and the player can't use a piece until it has all of it.
      "-frag_duration", "500000",
      "-movflags", "+frag_keyframe+empty_moov+default_base_moof+frag_discont+negative_cts_offsets",
      "-f", "mp4",
      "pipe:1",
    ]
  }
  // The card refusing one file (or being busy) isn't the end: the processor does it.
  const onCard = !copy && (card.h264 || card.av1)
  pipeFfmpeg(res, commandFor(onCard ? card : null), "video/mp4", { otherwise: onCard ? () => commandFor(null) : null })
}

async function readCached(cachePath) {
  try {
    return await readFile(cachePath)
  } catch {
    return null
  }
}

// If a background prewarm pass for this file is running, wait for it (it's
// almost certainly already producing this exact track) instead of racing it
// with a second ffmpeg.
async function awaitPrewarm(filePath) {
  const job = subtitlePrewarmJobs.get(filePath)
  if (job) await job.catch(() => {})
}

async function serveSubtitle(res, filePath, subtitleIndex) {
  await mkdir(CACHE_DIR, { recursive: true }).catch(() => {})
  const cacheKey = createHash("sha1").update(`${filePath}::${subtitleIndex}`).digest("hex")
  const cachePath = join(CACHE_DIR, `${cacheKey}.vtt`)
  let cached = await readCached(cachePath)
  if (!cached) {
    await awaitPrewarm(filePath)
    cached = await readCached(cachePath)
  }
  if (cached) {
    res.statusCode = 200
    res.setHeader("Content-Type", "text/vtt; charset=utf-8")
    res.end(cached)
    return
  }
  try {
    const vtt = await runCapture("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      "-i", filePath,
      "-map", `0:s:${subtitleIndex}`,
      "-f", "webvtt",
      "pipe:1",
    ])
    await writeFile(cachePath, vtt).catch(() => {})
    res.statusCode = 200
    res.setHeader("Content-Type", "text/vtt; charset=utf-8")
    res.end(vtt)
  } catch (err) {
    res.statusCode = 500
    res.end(String(err))
  }
}

// ASS extraction for the JASSUB/libass renderer on the client. ASS/SSA tracks are
// stream-copied so the full [V4+ Styles] block and override tags survive intact;
// other text tracks are converted to ASS (see assCodecArgs).
//
// Why there are two modes: subtitle packets are interleaved through the whole file,
// so extracting a complete track means reading ALL of it — on an external drive
// ~30 s for a 1.3 GB episode, which is what made a picked subtitle take that long to
// appear (or never, when the client gave up waiting). A *window* (`start`/`end`, in
// seconds) only reads that stretch of the file: ffmpeg seeks straight to `start`
// and stops at `end`, ~2 s cold for a couple of minutes of video. The client asks
// for a window around the playhead first, so lines show up almost at once, and for
// the full track in parallel, which then replaces the windows once it lands.
// Timestamps stay absolute (-copyts), so window lines slot into the same timeline.
const fullSubtitleJobs = new Map()

function sendAssHeaders(res, complete) {
  res.statusCode = 200
  res.setHeader("Content-Type", "text/x-ssa; charset=utf-8")
  res.setHeader("Cache-Control", "no-store")
  // Tells the client whether this is the whole track or just the requested stretch.
  res.setHeader("X-Subtitle-Complete", complete ? "1" : "0")
  if (takesGzip(res)) res.setHeader("Content-Encoding", "gzip")
}

// Text, and a karaoke's repeats itself a lot: 51 MB go in 3.
const takesGzip = (res) => /\bgzip\b/.test(res.req?.headers["accept-encoding"] ?? "")
const gzipBytes = promisify(gzip)

async function sendAss(res, body, complete) {
  const bytes = takesGzip(res) ? await gzipBytes(body, { level: 3 }) : body
  sendAssHeaders(res, complete)
  res.end(bytes)
}

async function subtitleTrack(filePath, subtitleIndex) {
  const info = await probeTracks(filePath).catch(() => null)
  const track = info?.subtitleTracks.find((one) => one.index === subtitleIndex)
  return { codec: track?.codec || "", language: track?.language || "" }
}

async function extractFullSubtitle(filePath, subtitleIndex, cachePath) {
  const key = cachePath
  if (fullSubtitleJobs.has(key)) return fullSubtitleJobs.get(key)
  const job = (async () => {
    // Getting one track means reading the whole film, and the same reading gets them all:
    // the background pass, now if it hadn't started, rather than a second one beside it.
    const info = await probeTracks(filePath).catch(() => null)
    await prewarmSubtitles(filePath, info?.subtitleTracks.filter((track) => track.format !== "pgs"), 0).catch(() => {})
    const cached = await readCached(cachePath)
    if (cached) return cached
    const { codec } = await subtitleTrack(filePath, subtitleIndex)
    const { input, fed } = wholePassInput(filePath, RAW_TEXT)
    const ass = await takeTurn(filePath, () => runCapture("ffmpeg", [
      "-hide_banner", "-loglevel", "error",
      ...input,
      "-map", `0:s:${subtitleIndex}`,
      ...assCodecArgs(codec),
      "-f", "ass",
      "pipe:1",
    ], { aheadFor: filePath, fed }))
    if (!ass) throw new Error("Nobody is watching it any more")
    await writeFile(`${cachePath}.full.tmp`, ass).catch(() => {})
    await rename(`${cachePath}.full.tmp`, cachePath).catch(() => {})
    return ass
  })()
  fullSubtitleJobs.set(key, job)
  job.finally(() => fullSubtitleJobs.delete(key)).catch(() => {})
  return job
}

/** A line can be in the file a little after the picture it goes with. */
const SUBTITLE_LATE_S = 2

// The lines of a stretch, sent as they are found: the first ones are at its very start,
// and whoever just picked a language doesn't wait for the other two minutes to be read.
async function streamSubtitleWindow(res, filePath, subtitleIndex, window) {
  const [{ codec, language }, input] = await Promise.all([subtitleTrack(filePath, subtitleIndex), partialInput(filePath, { ahead: true })])
  if (res.destroyed) return
  const child = trackChild(spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    ...RAW_TEXT,
    "-ss", String(window.start),
    "-copyts",
    ...input,
    // How far it has read, told by the picture: a track with a line here and there would
    // otherwise have it look for the next one through half the film.
    "-progress", "pipe:2", "-stats_period", "0.25",
    "-map", "0:v:0", "-c", "copy", "-to", String(window.end + SUBTITLE_LATE_S), "-f", "null", "-",
    "-map", `0:s:${subtitleIndex}`,
    "-to", String(window.end),
    ...assCodecArgs(codec),
    // As they come: otherwise it waits for the lines before the stretch, which never do.
    "-ignore_readorder", "1",
    "-flush_packets", "1",
    "-f", "ass",
    "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] }))
  const stop = () => child.kill("SIGKILL")
  res.once("close", stop)
  let past = false
  child.stderr.on("data", (told) => {
    const reached = /out_time_us=(\d+)/.exec(told.toString())
    if (past || !reached || Number(reached[1]) / 1e6 < window.end + SUBTITLE_LATE_S - 1) return
    past = true
    stop()
  })
  const lines = child.stdout.pipe(utf8Lines(language))
  // Each line on its way at once, not when there are enough to compress.
  const out = takesGzip(res) ? lines.pipe(createGzip({ level: 3, flush: zlibConstants.Z_SYNC_FLUSH })) : lines
  out.once("readable", () => {
    if (!res.headersSent && !res.destroyed) sendAssHeaders(res, false)
  })
  out.pipe(res, { end: false })
  child.on("error", () => res.destroy())
  child.on("close", (code) => {
    res.off("close", stop)
    if (code === 0 || past) {
      if (!res.headersSent) sendAssHeaders(res, false)
      if (out.readableEnded) res.end()
      else out.once("end", () => res.end())
    } else if (res.headersSent) {
      res.destroy()
    } else {
      res.statusCode = 500
      res.end(`ffmpeg exited with ${code}`)
    }
  })
}

// Karaokes with a line per letter make tracks of up to 51 MB: too much for a phone or the
// TV to take whole. Those go in stretches all along, for a player that knows (`inParts`).
const WHOLE_TRACK_BYTES = 3 * 1024 * 1024

async function serveSubtitleRaw(res, filePath, subtitleIndex, window = null, inParts = false) {
  await mkdir(CACHE_DIR, { recursive: true }).catch(() => {})
  const cachePath = subtitleCachePath(filePath, subtitleIndex, true)
  try {
    const sendWhole = async (track) => {
      const text = asUtf8(track, (await subtitleTrack(filePath, subtitleIndex)).language)
      if (!inParts || text.length <= WHOLE_TRACK_BYTES) return sendAss(res, text, true)
      if (window) return sendAss(res, linesBetween(text.toString(), window.start, window.end), false)
      res.statusCode = 204
      res.end()
    }
    const cached = await readCached(cachePath)
    if (cached) {
      await sendWhole(cached)
      return
    }
    // Only a player asks for these, and reading the whole track is reading the whole film.
    watch(filePath, res)
    if (!window) {
      await sendWhole(await extractFullSubtitle(filePath, subtitleIndex, cachePath))
      return
    }
    await streamSubtitleWindow(res, filePath, subtitleIndex, window)
  } catch (err) {
    res.statusCode = 500
    res.end(String(err))
  }
}


// ---- PGS (Blu-ray bitmap) subtitles ----
// The image subtitles of a Blu-ray rip can't be turned into text, so they are handed
// to the client as-is (a .sup stream, PGS segments back to back) and drawn there
// (src/lib/pgs-subtitles.ts). Extracting one means demuxing the WHOLE file — subtitle
// packets are interleaved with the video all the way through, tens of GB for a
// remux. So it runs once, in the background at low priority, into a growing file,
// and requests are answered from whatever has been written so far: the viewer gets
// subtitles for the start of the film within moments instead of after the full pass,
// and the client keeps asking for what came after `offset` until it's complete.
const pgsJobs = new Map()

function pgsCachePath(filePath, subtitleIndex) {
  const key = createHash("sha1").update(`${filePath}::${subtitleIndex}::pgs`).digest("hex")
  return join(CACHE_DIR, `${key}.sup`)
}

// One ffmpeg pass writing every PGS track of the file (one demux, however many).
function startPgsExtraction(filePath, indices) {
  const wanted = indices.filter((index) => !existsSync(pgsCachePath(filePath, index)))
  if (wanted.length === 0) return null
  const existing = pgsJobs.get(filePath)
  if (existing) return existing

  const job = (async () => {
    await mkdir(CACHE_DIR, { recursive: true }).catch(() => {})
    const { input, fed } = wholePassInput(filePath)
    const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...input]
    for (const index of wanted) {
      args.push("-map", `0:s:${index}`, "-c:s", "copy", "-flush_packets", "1", "-f", "sup", `${pgsCachePath(filePath, index)}.tmp`)
    }
    await takeTurn(filePath, () => new Promise((resolveRun) => {
      const child = backgroundJob(filePath, spawnLowPriority("ffmpeg", args, { stdio: ["pipe", "ignore", "ignore"] }))
      fed(child)
      child.on("error", () => resolveRun())
      child.on("close", (code) => resolveRun(code))
    })).then(async (code) => {
      for (const index of wanted) {
        const finalPath = pgsCachePath(filePath, index)
        if (code === 0) await rename(`${finalPath}.tmp`, finalPath).catch(() => {})
        else await rm(`${finalPath}.tmp`, { force: true }).catch(() => {})
      }
    })
  })()
  pgsJobs.set(filePath, job)
  job.finally(() => pgsJobs.delete(filePath)).catch(() => {})
  return job
}

async function pgsTrackIndices(filePath) {
  try {
    const info = await probeTracks(filePath)
    return info.subtitleTracks.filter((track) => track.format === "pgs").map((track) => track.index)
  } catch {
    return []
  }
}

async function servePgs(res, filePath, subtitleIndex, offset) {
  const finalPath = pgsCachePath(filePath, subtitleIndex)
  let source = finalPath
  let complete = existsSync(finalPath)
  if (!complete) {
    const indices = await pgsTrackIndices(filePath)
    if (!indices.includes(subtitleIndex)) {
      res.statusCode = 404
      res.end("Not a PGS track")
      return
    }
    startPgsExtraction(filePath, indices)
    // The pass may have just finished and renamed its output.
    complete = existsSync(finalPath)
    source = complete ? finalPath : `${finalPath}.tmp`
  }
  let data
  try {
    data = await readFile(source)
  } catch {
    data = Buffer.alloc(0)
  }
  res.statusCode = 200
  res.setHeader("Content-Type", "application/octet-stream")
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("X-Vicio-Complete", complete ? "1" : "0")
  res.end(offset > 0 ? data.subarray(Math.min(offset, data.length)) : data)
}

function subtitleCachePath(filePath, index, raw) {
  const key = createHash("sha1")
    .update(`${filePath}::${index}${raw ? "::raw" : ""}`)
    .digest("hex")
  return join(CACHE_DIR, `${key}.${raw ? "ass" : "vtt"}`)
}

const subtitlePrewarmJobs = new Map()

// Extracting an embedded subtitle track from a multi-GB MKV means demuxing the
// whole file (subtitle packets are interleaved throughout), which can take tens
// of seconds — long enough that the track looks like it "just doesn't show".
// So when an episode's track list is first fetched, warm every text track's
// cache in the background in a single demux pass, so by the time the viewer
// picks one it's already on disk. mp4/mov_text extraction is fast, so this
// mostly matters for MKVs, but it's harmless either way.
//
// It waits for the film to have started: read at the same time, the first pictures and
// sound of a file just opened fight with this pass for the disk. And it stops when the
// film is left (watched-files.mjs); the next time it starts over.
const PREWARM_DELAY_MS = 6000

async function prewarmSubtitles(filePath, subtitleTracks, delay = PREWARM_DELAY_MS) {
  const tracks = (subtitleTracks || []).filter((track) => track && Number.isInteger(track.index))
  if (tracks.length === 0) return
  if (subtitlePrewarmJobs.has(filePath)) return subtitlePrewarmJobs.get(filePath)

  const job = (async () => {
    await mkdir(CACHE_DIR, { recursive: true }).catch(() => {})
    const pending = tracks
      .map((track) => {
        const raw = track.format === "ass"
        return { index: track.index, codec: track.codec, raw, cachePath: subtitleCachePath(filePath, track.index, raw) }
      })
      .filter((entry) => !existsSync(entry.cachePath))
    if (pending.length === 0) return
    await new Promise((done) => setTimeout(done, delay))
    if (!isWatched(filePath)) return

    const extract = async (entries) => {
      const { input, fed } = wholePassInput(filePath, RAW_TEXT)
      const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...input]
      for (const entry of entries) {
        args.push("-map", `0:s:${entry.index}`)
        if (entry.raw) args.push(...assCodecArgs(entry.codec), "-f", "ass")
        else args.push("-f", "webvtt")
        args.push(`${entry.cachePath}.tmp`)
      }
      await takeTurn(filePath, () => runCapture("ffmpeg", args, { lowPriority: true, aheadFor: filePath, fed }))
      if (!isWatched(filePath)) return
      for (const entry of entries) {
        await rename(`${entry.cachePath}.tmp`, entry.cachePath).catch(() => {})
      }
    }

    // One combined pass first; if it fails (a single bad stream aborts the whole
    // multi-output run) retry each still-missing track on its own.
    try {
      await extract(pending)
    } catch {
      // fall through to per-track
    }
    for (const entry of pending) {
      if (existsSync(entry.cachePath)) continue
      if (!isWatched(filePath)) {
        await rm(`${entry.cachePath}.tmp`, { force: true }).catch(() => {})
        continue
      }
      try {
        await extract([entry])
      } catch {
        await rm(`${entry.cachePath}.tmp`, { force: true }).catch(() => {})
      }
    }
  })()

  subtitlePrewarmJobs.set(filePath, job)
  job.finally(() => subtitlePrewarmJobs.delete(filePath)).catch(() => {})
  return job
}

// Fonts embedded as MKV attachments — dumped instantly since ffmpeg reads attachment
// data from the header, not by scanning the file (the tiny -t window just gives it a
// valid output to finish against).
async function loadFont(filePath, attachmentIndex, filename) {
  await mkdir(FONT_CACHE_DIR, { recursive: true }).catch(() => {})
  const ext = (extname(filename) || ".ttf").toLowerCase()
  const cacheKey = createHash("sha1").update(`${filePath}::${attachmentIndex}`).digest("hex")
  const cachePath = join(FONT_CACHE_DIR, `${cacheKey}${ext}`)
  const cached = await readCached(cachePath)
  if (cached) return cached
  // Straight from the file when its attachments can be located (one read of the font's
  // bytes); ffmpeg otherwise.
  const attachment = await embeddedAttachment(filePath, attachmentIndex)
  if (attachment) {
    const font = await readFileRange(filePath, attachment.start, attachment.size)
    if (font.length === attachment.size) {
      await writeFile(cachePath, font).catch(() => {})
      return font
    }
  }
  const font = await runCapture("ffmpeg", [
    "-y", "-dump_attachment:t:" + attachmentIndex, "pipe:1",
    "-i", filePath,
    "-t", "0.01",
    "-f", "null",
    "-",
  ])
  await writeFile(cachePath, font).catch(() => {})
  return font
}

/** Attachment `index` of a Matroska file (scripts/matroska-layout.mjs), or null. */
async function embeddedAttachment(filePath, index) {
  if (!/\.(mkv|mka|webm)$/i.test(filePath)) return null
  const attachments = await cachedMatroskaAttachments(filePath)
  return attachments?.[index] ?? null
}

async function serveFont(res, filePath, attachmentIndex, filename) {
  const ext = (extname(filename) || ".ttf").toLowerCase()
  try {
    const font = await loadFont(filePath, attachmentIndex, filename)
    res.statusCode = 200
    res.setHeader("Content-Type", FONT_MIME_TYPES[ext] || "application/octet-stream")
    res.end(font)
  } catch (err) {
    res.statusCode = 500
    res.end(String(err))
  }
}

// The family names inside a TrueType/OpenType font (its "name" table: family,
// typographic family, full name), lowercased. For a collection (.ttc), its first font.
function fontFamilyNames(buffer) {
  const names = new Set()
  try {
    let base = 0
    if (buffer.toString("latin1", 0, 4) === "ttcf") base = buffer.readUInt32BE(12)
    const numTables = buffer.readUInt16BE(base + 4)
    let nameOffset = -1
    for (let i = 0; i < numTables; i++) {
      const record = base + 12 + i * 16
      if (buffer.toString("latin1", record, record + 4) === "name") {
        nameOffset = buffer.readUInt32BE(record + 8)
        break
      }
    }
    if (nameOffset < 0) return []
    const count = buffer.readUInt16BE(nameOffset + 2)
    const strings = nameOffset + buffer.readUInt16BE(nameOffset + 4)
    for (let i = 0; i < count; i++) {
      const record = nameOffset + 6 + i * 12
      const platform = buffer.readUInt16BE(record)
      const nameId = buffer.readUInt16BE(record + 6)
      if (nameId !== 1 && nameId !== 4 && nameId !== 16) continue
      const length = buffer.readUInt16BE(record + 8)
      const start = strings + buffer.readUInt16BE(record + 10)
      const raw = buffer.subarray(start, start + length)
      let text = ""
      if (platform === 0 || platform === 3) {
        for (let j = 0; j + 1 < raw.length; j += 2) text += String.fromCharCode(raw.readUInt16BE(j))
      } else {
        text = raw.toString("latin1")
      }
      text = text.replace(/\0/g, "").trim().toLowerCase()
      if (text) names.add(text)
    }
  } catch {
    // Not a font we can read: no names, the client then never asks for it by name.
  }
  return [...names]
}

// Which embedded font is which family, so the player hands libass only the fonts a
// subtitle track actually uses. Loading every attachment up front (25 fonts, 26 MB on
// some anime releases) overflowed the WASM memory of a 32-bit TV box and no subtitle
// showed at all. Fonts are dumped (and cached) one at a time on first use.
const fontFamilyCache = new Map()
function embeddedFontFamilies(filePath) {
  let pending = fontFamilyCache.get(filePath)
  if (!pending) {
    pending = (async () => {
      const info = await probeTracks(filePath)
      const result = []
      for (const font of info.fonts || []) {
        // Only the font's name table is needed: a few KB, not the font (nor an ffmpeg
        // run per font, ~16 s for 45 fonts — the first subtitle line waited for it).
        const attachment = await embeddedAttachment(filePath, font.index).catch(() => null)
        const data = attachment
          ? await fontNameTableBytes(filePath, attachment.start, attachment.size).catch(() => null)
          : await loadFont(filePath, font.index, font.filename).catch(() => null)
        result.push({ index: font.index, families: data ? fontFamilyNames(data) : [] })
      }
      return result
    })()
    fontFamilyCache.set(filePath, pending)
    pending.catch(() => fontFamilyCache.delete(filePath))
  }
  return pending
}

// Resolve a font family the subtitle script asks for but that isn't embedded in
// the file (e.g. "Trebuchet MS") to a real installed font, via fontconfig's
// `fc-match` — the same substitution VLC and mpv do. Falls back to 404 (the
// client then lets libass use its bundled fallback) when fontconfig isn't
// available or matches nothing usable.
let fcMatchProbe = null
function fcMatchAvailable() {
  if (!fcMatchProbe) {
    fcMatchProbe = runCapture("fc-match", ["--version"]).then(() => true).catch(() => false)
  }
  return fcMatchProbe
}

// Windows has no fontconfig, so without this every requested family (including the
// "Arial" that SRT tracks converted to ASS ask for) fell back to the bundled
// Liberation Sans. Look the font up directly in the system fonts folder instead —
// common families by their known file name, anything else by its name squashed.
const WINDOWS_FONT_FILES = {
  "arial": "arial.ttf",
  "arial black": "ariblk.ttf",
  "trebuchet ms": "trebuc.ttf",
  "times new roman": "times.ttf",
  "verdana": "verdana.ttf",
  "tahoma": "tahoma.ttf",
  "georgia": "georgia.ttf",
  "comic sans ms": "comic.ttf",
  "calibri": "calibri.ttf",
  "segoe ui": "segoeui.ttf",
  "impact": "impact.ttf",
  "courier new": "cour.ttf",
}
// The other weights of the one all dialogue is drawn in (src/lib/subtitle-style.mjs).
const WINDOWS_FONT_STYLES = {
  "trebuchet ms": { "bold": "trebucbd.ttf", "bold-italic": "trebucbi.ttf" },
}
const FONT_STYLES = { "bold": ":bold", "bold-italic": ":bold:italic" }

function findWindowsFont(family, style = "") {
  if (process.platform !== "win32") return null
  const dirs = [
    join(process.env.WINDIR || "C:\\Windows", "Fonts"),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Microsoft", "Windows", "Fonts") : null,
  ].filter(Boolean)
  const lower = family.toLowerCase()
  const squashed = lower.replace(/[^a-z0-9]/g, "")
  const candidates = style ? [WINDOWS_FONT_STYLES[lower]?.[style]].filter(Boolean) : [WINDOWS_FONT_FILES[lower], `${squashed}.ttf`, `${squashed}.otf`, `${squashed}.ttc`].filter(Boolean)
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = join(dir, file)
      if (existsSync(full)) return full
    }
  }
  return null
}

async function serveSubtitleFont(res, family, askedStyle) {
  const style = askedStyle && Object.hasOwn(FONT_STYLES, askedStyle) ? askedStyle : ""
  const name = (family || "").trim()
  if (!name) {
    res.statusCode = 400
    res.end("no family")
    return
  }
  await mkdir(FONT_CACHE_DIR, { recursive: true }).catch(() => {})
  const key = createHash("sha1").update(`fc::${name.toLowerCase()}${FONT_STYLES[style] ?? ""}`).digest("hex")
  for (const ext of [".ttf", ".otf", ".ttc", ".woff2"]) {
    const cached = await readCached(join(FONT_CACHE_DIR, `${key}${ext}`))
    if (cached) {
      res.statusCode = 200
      res.setHeader("Cache-Control", "public, max-age=2592000")
      res.setHeader("Content-Type", FONT_MIME_TYPES[ext] || "font/ttf")
      res.end(cached)
      return
    }
  }
  const hasFontconfig = await fcMatchAvailable()
  const windowsFont = hasFontconfig ? null : findWindowsFont(name, style)
  if (!hasFontconfig && !windowsFont) {
    res.statusCode = 404
    res.end("no fontconfig")
    return
  }
  try {
    const out = windowsFont || (await runCapture("fc-match", ["-f", "%{file}", `${name}${FONT_STYLES[style] ?? ""}`])).toString("utf8").trim()
    if (!out || !existsSync(out)) {
      res.statusCode = 404
      res.end("no match")
      return
    }
    const ext = (extname(out) || ".ttf").toLowerCase()
    const data = await readFile(out)
    await writeFile(join(FONT_CACHE_DIR, `${key}${ext}`), data).catch(() => {})
    res.statusCode = 200
    res.setHeader("Cache-Control", "public, max-age=2592000")
    res.setHeader("Content-Type", FONT_MIME_TYPES[ext] || "font/ttf")
    res.end(data)
  } catch {
    res.statusCode = 404
    res.end("fc-match failed")
  }
}

// Scrub-bar hover preview — a single small JPEG frame near the requested second.
// `-ss` before `-i` does a fast, keyframe-level (not frame-accurate) seek, which
// is exactly the tradeoff scrubbing wants: near-instant response over exactness.
// Cached to disk per (file, whole second) so repeatedly hovering the same spot
// never re-invokes ffmpeg.
function thumbnailCachePathAt(filePath, seconds) {
  const cacheKey = createHash("sha1").update(`${filePath}::${seconds}`).digest("hex")
  return join(THUMB_CACHE_DIR, `${cacheKey}.jpg`)
}

async function extractThumbnail(filePath, seconds, options) {
  const jpeg = await runCapture("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-ss", String(seconds),
    ...(await partialInput(filePath)),
    "-frames:v", "1",
    "-q:v", "4",
    "-vf", `scale=${THUMBNAIL_WIDTH}:-2`,
    "-f", "mjpeg",
    "pipe:1",
  ], options)
  if (jpeg.length === 0) throw new Error("empty frame")
  return jpeg
}

// Options used by the player's background preload of the whole scrub track:
// `cachedOnly` answers 204 straight away on a cache miss instead of running ffmpeg
// (a quick first sweep for what's already on disk), and `lowPriority` runs the live
// extraction at low priority so it never competes with the movie being watched.
async function serveThumbnail(res, filePath, seconds, { cachedOnly = false, lowPriority = false } = {}) {
  await mkdir(THUMB_CACHE_DIR, { recursive: true }).catch(() => {})
  const cachePath = thumbnailCachePathAt(filePath, seconds)
  const cached = await readCached(cachePath)
  if (cached) {
    res.statusCode = 200
    res.setHeader("Content-Type", "image/jpeg")
    res.setHeader("Cache-Control", "public, max-age=86400")
    res.end(cached)
    return
  }
  if (cachedOnly) {
    res.statusCode = 204
    res.setHeader("Cache-Control", "no-store")
    res.end()
    return
  }
  try {
    const jpeg = await extractThumbnail(filePath, seconds, { lowPriority, askedBy: res })
    await writeFile(cachePath, jpeg).catch(() => {})
    res.statusCode = 200
    res.setHeader("Content-Type", "image/jpeg")
    res.setHeader("Cache-Control", "public, max-age=86400")
    res.end(jpeg)
  } catch (err) {
    res.statusCode = 500
    res.end(String(err))
  }
}

// Tracks pregeneration passes currently running, keyed by file path, so a
// second trigger for the same file (episode remount, dev double-mount) joins
// the existing job instead of spawning a duplicate ffmpeg pass.
const thumbnailPregenJobs = new Map()

// Turn a ffmpeg frame filename ("000007.jpg") into the "second" it represents
// and the final cache path serveThumbnail will look for.
function thumbnailCachePathFor(filePath, frameName, interval) {
  const index = Number(frameName.slice(0, frameName.indexOf("."))) - 1
  if (!Number.isFinite(index) || index < 0) return null
  const second = index * interval
  const cacheKey = createHash("sha1").update(`${filePath}::${second}`).digest("hex")
  return join(THUMB_CACHE_DIR, `${cacheKey}.jpg`)
}

// Warms the on-demand thumbnail cache for an entire file in ONE ffmpeg pass —
// far cheaper than the live per-hover extraction in serveThumbnail, since the
// file is decoded once instead of re-seeking per frame. Runs ffmpeg unbuffered
// (spawn, not runCapture) and polls its output directory while it's still
// running, promoting each finished frame into THUMB_CACHE_DIR as soon as it
// lands — so scrub hovers near the start of the file go instant within a
// couple seconds, without waiting for ffmpeg to reach the end of a long movie.
// Decoding a file end to end just to sample a frame every few seconds is fine for a
// 1 GB episode and ruinous for a 27 GB Blu-ray remux: minutes of a fully loaded CPU
// and the whole file streamed off the disk, competing with the movie being watched.
// Big files, and MPEG-TS in general (no index to seek by), instead get one cheap
// keyframe seek per thumbnail — a few hundred tiny reads — at low priority.
const THUMBNAIL_SEEK_MODE_BYTES = 3 * 1024 * 1024 * 1024
const THUMBNAIL_SEEK_MODE_EXTENSIONS = new Set([".m2ts", ".mts", ".ts", ".mpg", ".mpeg"])
// Let playback claim the disk first; nobody scrubs in the first seconds.
const THUMBNAIL_SEEK_START_DELAY_MS = 8000

function useSeekThumbnails(filePath) {
  if (THUMBNAIL_SEEK_MODE_EXTENSIONS.has(extname(filePath).toLowerCase())) return true
  try {
    return statSync(filePath).size >= THUMBNAIL_SEEK_MODE_BYTES
  } catch {
    return false
  }
}

async function pregenerateThumbnailsBySeeking(filePath, duration, interval, markerPath) {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, THUMBNAIL_SEEK_START_DELAY_MS))
  await mkdir(THUMB_CACHE_DIR, { recursive: true }).catch(() => {})
  let made = 0
  for (let second = 0; second < duration; second += interval) {
    const cachePath = thumbnailCachePathAt(filePath, second)
    if (existsSync(cachePath)) continue
    if (!isWatched(filePath)) return // carries on from here the next time
    try {
      const jpeg = await takeTurn(filePath, () => extractThumbnail(filePath, second, { lowPriority: true, aheadFor: filePath }))
      if (!jpeg) return
      await writeFile(cachePath, jpeg)
      made++
    } catch {
      // A frame that can't be extracted just stays a cache miss (served live on hover).
    }
  }
  await writeFile(markerPath, String(made)).catch(() => {})
}

async function pregenerateThumbnails(filePath, duration) {
  const interval = thumbnailInterval(duration)
  const markerPath = join(
    THUMB_CACHE_DIR,
    createHash("sha1").update(`${filePath}::manifest::${interval}`).digest("hex") + ".done"
  )
  if (existsSync(markerPath)) return
  if (thumbnailPregenJobs.has(filePath)) return thumbnailPregenJobs.get(filePath)

  if (useSeekThumbnails(filePath)) {
    const seekJob = pregenerateThumbnailsBySeeking(filePath, duration, interval, markerPath).finally(() =>
      thumbnailPregenJobs.delete(filePath)
    )
    thumbnailPregenJobs.set(filePath, seekJob)
    return seekJob
  }

  const job = new Promise((resolveJob) => {
    (async () => {
      await mkdir(THUMB_CACHE_DIR, { recursive: true }).catch(() => {})
      const tmpDir = join(THUMB_CACHE_DIR, `.tmp-${createHash("sha1").update(filePath).digest("hex")}`)
      await mkdir(tmpDir, { recursive: true }).catch(() => {})

      const promoted = new Set()
      // Skips the most-recently-numbered file each pass: it may still be mid-write
      // by ffmpeg, and promoting a partial JPEG would cache a broken image.
      const promoteFinishedFrames = async () => {
        let names
        try {
          names = await readdir(tmpDir)
        } catch {
          return
        }
        const frames = names.filter((name) => name.endsWith(".jpg")).sort()
        for (const name of frames.slice(0, -1)) {
          if (promoted.has(name)) continue
          const dest = thumbnailCachePathFor(filePath, name, interval)
          if (!dest) continue
          try {
            await rename(join(tmpDir, name), dest)
            promoted.add(name)
          } catch {
            // Still being written — retried next poll.
          }
        }
      }

      await new Promise((done) => setTimeout(done, THUMBNAIL_SEEK_START_DELAY_MS))
      const { input, fed } = wholePassInput(filePath)
      const pass = () => new Promise((resolvePass) => {
        const child = backgroundJob(filePath, spawnLowPriority("ffmpeg", [
          "-hide_banner", "-loglevel", "error", "-nostdin",
          ...input,
          "-vf", `fps=1/${interval},scale=${THUMBNAIL_WIDTH}:-2`,
          "-q:v", "5",
          join(tmpDir, "%06d.jpg"),
        ], { stdio: ["pipe", "ignore", "ignore"] }))
        fed(child)
        const pollTimer = setInterval(promoteFinishedFrames, 500)
        const finish = (ended) => {
          clearInterval(pollTimer)
          resolvePass(ended)
        }
        // Stopped halfway (the film was left): not done, so not marked as done.
        child.on("close", (_code, signal) => finish(!signal))
        child.on("error", () => finish(true))
      })

      const ended = await takeTurn(filePath, pass)
      await promoteFinishedFrames()
      if (ended) await writeFile(markerPath, String(promoted.size)).catch(() => {})
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      thumbnailPregenJobs.delete(filePath)
      resolveJob()
    })()
  })

  thumbnailPregenJobs.set(filePath, job)
  return job
}


// ---- Per-title audio/subtitle preferences ----
// Stored server-side (one small JSON file) instead of only in the browser's
// localStorage, which is scoped to origin: a different dev port, another browser or
// cleared site data would silently forget every choice. Keys are file-based (see
// media-prefs.ts), so a choice stays attached to that exact movie.
async function readPrefsStore() {
  try {
    const parsed = JSON.parse(await readFile(PREFS_FILE, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

// Writes are serialised and atomic (temp file + rename) so two quick changes, or a
// crash mid-write, can never leave a truncated file that would drop every preference.
let prefsWriteChain = Promise.resolve()
function updatePrefsStore(entries) {
  prefsWriteChain = prefsWriteChain
    .then(async () => {
      const current = await readPrefsStore()
      for (const [key, value] of entries) {
        const previous = current[key]
        if (!previous || (value.updatedAt || 0) >= (previous.updatedAt || 0)) current[key] = value
      }
      await mkdir(dirname(PREFS_FILE), { recursive: true })
      const tmp = `${PREFS_FILE}.tmp`
      await writeFile(tmp, JSON.stringify(current, null, 2))
      await rename(tmp, PREFS_FILE)
    })
    .catch(() => {})
  return prefsWriteChain
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        rejectBody(new Error("Body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"))
      } catch (err) {
        rejectBody(err)
      }
    })
    req.on("error", rejectBody)
  })
}

async function handleFeaturedRequest(req, res) {
  if (req.method === "GET") {
    const items = await readFile(FEATURED_FILE, "utf8").then(JSON.parse).catch(() => [])
    res.setHeader("Cache-Control", "no-store")
    sendJson(res, 200, { items: Array.isArray(items) ? items : [] })
    return
  }
  if (req.method === "PUT" || req.method === "POST") {
    try {
      const body = await readJsonBody(req, 256 * 1024)
      const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "")
      const items = (Array.isArray(body?.items) ? body.items : [])
        .slice(0, 24)
        .filter((item) => item && Number.isInteger(item.tmdbId) && ["movie", "series", "anime"].includes(item.type))
        .map((item) => ({
          tmdbId: item.tmdbId,
          type: item.type,
          path: text(item.path, 200),
          title: text(item.title, 200),
          description: text(item.description, 1200),
          backdrop: text(item.backdrop, 300),
          genre: text(item.genre, 80),
          year: Number.isInteger(item.year) ? item.year : null,
          rating: typeof item.rating === "number" ? item.rating : null,
          length: text(item.length, 40),
        }))
        .filter((item) => item.path.startsWith("/") && item.backdrop.startsWith("https://image.tmdb.org/"))
      await mkdir(dirname(FEATURED_FILE), { recursive: true })
      await writeFile(`${FEATURED_FILE}.tmp`, JSON.stringify(items))
      await rename(`${FEATURED_FILE}.tmp`, FEATURED_FILE)
      sendJson(res, 200, { ok: true, saved: items.length })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err) })
    }
    return
  }
  res.statusCode = 405
  res.end()
}

// ---- Watch history (resume points, finished episodes) ----
// The TV app's copy lives in its WebView's localStorage, which belongs to one origin;
// this one survives a new address, cleared app data or another device (see
// src/lib/progress-sync.ts). Merged like the client merges it: per title the newest
// write wins, and a tombstone (`cleared`) drops any resume point not newer than it.
async function readProgressStore() {
  try {
    const parsed = JSON.parse(await readFile(PROGRESS_FILE, "utf8"))
    return {
      progress: parsed?.progress && typeof parsed.progress === "object" ? parsed.progress : {},
      watched: parsed?.watched && typeof parsed.watched === "object" ? parsed.watched : {},
      cleared: parsed?.cleared && typeof parsed.cleared === "object" ? parsed.cleared : {},
    }
  } catch {
    return { progress: {}, watched: {}, cleared: {} }
  }
}

function mergeProgress(store, incoming) {
  const okId = (id) => typeof id === "string" && id.length > 0 && id.length <= 512
  for (const [id, time] of Object.entries(incoming?.cleared || {})) {
    if (okId(id) && typeof time === "number" && time > (store.cleared[id] || 0)) store.cleared[id] = time
  }
  for (const [id, entry] of Object.entries(incoming?.watched || {})) {
    if (okId(id) && entry && typeof entry.completedAt === "number" && entry.completedAt > (store.watched[id]?.completedAt || 0)) {
      store.watched[id] = entry
    }
  }
  for (const [id, entry] of Object.entries(incoming?.progress || {})) {
    if (!okId(id) || !entry || typeof entry.updatedAt !== "number" || !(entry.duration > 0)) continue
    if (entry.updatedAt > (store.progress[id]?.updatedAt || 0)) store.progress[id] = entry
  }
  for (const [id, entry] of Object.entries(store.progress)) {
    if ((store.cleared[id] || 0) >= entry.updatedAt) delete store.progress[id]
  }
  const oldest = Date.now() - 120 * 24 * 60 * 60 * 1000
  for (const [id, time] of Object.entries(store.cleared)) if (time < oldest) delete store.cleared[id]
  return store
}

let progressWriteChain = Promise.resolve()
async function handleProgressRequest(req, res) {
  if (req.method === "GET") {
    res.setHeader("Cache-Control", "no-store")
    await progressWriteChain
    sendJson(res, 200, await readProgressStore())
    return
  }
  if (req.method === "PUT" || req.method === "POST") {
    try {
      const body = await readJsonBody(req, 2 * 1024 * 1024)
      progressWriteChain = progressWriteChain
        .then(async () => {
          const store = mergeProgress(await readProgressStore(), body)
          await mkdir(dirname(PROGRESS_FILE), { recursive: true })
          await writeFile(`${PROGRESS_FILE}.tmp`, JSON.stringify(store))
          await rename(`${PROGRESS_FILE}.tmp`, PROGRESS_FILE)
        })
        .catch(() => {})
      await progressWriteChain
      sendJson(res, 200, { ok: true })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err) })
    }
    return
  }
  res.statusCode = 405
  res.end()
}

async function handlePrefsRequest(req, res) {
  if (req.method === "GET") {
    sendJson(res, 200, { prefs: await readPrefsStore() })
    return
  }
  if (req.method === "PUT" || req.method === "POST") {
    try {
      const body = await readJsonBody(req)
      const entries = Object.entries(body?.entries && typeof body.entries === "object" ? body.entries : {})
        .filter(([key, value]) => typeof key === "string" && key.length > 0 && key.length <= 1024 && value && typeof value === "object")
      await updatePrefsStore(entries)
      sendJson(res, 200, { ok: true, saved: entries.length })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: String(err) })
    }
    return
  }
  res.statusCode = 405
  res.end()
}

function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// Look for `<subdir>/LIBRARY_FOLDER_NAME` one level under `parentDir` (e.g. mount
// points), optionally recursing one more level for layouts like
// `/media/<user>/<disk>/Peliculas`.
function findLibraryUnder(parentDir, depth = 1) {
  if (!isDir(parentDir)) return null
  let entries
  try {
    entries = readdirSync(parentDir, { withFileTypes: true }).filter((e) => e.isDirectory())
  } catch {
    return null
  }
  for (const entry of entries) {
    const subdir = join(parentDir, entry.name)
    const candidate = join(subdir, LIBRARY_FOLDER_NAME)
    if (isDir(candidate)) return candidate
    if (depth > 1) {
      const nested = findLibraryUnder(subdir, depth - 1)
      if (nested) return nested
    }
  }
  return null
}

// Astro/Vite load `.env` into `import.meta.env` for app code only — this plugin runs
// in the Node config process, where `process.env` never sees it. Read the env files
// ourselves so `LOCAL_MOVIES_DIR` in `.env` works as the docs (and the error message
// below) promise. Values already present in the real environment win.
function loadEnvFiles() {
  const root = fileURLToPath(new URL("../", import.meta.url))
  /** @type {Record<string, string>} */
  const values = {}
  // Later files override earlier ones, matching Vite's own .env precedence.
  for (const name of [".env", ".env.local", ".env.development", ".env.development.local"]) {
    let raw
    try {
      raw = readFileSync(join(root, name), "utf8")
    } catch {
      continue
    }
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
      if (!match) continue
      let value = match[2].trim()
      // Strip matching quotes; an unquoted value keeps everything up to a ` #` comment.
      if (/^"(.*)"$/s.test(value) || /^'(.*)'$/s.test(value)) value = value.slice(1, -1)
      else value = value.replace(/\s+#.*$/, "").trim()
      values[match[1]] = value
    }
  }
  return values
}

// The same checkout is used from Windows and from Linux, where the library lives at
// completely different paths (`D:\Peliculas` vs `/mnt/media/Peliculas`). Accept a
// per-platform override first, then a `|`-separated candidate list in LOCAL_MOVIES_DIR
// so a single committed .env can name both paths and each OS picks the one that exists.
// `|` is illegal in Windows paths and vanishingly rare on POSIX, unlike `;`/`:` whose
// meaning as a path separator flips between the two platforms.
const PLATFORM_DIR_VARS = {
  win32: "LOCAL_MOVIES_DIR_WINDOWS",
  linux: "LOCAL_MOVIES_DIR_LINUX",
  darwin: "LOCAL_MOVIES_DIR_MAC",
}

function findConfiguredLibraryDir() {
  const fileEnv = loadEnvFiles()
  const read = (/** @type {string} */ name) => (process.env[name] || fileEnv[name] || "").trim()

  const platformVar = PLATFORM_DIR_VARS[/** @type {keyof typeof PLATFORM_DIR_VARS} */ (process.platform)]
  const candidates = [...(platformVar ? [read(platformVar)] : []), ...read("LOCAL_MOVIES_DIR").split("|")]
    .map((value) => value.trim())
    .filter(Boolean)

  if (candidates.length === 0) return null
  // Several paths configured (one per machine) — use the first that exists here, and
  // fall back to the first one overall so the error can name what was actually set.
  return candidates.find((candidate) => isDir(candidate)) || candidates[0]
}

// No LOCAL_MOVIES_DIR set — look for a "Peliculas" folder in the usual places for
// the current OS: any drive letter on Windows, mounted volumes on Linux/macOS, and
// common home-folder locations. Returns null if nothing is found.
function findDefaultLibraryDir() {
  const home = homedir()

  if (process.platform === "win32") {
    for (let code = 67 /* C */; code <= 90 /* Z */; code++) {
      const candidate = `${String.fromCharCode(code)}:\\${LIBRARY_FOLDER_NAME}`
      if (isDir(candidate)) return candidate
    }
    return null
  }

  if (process.platform === "darwin") {
    const onVolume = findLibraryUnder("/Volumes")
    if (onVolume) return onVolume
    const inMovies = join(home, "Movies", LIBRARY_FOLDER_NAME)
    if (isDir(inMovies)) return inMovies
    return null
  }

  // Linux. Mount points first, then the home folder — including the Spanish names
  // a localised desktop creates ("Vídeos"), and WSL's /mnt/<drive letter> view of
  // the Windows disks, which is where the same library shows up from a WSL checkout.
  const onRunMedia = findLibraryUnder("/run/media", 2) // /run/media/<user>/<disk>/Peliculas
  if (onRunMedia) return onRunMedia
  const onMedia = findLibraryUnder("/media", 2) // /media/<disk>/Peliculas or /media/<user>/<disk>/Peliculas
  if (onMedia) return onMedia
  const onMnt = findLibraryUnder("/mnt", 2) // /mnt/<disk>/Peliculas or /mnt/d/Peliculas under WSL
  if (onMnt) return onMnt
  const onSrv = findLibraryUnder("/srv") // /srv/<share>/Peliculas
  if (onSrv) return onSrv
  const candidates = [
    join("/mnt", LIBRARY_FOLDER_NAME),
    join("/media", LIBRARY_FOLDER_NAME),
    join("/srv", LIBRARY_FOLDER_NAME),
    join(home, LIBRARY_FOLDER_NAME),
    join(home, "Películas"),
    ...["Videos", "Vídeos", "Movies", "media"].map((dir) => join(home, dir, LIBRARY_FOLDER_NAME)),
  ]
  for (const candidate of candidates) {
    if (isDir(candidate)) return candidate
  }
  return null
}

/** Is the library's folder (its disk) there right now? */
export function libraryAvailable() {
  const dir = findConfiguredLibraryDir() || findDefaultLibraryDir()
  return Boolean(dir && isDir(dir))
}

export function localMediaDevPlugin() {
  const resolvedDir = findConfiguredLibraryDir() || findDefaultLibraryDir()
  let baseDir = resolvedDir ? normalize(resolvedDir) : null
  const platformVar = PLATFORM_DIR_VARS[/** @type {keyof typeof PLATFORM_DIR_VARS} */ (process.platform)]
  // Point at the per-platform variable so a checkout shared between Windows and Linux
  // can carry both paths instead of one machine overwriting the other's .env.
  const howToConfigure =
    `Set LOCAL_MOVIES_DIR in your .env file to the path of your "${LIBRARY_FOLDER_NAME}" folder` +
    (platformVar ? ` (or ${platformVar} for a path that only applies on this OS).` : ".")

  return {
    name: "vicio-local-media-dev",
    apply: /** @type {"serve"} */ ("serve"), // dev server only — never included in `astro build`
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (!own.port && !req.socket.encrypted) own.port = req.socket.localPort
        own.folder = baseDir ?? ""
        next()
      })
      // Asked now so the first film to convert doesn't wait for the answer.
      hardware().catch(() => {})
      // VICIO Cast (phone ↔ TV sessions) on the dev server too; tv-server.mjs hooks it itself.
      attachCastHub(server.httpServer)
      if (baseDir && existsSync(baseDir)) currentLibrary(baseDir).then((library) => learnLibrary(baseDir, library), () => {})
      // Languages of the whole library, found in the background (see scanLibraryLanguages).
      setTimeout(() => {
        if (baseDir && existsSync(baseDir)) scanLibraryLanguages(baseDir).catch(() => {})
      }, 5 * 60 * 1000)
      // Remote control for assistants on this PC (Hermes): scripts/remote-api.mjs.
      server.middlewares.use(remoteApiMiddleware)
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(LIBRARY_API_PATH)) return next()
        // The library's disk can be plugged in after the server started (or come
        // back under another letter): look again before answering that it's missing.
        if (!baseDir || !existsSync(baseDir)) {
          const found = findConfiguredLibraryDir() || findDefaultLibraryDir()
          if (found && existsSync(found)) baseDir = normalize(found)
        }
        if (!baseDir || !existsSync(baseDir)) {
          const error = baseDir
            ? `Directory not found on ${process.platform}: ${baseDir}. ${howToConfigure}`
            : `No movie library found automatically. ${howToConfigure}`
          // `code` lets the app tell "the disk isn't there" from other failures.
          sendJson(res, 200, { movies: [], series: [], animeMovies: [], animeSeries: [], error, code: "library-unavailable" })
          return
        }
        try {
          const { text, version } = await currentLibrary(baseDir)
          learnLibrary(baseDir, { text, version })
          res.setHeader("Cache-Control", "no-store")
          res.setHeader("X-Vicio-Library", version)
          // `since`: only if it isn't the one the page already has.
          if (new URL(req.url, "http://localhost").searchParams.get("since") === version) {
            res.statusCode = 204
            res.end()
            return
          }
          res.setHeader("Content-Type", "application/json; charset=utf-8")
          res.end(text)
        } catch (err) {
          sendJson(res, 500, { movies: [], series: [], animeMovies: [], animeSeries: [], error: String(err) })
        }
      })

      // How fast the connection is (src/lib/network.ts): bytes that come from no disk.
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== NETWORK_API_PATH) return next()
        networkBytes ??= randomBytes(NETWORK_BYTES)
        res.setHeader("Content-Type", "application/octet-stream")
        res.setHeader("Cache-Control", "no-store")
        res.setHeader("Content-Length", networkBytes.length)
        res.end(networkBytes)
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(VIDEO_INFO_API_PATH)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.searchParams.get("path") || ""
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        if (!filePath) {
          sendJson(res, 400, { error: "Invalid path" })
          return
        }
        try {
          let info = await probeTracks(filePath)
          // detect=wait (Hermes, before switching tracks): read the languages first.
          const undetected = info.undetectedSubtitles > 0 || info.undetectedAudio > 0
          const waiting = url.searchParams.get("detect") === "wait"
          const detect = () => Promise.all([
            info.undetectedSubtitles > 0 ? detectSubtitleLanguages(filePath, info.subtitleTracks, info.duration) : null,
            info.undetectedAudio > 0 ? detectAudioLanguages(filePath, info.audioTracks, info.duration, waiting ? "auto" : "cpu") : null,
          ]).catch(() => {})
          if (undetected && waiting) {
            // Listening to the audio takes ~20-40 s the first time for a file.
            await Promise.race([detect(), new Promise((done) => setTimeout(done, 75000))])
            info = await probeTracks(filePath)
          } else if (undetected) {
            // In the background, a little later: the player is starting on this file now.
            setTimeout(detect, 20000)
          }
          sendJson(res, 200, info)
          // Fire-and-forget: warm the subtitle cache so picking a track later is
          // instant instead of waiting on a full MKV demux. That is a read of the
          // WHOLE file next to the one playing it; a player that gets the text
          // subtitles from its own read of the file (the TV app) asks to skip it.
          // The TV app only reads subtitles itself from Matroska/WebM: for any other
          // container they come from here, so those are warmed even when it asks to skip.
          if (url.searchParams.get("prewarm") !== "0" || !/\.(mkv|webm)$/i.test(filePath)) {
            prewarmSubtitles(filePath, info.subtitleTracks.filter((track) => track.format !== "pgs")).catch(() => {})
          }
          startPgsExtraction(filePath, info.subtitleTracks.filter((track) => track.format === "pgs").map((track) => track.index))
        } catch (err) {
          sendJson(res, 500, { audioTracks: [], subtitleTracks: [], chapters: [], duration: 0, error: String(err) })
        }
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(SUBTITLE_PGS_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(SUBTITLE_PGS_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        const streamParam = url.searchParams.get("stream")
        if (!filePath || streamParam === null || Number.isNaN(Number(streamParam))) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        await servePgs(res, filePath, Number(streamParam), Math.max(0, Number(url.searchParams.get("offset")) || 0))
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(SUBTITLE_RAW_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(SUBTITLE_RAW_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        const streamParam = url.searchParams.get("stream")
        if (!filePath || streamParam === null || Number.isNaN(Number(streamParam))) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        const start = Number(url.searchParams.get("start"))
        const end = Number(url.searchParams.get("end"))
        const window = url.searchParams.has("start") && Number.isFinite(start) && Number.isFinite(end) && end > start
          ? { start: Math.max(0, start), end }
          : null
        await serveSubtitleRaw(res, filePath, Number(streamParam), window, url.searchParams.get("parts") === "1")
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(SUBTITLE_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(SUBTITLE_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        const streamParam = url.searchParams.get("stream")
        if (!filePath || streamParam === null || Number.isNaN(Number(streamParam))) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        await serveSubtitle(res, filePath, Number(streamParam))
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(FONT_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(FONT_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        if (filePath && url.searchParams.get("families") === "1") {
          try {
            const families = await embeddedFontFamilies(filePath)
            res.statusCode = 200
            res.setHeader("Content-Type", "application/json")
            res.setHeader("Cache-Control", "no-store")
            res.end(JSON.stringify(families))
          } catch (err) {
            res.statusCode = 500
            res.end(String(err))
          }
          return
        }
        const attachmentParam = url.searchParams.get("attachment")
        const filename = url.searchParams.get("filename") || ""
        if (!filePath || attachmentParam === null || Number.isNaN(Number(attachmentParam))) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        await serveFont(res, filePath, Number(attachmentParam), filename)
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(SUBTITLE_FONT_API_PATH)) return next()
        const url = new URL(req.url, "http://localhost")
        await serveSubtitleFont(res, url.searchParams.get("family") || "", url.searchParams.get("style"))
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(THUMBNAIL_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(THUMBNAIL_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        const rawSeconds = Number(url.searchParams.get("t"))
        if (!filePath || Number.isNaN(rawSeconds) || rawSeconds < 0) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        await serveThumbnail(res, filePath, Math.round(rawSeconds), {
          cachedOnly: url.searchParams.get("cached") === "1",
          lowPriority: url.searchParams.get("low") === "1",
        })
      })

      server.middlewares.use((req, res, next) => {
        if (!req.url || !req.url.startsWith(THUMBNAIL_PREGEN_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(THUMBNAIL_PREGEN_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        const duration = Number(url.searchParams.get("duration"))
        if (!filePath || Number.isNaN(duration) || duration <= 0) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        // Fire-and-forget: the client doesn't wait for the whole file to be
        // warmed, just needs the pass kicked off as early as possible (ideally
        // while the episode is still loading, well ahead of any scrubbing).
        watch(filePath)
        pregenerateThumbnails(filePath, duration).catch(() => {})
        // The player had the file's facts already (asked for from the title's page, which
        // starts nothing): its subtitles are read ahead from here instead.
        if (url.searchParams.get("subtitles") === "1") {
          probeTracks(filePath)
            .then((info) => prewarmSubtitles(filePath, info.subtitleTracks.filter((track) => track.format !== "pgs")))
            .catch(() => {})
        }
        res.statusCode = 202
        res.end()
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(AUDIO_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(AUDIO_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        const trackParam = url.searchParams.get("track")
        if (!filePath || trackParam === null || Number.isNaN(Number(trackParam))) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        const startSeconds = Number(url.searchParams.get("start")) || 0
        watch(filePath, res)
        await streamAudioOnly(res, filePath, Number(trackParam), startSeconds)
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(METRICS_API_PATH) || req.method !== "POST") return next()
        try {
          const body = await readJsonBody(req)
          await mkdir(dirname(METRICS_FILE), { recursive: true })
          await appendFile(METRICS_FILE, JSON.stringify({ at: new Date().toISOString(), ...body }) + "\n")
          res.statusCode = 204
          res.end()
        } catch (err) {
          sendJson(res, 400, { error: String(err) })
        }
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(PROGRESS_API_PATH)) return next()
        await handleProgressRequest(req, res)
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(PREFS_API_PATH)) return next()
        await handlePrefsRequest(req, res)
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(FEATURED_API_PATH)) return next()
        await handleFeaturedRequest(req, res)
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(REMUX_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(REMUX_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        if (!filePath) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        const startSeconds = Math.max(0, Number(url.searchParams.get("start")) || 0)
        const audioParam = url.searchParams.get("audio")
        const audioIndex = audioParam === null || Number.isNaN(Number(audioParam)) ? 0 : Number(audioParam)
        watch(filePath, res)
        await streamRemux(res, filePath, startSeconds, audioIndex, {
          quality: url.searchParams.get("quality") ?? "",
          av1: url.searchParams.get("av1") === "1",
          exact: url.searchParams.get("exact") === "1",
        })
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(MKV_LAYOUT_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const filePath = resolveLibraryPath(baseDir, url.pathname.slice(MKV_LAYOUT_API_PREFIX.length))
        if (!filePath || !/\.(mkv|webm)$/i.test(filePath)) {
          sendJson(res, 400, { error: "Invalid path" })
          return
        }
        try {
          const layout = await cachedMatroskaLayout(filePath)
          sendJson(res, 200, {
            layout: layout && {
              size: layout.size,
              videoTrack: layout.videoTrack,
              skips: layout.skips,
              cues: layout.cues,
              cuesPrefix: layout.cuesPrefix && layout.cuesPrefix.toString("base64"),
              remap: layout.remap && {
                cuts: layout.remap.cuts,
                patches: layout.remap.patches.map(([offset, bytes]) => [offset, bytes.toString("base64")]),
                cues: layout.remap.cues,
                cuesPrefix: layout.remap.cuesPrefix && layout.remap.cuesPrefix.toString("base64"),
              },
            },
          })
        } catch (err) {
          sendJson(res, err?.code === "ENOENT" ? 404 : 500, { error: String(err) })
        }
      })

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(VIDEO_API_PREFIX)) return next()
        const url = new URL(req.url, "http://localhost")
        const encodedRelPath = url.pathname.slice(VIDEO_API_PREFIX.length)
        const filePath = resolveLibraryPath(baseDir, encodedRelPath)
        if (!filePath) {
          res.statusCode = 400
          res.end("Invalid path")
          return
        }
        watch(filePath, res)
        if (url.searchParams.has("fast") && (await streamFastMp4(req, res, filePath).catch(() => false))) return
        if (url.searchParams.has("lean") && (await streamLean(req, res, filePath).catch(() => false))) return
        if (!res.headersSent) streamVideo(req, res, filePath)
      })
    },
  }
}
