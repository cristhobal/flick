// A sample of each text subtitle track's lines, read straight from a Matroska file.
//
// Why not ffmpeg: asked for subtitles from the middle of a file, its Matroska demuxer
// seeks back to where every subtitle stream can start (often the very beginning) and
// then reads everything in between — 40 s for one 90 s window of a 9 GB movie. But
// muxers index each subtitle line in the Cues (CueTrack + cluster + position in it),
// so N lines spread over the file are N small reads, whatever the file's size.
import { open } from "node:fs/promises"
import { inflateSync } from "node:zlib"

const ID = {
  EBML: 0x1a45dfa3, SEGMENT: 0x18538067, SEEKHEAD: 0x114d9b74, SEEK: 0x4dbb, SEEKID: 0x53ab, SEEKPOS: 0x53ac,
  TRACKS: 0x1654ae6b, TRACKENTRY: 0xae, TRACKNUMBER: 0xd7, TRACKTYPE: 0x83, CODECID: 0x86,
  CONTENTENCODINGS: 0x6d80, CONTENTENCODING: 0x6240, CONTENTCOMPRESSION: 0x5034, COMPALGO: 0x4254, COMPSETTINGS: 0x4255,
  CLUSTER: 0x1f43b675, CUES: 0x1c53bb6b, CUEPOINT: 0xbb, CUETRACKPOSITIONS: 0xb7, CUETRACK: 0xf7,
  CUECLUSTERPOSITION: 0xf1, CUERELATIVEPOSITION: 0xf0, SIMPLEBLOCK: 0xa3, BLOCKGROUP: 0xa0, BLOCK: 0xa1,
}
const SUBTITLE_TYPE = 17
const MAX_CUES_BYTES = 64 * 1024 * 1024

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
  for (let i = 1; i < length; i++) value = value * 256 + bytes[at + i]
  return { value, next: at + length }
}

function header(bytes, at) {
  const id = vint(bytes, at, true)
  if (!id) return null
  const size = vint(bytes, id.next, false)
  if (!size) return null
  return { id: id.value, size: size.value, data: size.next }
}

function* children(bytes, start, end) {
  let at = start
  while (at < end) {
    const h = header(bytes, at)
    if (!h || h.data + h.size > end) return
    yield h
    at = h.data + h.size
  }
}

const uint = (bytes, h) => {
  let value = 0
  for (let i = h.data; i < h.data + h.size; i++) value = value * 256 + bytes[i]
  return value
}

// ASS lines in Matroska: "ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text".
function lineText(payload, codec) {
  const text = payload.toString("utf8")
  return /ASS|SSA/i.test(codec) ? text.split(",").slice(8).join(",") : text
}

/**
 * Map of track ORDER among all tracks (= ffprobe stream index) → sampled text, for the
 * text subtitle tracks. `perTrack` lines each, spread evenly over the file. null when
 * the file doesn't have what this needs (then the caller falls back to ffmpeg).
 */
export async function sampleMatroskaSubtitles(filePath, perTrack = 60, onlyOrders = null) {
  const handle = await open(filePath, "r")
  const read = async (position, length) => {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, position)
    return buffer.subarray(0, bytesRead)
  }
  try {
    const head = await read(0, 2 * 1024 * 1024)
    const ebml = header(head, 0)
    if (!ebml || ebml.id !== ID.EBML) return null
    const segment = header(head, ebml.data + ebml.size)
    if (!segment || segment.id !== ID.SEGMENT) return null
    const base = segment.data

    // Tracks and the Cues position, from the elements before the first cluster.
    let cuesAt = null
    let tracksBytes = null
    let at = base
    for (let guard = 0; guard < 64 && at < head.length; guard++) {
      const h = header(head, at)
      if (!h || h.id === ID.CLUSTER) break
      if (h.id === ID.SEEKHEAD && h.data + h.size <= head.length) {
        for (const seek of children(head, h.data, h.data + h.size)) {
          if (seek.id !== ID.SEEK) continue
          let id = 0
          let position = 0
          for (const field of children(head, seek.data, seek.data + seek.size)) {
            if (field.id === ID.SEEKID) id = uint(head, field)
            if (field.id === ID.SEEKPOS) position = uint(head, field)
          }
          if (id === ID.CUES) cuesAt = base + position
          if (id === ID.TRACKS && !tracksBytes) {
            const th = header(await read(base + position, 16), 0)
            if (th && th.id === ID.TRACKS) tracksBytes = await read(base + position, th.data + th.size)
          }
        }
      }
      if (h.id === ID.TRACKS && h.data + h.size <= head.length) tracksBytes = head.subarray(at, h.data + h.size)
      at = h.data + h.size
    }
    if (!tracksBytes || cuesAt == null) return null

    const tracks = new Map() // track number → { order, codec, strip, zlib }
    const th = header(tracksBytes, 0)
    let order = 0
    for (const entry of children(tracksBytes, th.data, th.data + th.size)) {
      if (entry.id !== ID.TRACKENTRY) continue
      const info = { order: order++, number: 0, type: 0, codec: "", strip: null, zlib: false }
      for (const field of children(tracksBytes, entry.data, entry.data + entry.size)) {
        if (field.id === ID.TRACKNUMBER) info.number = uint(tracksBytes, field)
        if (field.id === ID.TRACKTYPE) info.type = uint(tracksBytes, field)
        if (field.id === ID.CODECID) info.codec = tracksBytes.subarray(field.data, field.data + field.size).toString("latin1")
        if (field.id === ID.CONTENTENCODINGS) {
          for (const enc of children(tracksBytes, field.data, field.data + field.size)) {
            for (const part of children(tracksBytes, enc.data, enc.data + enc.size)) {
              if (part.id !== ID.CONTENTCOMPRESSION) continue
              let algo = 0
              let settings = null
              for (const c of children(tracksBytes, part.data, part.data + part.size)) {
                if (c.id === ID.COMPALGO) algo = uint(tracksBytes, c)
                if (c.id === ID.COMPSETTINGS) settings = Buffer.from(tracksBytes.subarray(c.data, c.data + c.size))
              }
              if (algo === 0) info.zlib = true
              else if (algo === 3) info.strip = settings
              else info.unsupported = true
            }
          }
        }
      }
      if (info.type === SUBTITLE_TYPE && /^S_TEXT\//.test(info.codec) && !info.unsupported &&
        (!onlyOrders || onlyOrders.includes(info.order))) tracks.set(info.number, info)
    }
    if (tracks.size === 0) return new Map()

    const ch = header(await read(cuesAt, 16), 0)
    if (!ch || ch.id !== ID.CUES || ch.size > MAX_CUES_BYTES) return null
    const cues = await read(cuesAt, ch.data + ch.size)
    const points = new Map([...tracks.keys()].map((number) => [number, []]))
    for (const point of children(cues, ch.data, ch.data + ch.size)) {
      if (point.id !== ID.CUEPOINT) continue
      for (const pos of children(cues, point.data, point.data + point.size)) {
        if (pos.id !== ID.CUETRACKPOSITIONS) continue
        let track = 0
        let cluster = -1
        let relative = -1
        for (const f of children(cues, pos.data, pos.data + pos.size)) {
          if (f.id === ID.CUETRACK) track = uint(cues, f)
          if (f.id === ID.CUECLUSTERPOSITION) cluster = uint(cues, f)
          if (f.id === ID.CUERELATIVEPOSITION) relative = uint(cues, f)
        }
        if (points.has(track) && cluster >= 0 && relative >= 0) points.get(track).push(base + cluster + relative)
      }
    }

    // One small read per line; the block sits right after the cluster's header (5-12
    // bytes), so read from where it can start and find it.
    const readLine = async (number, clusterPlusRelative) => {
      const track = tracks.get(number)
      const bytes = await read(clusterPlusRelative + 4, 8 * 1024)
      for (let skip = 1; skip <= 8; skip++) {
        let block = header(bytes, skip)
        if (!block) continue
        if (block.id === ID.BLOCKGROUP) {
          const inner = [...children(bytes, block.data, Math.min(bytes.length, block.data + block.size))].find((c) => c.id === ID.BLOCK)
          if (!inner) continue
          block = inner
        } else if (block.id !== ID.SIMPLEBLOCK) continue
        const num = vint(bytes, block.data, false)
        if (!num || num.value !== number) continue
        const end = Math.min(bytes.length, block.data + block.size)
        let payload = bytes.subarray(num.next + 3, end)
        try {
          if (track.zlib) payload = inflateSync(payload)
          if (track.strip) payload = Buffer.concat([track.strip, payload])
        } catch {
          return ""
        }
        return lineText(payload, track.codec)
      }
      return ""
    }

    const result = new Map()
    for (const [number, positions] of points) {
      const step = Math.max(1, positions.length / perTrack)
      const chosen = []
      for (let i = 0; i < positions.length && chosen.length < perTrack; i += step) chosen.push(positions[Math.floor(i)])
      const lines = []
      for (let i = 0; i < chosen.length; i += 8) {
        lines.push(...(await Promise.all(chosen.slice(i, i + 8).map((position) => readLine(number, position).catch(() => "")))))
      }
      result.set(tracks.get(number).order, lines.filter(Boolean).join("\n"))
    }
    return result
  } finally {
    await handle.close()
  }
}
