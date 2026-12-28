// An MP4 the TV app's player can start at once, worked out on the PC.
//
// An MP4 keeps where every single frame is in one table (moov), most of the time at the
// end of the file: 12 MB and over a million entries for a film. ExoPlayer downloads and
// goes through all of it before the first picture: 5-6 s on the box, every time.
//
// This serves the same film as a fragmented MP4: a small header, an index of its
// keyframes (sidx) and, before each few seconds of film, the table of just those frames
// (moof). The picture and sound are the file's own bytes, read from it as they are asked
// for: nothing is converted or written, the file on disk isn't touched.
//
// A file that isn't exactly as expected gets null: it is then served as it is.
import { open, stat } from "node:fs/promises"

/** Below this the table is quick to read as it is. */
const MIN_MOOV_BYTES = 768 * 1024
const MAX_MOOV_BYTES = 128 * 1024 * 1024
const FRAGMENT_SECONDS = 4
const MAX_BOXES = 64
const READ_CHUNK = 1024 * 1024

const u32 = (bytes, at) => bytes.readUInt32BE(at)
const u64 = (bytes, at) => bytes.readUInt32BE(at) * 4294967296 + bytes.readUInt32BE(at + 4)
const put64 = (bytes, value, at) => {
  bytes.writeUInt32BE(Math.floor(value / 4294967296), at)
  bytes.writeUInt32BE(value % 4294967296, at + 4)
}

/** The boxes in `bytes`: type, content and the whole box. Throws when they don't add up. */
function boxesIn(bytes) {
  const found = []
  let at = 0
  while (at + 8 <= bytes.length) {
    let size = u32(bytes, at)
    let head = 8
    if (size === 1) {
      size = u64(bytes, at + 8)
      head = 16
    } else if (size === 0) size = bytes.length - at
    if (size < head || at + size > bytes.length) throw new Error("broken box")
    found.push({ type: bytes.toString("latin1", at + 4, at + 8), body: bytes.subarray(at + head, at + size), whole: bytes.subarray(at, at + size) })
    at += size
  }
  return found
}
const inside = (bytes, type) => boxesIn(bytes).find((box) => box.type === type)

function box(type, ...parts) {
  const size = parts.reduce((sum, part) => sum + part.length, 8)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(size, 0)
  head.write(type, 4, "latin1")
  return Buffer.concat([head, ...parts], size)
}
const fullBox = (type, version, flags, ...parts) => {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(version * 0x1000000 + flags, 0)
  return box(type, head, ...parts)
}
const words = (...values) => {
  const bytes = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => bytes.writeUInt32BE(value, i * 4))
  return bytes
}

/** Where every sample of a track is, its size and its times. */
function samplesOf(stbl) {
  const table = (type) => inside(stbl, type)?.body
  const stsz = table("stsz")
  const stsc = table("stsc")
  const stts = table("stts")
  const stco = table("stco")
  const co64 = table("co64")
  if (!stsz || !stsc || !stts || !(stco || co64)) return null

  const same = u32(stsz, 4)
  const count = u32(stsz, 8)
  const size = new Uint32Array(count)
  for (let i = 0; i < count; i++) size[i] = same || u32(stsz, 12 + i * 4)

  const chunks = u32(stco ?? co64, 4)
  const chunkAt = (i) => (stco ? u32(stco, 8 + i * 4) : u64(co64, 8 + i * 8))
  const at = new Float64Array(count)
  const groups = u32(stsc, 4)
  let sample = 0
  for (let g = 0; g < groups; g++) {
    const from = u32(stsc, 8 + g * 12) - 1
    const to = g + 1 < groups ? u32(stsc, 8 + (g + 1) * 12) - 1 : chunks
    const perChunk = u32(stsc, 12 + g * 12)
    if (u32(stsc, 16 + g * 12) !== 1) return null // more than one kind of sample
    for (let chunk = from; chunk < to; chunk++) {
      let position = chunkAt(chunk)
      for (let i = 0; i < perChunk && sample < count; i++) {
        at[sample] = position
        position += size[sample++]
      }
    }
  }
  if (sample !== count) return null
  for (let i = 1; i < count; i++) if (at[i] < at[i - 1] + size[i - 1]) return null

  const time = new Float64Array(count + 1)
  let next = 0
  sample = 0
  for (let i = 0, runs = u32(stts, 4); i < runs; i++) {
    const delta = u32(stts, 12 + i * 8)
    for (let n = u32(stts, 8 + i * 8); n > 0 && sample < count; n--) {
      time[sample++] = next
      next += delta
    }
  }
  if (sample !== count) return null
  time[count] = next

  const ctts = table("ctts")
  let shift = null
  if (ctts) {
    shift = new Int32Array(count)
    sample = 0
    for (let i = 0, runs = u32(ctts, 4); i < runs; i++) {
      const value = ctts.readInt32BE(12 + i * 8)
      for (let n = u32(ctts, 8 + i * 8); n > 0 && sample < count; n--) shift[sample++] = value
    }
  }

  const stss = table("stss")
  let key = null
  if (stss) {
    key = new Uint8Array(count)
    for (let i = 0, keys = u32(stss, 4); i < keys; i++) {
      const index = u32(stss, 8 + i * 4) - 1
      if (index < count) key[index] = 1
    }
  }
  return { count, size, at, time, shift, key }
}

/** A track's header without its tables, and its samples apart. */
function trackOf(trak, movieTimescale) {
  const tkhd = inside(trak, "tkhd").body
  const id = u32(tkhd, tkhd[0] === 1 ? 20 : 12)
  const mdia = inside(trak, "mdia").body
  const mdhd = inside(mdia, "mdhd").body
  const timescale = u32(mdhd, mdhd[0] === 1 ? 20 : 12)
  const kind = inside(mdia, "hdlr").body.toString("latin1", 8, 12)
  const minf = inside(mdia, "minf").body
  const stbl = inside(minf, "stbl").body
  const stsd = inside(stbl, "stsd")
  const codec = stsd.body.toString("latin1", 12, 16)
  if (codec === "encv" || codec === "enca") return null
  const samples = samplesOf(stbl)
  if (!samples || !timescale || !movieTimescale) return null

  // The edit list says where the track starts: perhaps a wait (`delay`), then the track
  // from `start` on. The wait goes into the pieces' times; `start` stays, as "from here
  // on, all of it". Anything cleverer is left to the original file.
  let start = 0
  let delay = 0
  let edts = []
  const elst = inside(trak, "edts") && inside(inside(trak, "edts").body, "elst")?.body
  if (elst && u32(elst, 4) > 0) {
    const wide = elst[0] === 1
    const entries = Array.from({ length: u32(elst, 4) }, (_, i) => {
      const at = 8 + i * (wide ? 20 : 12)
      return wide
        ? { length: u64(elst, at), from: u32(elst, at + 8) === 0xffffffff ? -1 : u64(elst, at + 8), rate: u32(elst, at + 16) }
        : { length: u32(elst, at), from: elst.readInt32BE(at + 4), rate: u32(elst, at + 8) }
    })
    if (entries.length > 1 && entries[0].from === -1) delay = Math.round((entries.shift().length / movieTimescale) * timescale)
    if (entries.length !== 1 || entries[0].rate !== 0x10000) return null
    start = entries[0].from
    if (start < 0 || start > 0x7fffffff) return null
    if (start) edts = [box("edts", fullBox("elst", 0, 0, words(1, 0, start, 0x10000)))]
  }

  const none = words(0)
  const emptied = box(
    "stbl", stsd.whole,
    fullBox("stts", 0, 0, none), fullBox("stsc", 0, 0, none), fullBox("stsz", 0, 0, words(0, 0)), fullBox("stco", 0, 0, none)
  )
  const swap = (bytes, type, by) => boxesIn(bytes).map((child) => (child.type === type ? by : child.whole))
  const newMinf = box("minf", ...swap(minf, "stbl", emptied))
  const newMdia = box("mdia", ...swap(mdia, "minf", newMinf))
  const kids = boxesIn(trak).filter((child) => child.type !== "edts").flatMap((child) => (child.type === "mdia" ? [...edts, newMdia] : [child.whole]))
  return { id, kind, codec, timescale, start, delay, header: box("trak", ...kids), ...samples }
}

/** The first of a track's samples at or after `value`, by position or time. */
function firstFrom(values, count, value) {
  let low = 0
  let high = count
  while (low < high) {
    const middle = (low + high) >> 1
    if (values[middle] < value) low = middle + 1
    else high = middle
  }
  return low
}

/** The film's bytes in pieces: each starts where one of its keyframes, or its sound, does. */
function cutsOf(tracks, video) {
  const others = tracks.filter((track) => track !== video && track.kind === "soun" && track.count > 0)
  const seconds = (i) => (video.time[i] + (video.shift?.[i] ?? 0) + video.delay - video.start) / video.timescale
  const cuts = [{ from: 0, time: 0 }]
  for (let i = 1; i < video.count; i++) {
    if (video.key && !video.key[i]) continue
    const time = seconds(i)
    const last = cuts.at(-1)
    if (time - last.time < FRAGMENT_SECONDS) continue
    // Sound recorded before its picture belongs with it: a jump here would start mute.
    let from = video.at[i]
    for (const track of others) {
      const first = firstFrom(track.time, track.count, time * track.timescale + track.start - track.delay)
      if (first < track.count) from = Math.min(from, track.at[first])
    }
    if (from > last.from) cuts.push({ from, time })
  }
  return cuts
}

const TRUN_HEAD = 20
/** What a track has in a piece: its samples, in runs of consecutive bytes. */
function partOf(track, from, to) {
  const first = firstFrom(track.at, track.count, from)
  const end = firstFrom(track.at, track.count, to)
  if (first === end) return null
  let runs = 1
  let steady = true
  const duration = track.time[first + 1] - track.time[first]
  for (let i = first + 1; i < end; i++) {
    if (track.at[i] !== track.at[i - 1] + track.size[i - 1]) runs++
    if (steady && track.time[i + 1] - track.time[i] !== duration) steady = false
  }
  const perSample = 4 + (steady ? 0 : 4) + (track.key ? 4 : 0) + (track.shift ? 4 : 0)
  // traf + tfhd (+ default duration) + tfdt + its runs
  const size = 8 + 16 + (steady ? 4 : 0) + 20 + runs * TRUN_HEAD + (end - first) * perSample
  return { track, first, end, runs, steady, duration, perSample, size }
}

const IS_KEY = 0x02000000
const NOT_KEY = 0x01010000

/** A piece's table (moof) and the header of its bytes (mdat). */
function headOf(piece, sequence) {
  const out = Buffer.alloc(piece.head)
  let at = 0
  const word = (value) => {
    out.writeUInt32BE(value, at)
    at += 4
  }
  const name = (type) => {
    out.write(type, at, "latin1")
    at += 4
  }
  const moof = piece.head - 8
  word(moof); name("moof")
  word(16); name("mfhd"); word(0); word(sequence)
  for (const { track, first, end, steady, duration, perSample, size } of piece.parts) {
    word(size); name("traf")
    word(steady ? 20 : 16); name("tfhd"); word(0x020000 | (steady ? 0x08 : 0)); word(track.id)
    if (steady) word(duration)
    word(20); name("tfdt"); word(0x01000000); put64(out, track.time[first] + track.delay, at); at += 8
    const flags = 0x01 | (steady ? 0 : 0x100) | 0x200 | (track.key ? 0x400 : 0) | (track.shift ? 0x800 : 0)
    for (let i = first; i < end; ) {
      let last = i + 1
      while (last < end && track.at[last] === track.at[last - 1] + track.size[last - 1]) last++
      word(TRUN_HEAD + (last - i) * perSample); name("trun"); word(0x01000000 | flags); word(last - i)
      word(piece.head + (track.at[i] - piece.from))
      for (; i < last; i++) {
        if (!steady) word(track.time[i + 1] - track.time[i])
        word(track.size[i])
        if (track.key) word(track.key[i] ? IS_KEY : NOT_KEY)
        if (track.shift) {
          out.writeInt32BE(track.shift[i], at)
          at += 4
        }
      }
    }
  }
  word(8 + piece.to - piece.from); name("mdat")
  if (at !== piece.head) throw new Error("a piece's table doesn't add up")
  return out
}

/** The film's top-level boxes; only the small ones and the table are read. */
async function topLevel(handle, fileSize) {
  const head = Buffer.alloc(16)
  const found = {}
  let at = 0
  for (let i = 0; i < MAX_BOXES && at + 8 <= fileSize; i++) {
    const { bytesRead } = await handle.read(head, 0, 16, at)
    if (bytesRead < 8) break
    let size = u32(head, 0)
    if (size === 1) size = u64(head, 8)
    else if (size === 0) size = fileSize - at
    if (size < 8 || at + size > fileSize) return null
    const type = head.toString("latin1", 4, 8)
    if (type === "moof" || type === "sidx") return null // already in pieces
    if (type === "ftyp" || type === "moov") {
      if (size > (type === "moov" ? MAX_MOOV_BYTES : 4096)) return null
      if (type === "moov" && size < MIN_MOOV_BYTES) return null
      const bytes = Buffer.alloc(size)
      await handle.read(bytes, 0, size, at)
      found[type] = bytes
    }
    at += size
  }
  return found.ftyp && found.moov ? found : null
}

/**
 * How to serve `filePath` in pieces: its header, and each piece's place in the original
 * and in what is served. Null: serve it as it is.
 */
export async function fastMp4(filePath) {
  const { size: fileSize } = await stat(filePath)
  const handle = await open(filePath, "r")
  let top
  try {
    top = await topLevel(handle, fileSize)
  } finally {
    await handle.close()
  }
  if (!top) return null

  const moov = boxesIn(top.moov)[0].body
  const kids = boxesIn(moov)
  if (kids.some((kid) => kid.type === "mvex")) return null
  const mvhd = kids.find((kid) => kid.type === "mvhd")
  const wide = mvhd.body[0] === 1
  const movieTimescale = u32(mvhd.body, wide ? 20 : 12)
  const movieDuration = wide ? u64(mvhd.body, 24) : u32(mvhd.body, 16)
  const tracks = kids.filter((kid) => kid.type === "trak").map((kid) => trackOf(kid.body, movieTimescale))
  if (tracks.some((track) => !track)) return null
  // The picture: a cover, or a chapter's stills, are video tracks too.
  const video = tracks.filter((track) => track.kind === "vide").sort((a, b) => b.count - a.count)[0]
  if (!video || video.count < 2) return null

  const cuts = cutsOf(tracks, video)
  const pieces = []
  cuts.forEach((cut, i) => {
    const parts = tracks.map((track) => partOf(track, cut.from, cuts[i + 1]?.from ?? Infinity)).filter(Boolean)
    if (!parts.length) return
    const from = Math.min(...parts.map(({ track, first }) => track.at[first]))
    const to = Math.max(...parts.map(({ track, end }) => track.at[end - 1] + track.size[end - 1]))
    pieces.push({ from, to, time: cut.time, parts, head: 8 + 16 + parts.reduce((sum, part) => sum + part.size, 0) + 8 })
  })
  if (pieces.length < 2 || pieces.length > 65535) return null
  if (pieces.some((piece) => piece.to > fileSize || piece.head + piece.to - piece.from > 0x7fffffff)) return null

  const trex = tracks.map((track) => fullBox("trex", 0, 0, words(track.id, 1, 0, 0, 0)))
  const mehd = Buffer.alloc(8)
  put64(mehd, movieDuration, 0)
  const newMoov = box("moov", mvhd.whole, ...tracks.map((track) => track.header), box("mvex", fullBox("mehd", 1, 0, mehd), ...trex))

  const total = (video.time[video.count] + video.delay - video.start) / video.timescale
  const ticks = (seconds) => Math.max(0, Math.round(seconds * video.timescale))
  const index = Buffer.alloc(24 + 4 + pieces.length * 12)
  index.writeUInt32BE(video.id, 0)
  index.writeUInt32BE(video.timescale, 4)
  // Earliest time and distance to the first piece: both 0.
  index.writeUInt16BE(pieces.length, 26)
  pieces.forEach((piece, i) => {
    index.writeUInt32BE(piece.head + piece.to - piece.from, 28 + i * 12)
    index.writeUInt32BE(ticks(pieces[i + 1]?.time ?? total) - ticks(piece.time), 32 + i * 12)
    index.writeUInt32BE(0x90000000, 36 + i * 12) // starts with a keyframe
  })
  const header = Buffer.concat([top.ftyp, newMoov, fullBox("sidx", 1, 0, index)])

  let position = header.length
  for (const piece of pieces) {
    piece.start = position
    position += piece.head + piece.to - piece.from
  }
  return { filePath, header, pieces, size: position }
}

/** The bytes from `start` to `end` (included) of what fastMp4 describes. */
export async function* readFastMp4({ filePath, header, pieces }, start, end) {
  if (start < header.length) yield header.subarray(start, Math.min(header.length, end + 1))
  let index = Math.max(0, firstFrom(pieces.map((piece) => piece.start), pieces.length, start + 1) - 1)
  let handle = null
  try {
    for (; index < pieces.length && pieces[index].start <= end; index++) {
      const piece = pieces[index]
      const from = Math.max(0, start - piece.start)
      const to = Math.min(piece.head + piece.to - piece.from, end + 1 - piece.start)
      if (from < piece.head) yield headOf(piece, index + 1).subarray(from, Math.min(piece.head, to))
      let at = Math.max(from, piece.head)
      handle ??= at < to ? await open(filePath, "r") : null
      while (at < to) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, to - at))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, piece.from + at - piece.head)
        if (!bytesRead) throw new Error("the file is shorter than its table says")
        yield chunk.subarray(0, bytesRead)
        at += bytesRead
      }
    }
  } finally {
    await handle?.close()
  }
}

/** The last ones worked out: a start asks for the same file several times. */
const known = new Map()
const KNOWN = 2

export function cachedFastMp4(filePath, stats) {
  const key = `${filePath} ${stats.size} ${stats.mtimeMs}`
  const answer = known.get(key) ?? fastMp4(filePath).catch(() => null)
  known.delete(key)
  known.set(key, answer)
  if (known.size > KNOWN) known.delete(known.keys().next().value)
  return answer
}
