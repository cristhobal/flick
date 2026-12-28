// A Matroska file without the subtitles' fonts it carries before the film: 130 MB of
// them in some anime releases, which a browser (and ffmpeg, every time it opens the file)
// reads whole before reaching the first picture: 3.3 s from a hard drive, and far longer
// from outside home. The original isn't touched: this only decides which of its bytes
// to send, with the few that say where things are corrected (matroska-layout.mjs).
import { open } from "node:fs/promises"
import { cachedMatroskaLayout } from "./matroska-layout.mjs"

/** Less than this is read sooner than it's avoided. */
const WORTH_IT_BYTES = 4 * 1024 * 1024
const READ_BYTES = 1024 * 1024

/** The pieces of the lean file, one after another: bytes of the original or our own. */
export function leanPieces({ size, remap }) {
  const changes = [
    ...remap.cuts.map(([first, last]) => ({ from: first, to: last + 1, bytes: null })),
    ...remap.patches.map(([at, bytes]) => ({ from: at, to: at + bytes.length, bytes })),
  ]
  if (remap.cues) {
    const [first, last] = remap.cues
    // Shorter than the original index: the rest is the inside of a Void.
    const bytes = Buffer.alloc(last + 1 - first)
    remap.cuesPrefix.copy(bytes)
    changes.push({ from: first, to: last + 1, bytes })
  }
  changes.sort((a, b) => a.from - b.from)
  const pieces = []
  let at = 0
  let next = 0
  const add = (piece) => {
    if (piece.length === 0) return
    pieces.push({ at, ...piece })
    at += piece.length
  }
  for (const change of changes) {
    if (change.from < next) return null // they overlap: not a file to play with
    add({ from: next, length: change.from - next })
    if (change.bytes) add({ bytes: change.bytes, length: change.bytes.length })
    next = change.to
  }
  add({ from: next, length: size - next })
  return { size: at, pieces }
}

const films = new WeakMap()

/** The lean version of a file, or null when it has nothing (much) to leave out. */
export async function leanMatroska(filePath) {
  if (!/\.(mkv|webm)$/i.test(filePath)) return null
  const layout = await cachedMatroskaLayout(filePath)
  if (!layout?.remap) return null
  if (!films.has(layout)) {
    const cut = layout.remap.cuts.reduce((sum, [first, last]) => sum + last + 1 - first, 0)
    const lean = cut >= WORTH_IT_BYTES ? leanPieces(layout) : null
    films.set(layout, lean && { path: filePath, ...lean })
  }
  return films.get(layout)
}

/** Bytes `start` to `end` (both included) of the lean file. */
export async function* readLean(film, start, end) {
  const handle = await open(film.path, "r")
  try {
    for (const piece of film.pieces) {
      const last = Math.min(end + 1, piece.at + piece.length)
      for (let at = Math.max(start, piece.at); at < last; ) {
        const inside = at - piece.at
        if (piece.bytes) {
          yield piece.bytes.subarray(inside, last - piece.at)
          break
        }
        const wanted = Math.min(READ_BYTES, last - at)
        const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(wanted), 0, wanted, piece.from + inside)
        if (bytesRead === 0) return
        yield buffer.subarray(0, bytesRead)
        at += bytesRead
      }
    }
  } finally {
    await handle.close()
  }
}
