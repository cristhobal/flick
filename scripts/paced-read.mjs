// Whole passes over a film (its subtitles, the seek bar's pictures), read slowly enough
// for the film being watched not to notice. The library lives on a USB hard drive of some
// 35 MB/s: with a pass taking all of it, a jump in the film waited 7-15 s; with the pass
// held at 20 MB/s, 0.5 s, the same as with the drive to itself.
//
// ffmpeg can hold itself back (-readrate), but it goes by each stream's clock, and with
// subtitles it sleeps out the silence between two lines: 160 MB in 93 s, asked for 60x.
// So the file is read here and handed to it through its input.
import { open } from "node:fs/promises"
import { extname } from "node:path"

export const BACKGROUND_BYTES_PER_S = 15e6
// Big reads: a drive with several readers loses its time going from one to the other.
const CHUNK_BYTES = 4 * 1024 * 1024

/** What can be read from start to end without going back: an MP4 may keep its index last. */
const STRAIGHT = new Set([".mkv", ".webm", ".ts", ".m2ts", ".mts"])
export const readsStraight = (filePath) => STRAIGHT.has(extname(filePath).toLowerCase())

/** Writes the file into `sink` (a process's input) at that pace, until it ends or the sink closes. */
export async function feed(sink, filePath, bytesPerSecond = BACKGROUND_BYTES_PER_S) {
  let closed = false
  let wake = () => {}
  const stop = () => {
    closed = true
    wake()
  }
  // A process that ends early (it has what it wanted, or it was stopped) breaks the pipe.
  sink.on("error", stop)
  sink.on("close", stop)
  let file
  try {
    file = await open(filePath, "r")
    let next = Date.now()
    while (!closed) {
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(CHUNK_BYTES), 0, CHUNK_BYTES, null)
      if (bytesRead === 0 || closed) break
      const roomy = sink.write(buffer.subarray(0, bytesRead))
      // By the clock, but without making up for a drive or a process that fell behind.
      next = Math.max(next, Date.now() - 1000) + (bytesRead / bytesPerSecond) * 1000
      await new Promise((resolve) => {
        wake = resolve
        const rest = () => setTimeout(resolve, Math.max(0, next - Date.now()))
        if (roomy || closed) rest()
        else sink.once("drain", rest)
      })
    }
  } finally {
    await file?.close()
    if (!closed) sink.end()
  }
}
