// What the TV app's native player can skip in a Matroska file, worked out on the PC.
//
// The app's SkipUnusedDataSource (android/…/SkipUnusedDataSource.kt) needs, per
// file: the big elements before the first cluster it can hand over as zeros (the
// subtitles' fonts in Attachments, Voids, Tags), and the Cues rewritten to the video
// track's cue points only. Working that out on the TV box meant a head scan (several
// round trips), downloading the whole index (8 MB on a Blu-ray rip) and parsing its
// ~2 million elements: ~5.5 s before the first frame on the box. Here it is a few
// local reads and ~0.1 s; the app gets the result (a few KB) and checks it against
// the file with one 16-byte read.
//
// Same rules as the Kotlin scan: a file that doesn't parse as expected gets no layout
// (the app then reads it as it is).
import { open, stat } from "node:fs/promises"

const ID_EBML = 0x1a45dfa3
const ID_SEGMENT = 0x18538067
const ID_SEEKHEAD = 0x114d9b74
const ID_SEEK = 0x4dbb
const ID_SEEKID = 0x53ab
const ID_SEEKPOSITION = 0x53ac
const ID_TRACKS = 0x1654ae6b
const ID_TRACKENTRY = 0xae
const ID_TRACKNUMBER = 0xd7
const ID_TRACKTYPE = 0x83
const ID_CLUSTER = 0x1f43b675
const ID_CUES = 0x1c53bb6b
const ID_CUEPOINT = 0xbb
const ID_CUETRACKPOSITIONS = 0xb7
const ID_CUETRACK = 0xf7
const ID_CUECLUSTERPOSITION = 0xf1
const ID_CUECODECSTATE = 0xea
const SKIPPABLE = new Set([0x1941a469 /* Attachments */, 0xec /* Void */, 0x1254c367 /* Tags */])

const HEAD_BYTES = 256 * 1024
const MIN_SKIP_BYTES = 1 << 20
const MIN_CUES_BYTES = 256 * 1024
const MAX_CUES_BYTES = 48 * 1024 * 1024
const MAX_ELEMENTS = 64
const MAX_HEADER_ELEMENT = 4 * 1024 * 1024
const UNKNOWN = -2

/** A Matroska variable-length integer at `at`: { value, next }, or null past the data. */
function vint(bytes, at, keepMarker) {
  if (at >= bytes.length) return null
  const first = bytes[at]
  let length = 1
  let mask = 0x80
  while (length <= 8 && (first & mask) === 0) {
    length++
    mask >>= 1
  }
  if (length > 8 || at + length > bytes.length) return null
  let value = keepMarker ? first : first & (mask - 1)
  let allOnes = (first & (mask - 1)) === mask - 1
  for (let i = 1; i < length; i++) {
    const b = bytes[at + i]
    if (b !== 0xff) allOnes = false
    value = value * 256 + b
  }
  return { value: !keepMarker && allOnes ? UNKNOWN : value, next: at + length }
}

/** The element header at `at`: { id, size (-1 unknown), dataStart }, or null. */
function header(bytes, at) {
  const id = vint(bytes, at, true)
  if (!id) return null
  const size = vint(bytes, id.next, false)
  if (!size) return null
  return { id: id.value, size: size.value === UNKNOWN ? -1 : size.value, dataStart: size.next }
}

function* children(bytes, start, end) {
  let at = start
  while (at < end) {
    const h = header(bytes, at)
    if (!h || h.size < 0 || h.dataStart + h.size > end) return
    yield { ...h, start: at }
    at = h.dataStart + h.size
  }
}

function uint(bytes, start, size) {
  let value = 0
  for (let i = start; i < start + size; i++) value = value * 256 + bytes[i]
  return value
}

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  return buffer.subarray(0, bytesRead)
}

/**
 * The Cues element keeping only `videoTrack`'s cue points, then a Void header over
 * the rest (its body: the zeros the app serves after these bytes). null when that
 * can't be done safely.
 */
export function rewriteCues(original, videoTrack, shift = null) {
  const h = header(original, 0)
  if (!h || h.id !== ID_CUES || h.size < 0 || h.dataStart + h.size !== original.length) return null
  const parts = [original.subarray(0, h.dataStart)]
  let kept = 0
  let length = h.dataStart
  for (const point of children(original, h.dataStart, original.length)) {
    if (point.id !== ID_CUEPOINT) continue
    let has = false
    for (const positions of children(original, point.dataStart, point.dataStart + point.size)) {
      if (positions.id !== ID_CUETRACKPOSITIONS) continue
      for (const field of children(original, positions.dataStart, positions.dataStart + positions.size)) {
        if (field.id === ID_CUETRACK && uint(original, field.dataStart, field.size) === videoTrack) has = true
      }
    }
    if (!has) continue
    const element = original.subarray(point.start, point.dataStart + point.size)
    parts.push(shift ? shiftCuePoint(element, shift) : element)
    length += element.length
    kept++
  }
  if (kept === 0) return null
  const voidLength = original.length - length
  if (voidLength < 9) return null
  // Void, 8-byte size: 0x01 marker then 7 bytes.
  const voidHeader = Buffer.alloc(9)
  voidHeader[0] = 0xec
  voidHeader[1] = 0x01
  let body = voidLength - 9
  for (let i = 8; i >= 2; i--) {
    voidHeader[i] = body % 256
    body = Math.floor(body / 256)
  }
  parts.push(voidHeader)
  return Buffer.concat(parts)
}

/** A copy of a CuePoint with its positions moved by `shift` (same widths). */
function shiftCuePoint(element, shift) {
  const out = Buffer.from(element)
  const point = header(out, 0)
  for (const positions of children(out, point.dataStart, out.length)) {
    if (positions.id !== ID_CUETRACKPOSITIONS) continue
    for (const field of children(out, positions.dataStart, positions.dataStart + positions.size)) {
      if (field.id !== ID_CUECLUSTERPOSITION && field.id !== ID_CUECODECSTATE) continue
      const value = uint(out, field.dataStart, field.size)
      if (field.id === ID_CUECODECSTATE && value === 0) continue
      writeUint(out, field.dataStart, field.size, shift(value))
    }
  }
  return out
}

/** The whole Cues element with every cue point's positions moved; null if it doesn't parse. */
function shiftAllCues(original, shift) {
  const h = header(original, 0)
  if (!h || h.id !== ID_CUES || h.size < 0 || h.dataStart + h.size !== original.length) return null
  const out = Buffer.from(original)
  let end = h.dataStart
  for (const point of children(original, h.dataStart, original.length)) {
    if (point.id === ID_CUEPOINT) {
      shiftCuePoint(original.subarray(point.start, point.dataStart + point.size), shift).copy(out, point.start)
    }
    end = point.dataStart + point.size
  }
  return end === original.length ? out : null
}

function writeUint(bytes, start, size, value) {
  for (let i = start + size - 1; i >= start; i--) {
    bytes[i] = value % 256
    value = Math.floor(value / 256)
  }
}

/** The Seek entries' positions in a SeekHead body: [{ seekId, value, at, size }]. */
function seekEntries(bytes, start, end, offset) {
  const entries = []
  for (const seek of children(bytes, start, end)) {
    if (seek.id !== ID_SEEK) continue
    let seekId = -1
    let position = null
    for (const field of children(bytes, seek.dataStart, seek.dataStart + seek.size)) {
      if (field.id === ID_SEEKID) seekId = uint(bytes, field.dataStart, field.size)
      if (field.id === ID_SEEKPOSITION) position = field
    }
    if (seekId < 0 || !position) continue
    entries.push({ seekId, value: uint(bytes, position.dataStart, position.size), at: offset + position.dataStart, size: position.size })
  }
  return entries
}

/** `value` as a `width`-byte Matroska size (marker included); null when it doesn't fit. */
function sizeBytes(value, width) {
  if (value < 0 || value >= 2 ** (7 * width) - 1) return null
  const out = Buffer.alloc(width)
  writeUint(out, 0, width, value)
  out[0] |= 0x80 >> (width - 1)
  return out
}

/**
 * The file's layout: { size, videoTrack, skips: [[first, last]…], cues: [first, last]
 * | null, cuesPrefix: Buffer | null, remap }, or null when it isn't a Matroska file
 * this applies to.
 *
 * `remap` ({ cuts, patches: [[offset, Buffer]…], cues, cuesPrefix }, or null) takes the
 * skipped elements out of the stream altogether: the app serves the file without the
 * `cuts` (whole elements, header included), with `patches` laid over the original
 * bytes (the Segment's size, every SeekHead position) and the Cues element (`cues`)
 * served from `cuesPrefix` (cluster positions moved; zeros after it when shorter:
 * the rewritten big index's Void) — so the extractor doesn't walk
 * through ~100 MB of zeros either. Positions everywhere stay the original file's.
 */
export async function matroskaLayout(filePath) {
  const handle = await open(filePath, "r")
  try {
    const { size: fileSize } = await handle.stat()
    const head = await readAt(handle, 0, HEAD_BYTES)
    const ebml = header(head, 0)
    if (!ebml || ebml.id !== ID_EBML || ebml.size < 0) return null
    const segmentAt = ebml.dataStart + ebml.size
    const segment = header(head, segmentAt)
    if (!segment || segment.id !== ID_SEGMENT) return null
    const segmentData = segment.dataStart
    let at = segmentData
    const skips = []
    const cutElements = []
    const seeks = []
    let seekHeadsComplete = true
    let videoTrack = -1
    for (let i = 0; i < MAX_ELEMENTS; i++) {
      const bytes = at + 16 <= head.length ? head.subarray(at, at + 16) : await readAt(handle, at, 16)
      const h = header(bytes, 0)
      if (!h || h.size < 0) break
      const dataStart = at + h.dataStart
      if (h.id === ID_CLUSTER) break
      // Unlike the app's own scan, elements past the first read are read on their own
      // (local reads here): Tracks with big codec headers, for one.
      const body = async () =>
        dataStart + h.size <= head.length
          ? { bytes: head, start: dataStart, offset: 0 }
          : h.size <= MAX_HEADER_ELEMENT
            ? { bytes: await readAt(handle, dataStart, h.size), start: 0, offset: dataStart }
            : null
      if (h.id === ID_SEEKHEAD) {
        const b = await body()
        if (b) seeks.push(...seekEntries(b.bytes, b.start, b.start + h.size, b.offset))
        else seekHeadsComplete = false
      } else if (h.id === ID_TRACKS) {
        const b = await body()
        for (const entry of b ? children(b.bytes, b.start, b.start + h.size) : []) {
          if (entry.id !== ID_TRACKENTRY || videoTrack > 0) continue
          let number = -1
          let type = -1
          for (const field of children(b.bytes, entry.dataStart, entry.dataStart + entry.size)) {
            if (field.id === ID_TRACKNUMBER) number = uint(b.bytes, field.dataStart, field.size)
            if (field.id === ID_TRACKTYPE) type = uint(b.bytes, field.dataStart, field.size)
          }
          if (type === 1 && number > 0) videoTrack = number
        }
      } else if (SKIPPABLE.has(h.id) && h.size >= MIN_SKIP_BYTES) {
        skips.push([dataStart, dataStart + h.size - 1])
        cutElements.push([at, dataStart + h.size - 1])
      }
      at = dataStart + h.size
    }
    // A SeekHead can point at another one (usually at the end of the file): its
    // positions need moving too.
    for (const seek of [...seeks]) {
      if (seek.seekId !== ID_SEEKHEAD) continue
      const where = segmentData + seek.value
      const h = header(await readAt(handle, where, 16), 0)
      if (!h || h.id !== ID_SEEKHEAD || h.size < 0 || h.size > 64 * 1024) {
        seekHeadsComplete = false
        continue
      }
      const bytes = await readAt(handle, where, h.dataStart + h.size)
      seeks.push(...seekEntries(bytes, h.dataStart, bytes.length, where))
    }
    const cuesSeek = seeks.find((seek) => seek.seekId === ID_CUES)
    const cuesAt = cuesSeek ? segmentData + cuesSeek.value : -1

    let cues = null
    let original = null
    if (cuesAt > 0 && videoTrack > 0) {
      const h = header(await readAt(handle, cuesAt, 16), 0)
      if (h && h.id === ID_CUES && h.size >= MIN_CUES_BYTES && h.size <= MAX_CUES_BYTES) {
        const total = h.dataStart + h.size
        const bytes = await readAt(handle, cuesAt, total)
        if (bytes.length === total && rewriteCues(bytes, videoTrack)) {
          cues = [cuesAt, cuesAt + total - 1]
          original = bytes
        }
      }
    }
    if (skips.length === 0 && !cues) return null
    const cuesPrefix = cues ? rewriteCues(original, videoTrack) : null

    // Any Cues (not only the big ones rewritten above) must come with moved positions.
    let anyCues = null
    if (cuesAt > 0) {
      const h = header(await readAt(handle, cuesAt, 16), 0)
      if (h && h.id === ID_CUES && h.size >= 0 && h.size <= MAX_CUES_BYTES) {
        const total = h.dataStart + h.size
        const bytes = cues ? original : await readAt(handle, cuesAt, total)
        if (bytes.length === total) anyCues = { range: [cuesAt, cuesAt + total - 1], bytes }
      }
    }
    const lastCut = cutElements.length > 0 ? cutElements[cutElements.length - 1][1] : -1
    let remap = null
    if (cutElements.length > 0 && seekHeadsComplete && (cuesAt < 0 || (anyCues && cuesAt > lastCut))) {
      // Where an original position lands once the cuts are gone (one inside a cut: where
      // it was, i.e. the element after it).
      const virtual = (position) => {
        let removed = 0
        for (const [first, last] of cutElements) {
          if (position > last) removed += last - first + 1
          else if (position >= first) return first - removed
        }
        return position - removed
      }
      const shift = (relative) => virtual(segmentData + relative) - segmentData
      const patches = []
      let fits = true
      if (segment.size >= 0) {
        const removed = cutElements.reduce((sum, [first, last]) => sum + last - first + 1, 0)
        const sizeAt = segmentAt + 4
        const bytes = sizeBytes(segment.size - removed, segment.dataStart - sizeAt)
        if (bytes) patches.push([sizeAt, bytes])
        else fits = false
      }
      for (const seek of seeks) {
        const moved = shift(seek.value)
        if (moved === seek.value) continue
        const bytes = Buffer.alloc(seek.size)
        writeUint(bytes, 0, seek.size, moved)
        patches.push([seek.at, bytes])
      }
      // Patches must not land in what's cut (they're read from the original bytes).
      if (patches.some(([offset]) => cutElements.some(([first, last]) => offset >= first && offset <= last))) fits = false
      // The big index: its video cue points only (as without the remap); a small one:
      // all of it.
      const movedCues = cues ? rewriteCues(original, videoTrack, shift) : anyCues ? shiftAllCues(anyCues.bytes, shift) : null
      if (anyCues && !movedCues) fits = false
      if (fits) {
        remap = {
          cuts: cutElements,
          patches: patches.sort((a, b) => a[0] - b[0]),
          cues: anyCues ? anyCues.range : null,
          cuesPrefix: movedCues,
        }
      }
    }
    return { size: fileSize, videoTrack, skips, cues, cuesPrefix, remap }
  } finally {
    await handle.close()
  }
}

const cache = new Map()

/** matroskaLayout, kept per file (path + size + mtime) for the server's lifetime. */
export async function cachedMatroskaLayout(filePath) {
  const { size, mtimeMs } = await stat(filePath)
  const key = `${filePath}\0${size}\0${mtimeMs}`
  if (!cache.has(key)) cache.set(key, matroskaLayout(filePath).catch(() => null))
  return cache.get(key)
}

// ---- Attachments (the subtitles' fonts) ----
// Where each attached file's bytes are, read straight from the Matroska structure: one
// small read per file. ffmpeg's -dump_attachment parses the whole header (every
// attachment, ~100 MB on some anime releases) once per font: 45 fonts took ~16 s, and
// the first subtitle line waited for them.

const ID_ATTACHMENTS = 0x1941a469
const ID_ATTACHEDFILE = 0x61a7
const ID_FILENAME = 0x466e
const ID_FILEMIMETYPE = 0x4660
const ID_FILEDATA = 0x465c
const ATTACHED_FILE_HEAD = 4096

/**
 * The file's attachments in order (the order ffmpeg numbers its attachment streams):
 * [{ index, filename, mimetype, start, size }], `start`/`size` locating the file's
 * bytes. [] when there are none; null when the file can't be read this way.
 */
export async function matroskaAttachments(filePath) {
  const handle = await open(filePath, "r")
  try {
    const head = await readAt(handle, 0, 64 * 1024)
    const ebml = header(head, 0)
    if (!ebml || ebml.id !== ID_EBML || ebml.size < 0) return null
    const segment = header(head, ebml.dataStart + ebml.size)
    if (!segment || segment.id !== ID_SEGMENT) return null
    let at = segment.dataStart
    for (let i = 0; i < MAX_ELEMENTS; i++) {
      const h = header(await readAt(handle, at, 16), 0)
      if (!h || h.size < 0 || h.id === ID_CLUSTER) return []
      const dataStart = at + h.dataStart
      if (h.id === ID_ATTACHMENTS) return await attachedFiles(handle, dataStart, dataStart + h.size)
      at = dataStart + h.size
    }
    return []
  } finally {
    await handle.close()
  }
}

async function attachedFiles(handle, start, end) {
  const files = []
  let at = start
  while (at < end) {
    const bytes = await readAt(handle, at, Math.min(ATTACHED_FILE_HEAD, end - at))
    const h = header(bytes, 0)
    if (!h || h.size < 0) return null
    if (h.id === ID_ATTACHEDFILE) {
      const file = { index: files.length, filename: "", mimetype: "", start: -1, size: 0 }
      // Children in the first read, up to FileData (only its header needs to be there).
      let child = h.dataStart
      const elementEnd = at + h.dataStart + h.size
      while (at + child < elementEnd && child < bytes.length) {
        const c = header(bytes, child)
        if (!c || c.size < 0) break
        if (c.id === ID_FILEDATA) {
          file.start = at + c.dataStart
          file.size = c.size
        } else if (c.dataStart + c.size <= bytes.length) {
          if (c.id === ID_FILENAME) file.filename = bytes.toString("utf8", c.dataStart, c.dataStart + c.size)
          if (c.id === ID_FILEMIMETYPE) file.mimetype = bytes.toString("utf8", c.dataStart, c.dataStart + c.size)
        }
        child = c.dataStart + c.size
      }
      if (file.start < 0) return null
      files.push(file)
    }
    at += h.dataStart + h.size
  }
  return files
}

const attachmentsCache = new Map()

/** matroskaAttachments, kept per file (path + size + mtime). */
export async function cachedMatroskaAttachments(filePath) {
  const { size, mtimeMs } = await stat(filePath)
  const key = `${filePath}\0${size}\0${mtimeMs}`
  if (!attachmentsCache.has(key)) attachmentsCache.set(key, matroskaAttachments(filePath).catch(() => null))
  return attachmentsCache.get(key)
}

/** `size` bytes of the file from `start`. */
export async function readFileRange(filePath, start, size) {
  const handle = await open(filePath, "r")
  try {
    return await readAt(handle, start, size)
  } finally {
    await handle.close()
  }
}

/**
 * Just enough of a font for its "name" table: its table directory and that table,
 * as a small font-shaped buffer (the name table moved right after the directory).
 * Reads a few KB instead of the whole font.
 */
export async function fontNameTableBytes(filePath, start, size) {
  const head = await readFileRange(filePath, start, Math.min(size, 64 * 1024))
  let base = 0
  if (head.toString("latin1", 0, 4) === "ttcf") base = head.readUInt32BE(12)
  if (base + 12 > head.length) return head
  const numTables = head.readUInt16BE(base + 4)
  const directoryEnd = base + 12 + numTables * 16
  if (directoryEnd > head.length) return head
  for (let i = 0; i < numTables; i++) {
    const record = base + 12 + i * 16
    if (head.toString("latin1", record, record + 4) !== "name") continue
    const offset = head.readUInt32BE(record + 8)
    const length = head.readUInt32BE(record + 12)
    if (offset + length <= head.length) return head
    if (offset + length > size) return head
    const table = await readFileRange(filePath, start + offset, length)
    const out = Buffer.concat([head.subarray(0, directoryEnd), table])
    out.writeUInt32BE(directoryEnd, record + 8)
    return out
  }
  return head
}
