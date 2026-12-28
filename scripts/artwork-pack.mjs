// The TV app's artwork, all in one answer.
//
// While its opening is on screen the TV app loads the artwork of the whole library
// (src/lib/tv-preload.ts), over 700 images. Asking TMDB for them one by one kept the
// box's four small cores busy for 20 s; this PC gets them instead, keeps them on its
// own disk (.vicio-data/artwork) and sends them down one connection. The app holds them
// in memory (Artwork.kt): nothing is written to the box.
//
//   POST /api/artwork        ["/w342/abc.jpg", …]   (TMDB size + file)
//   POST /api/artwork?once   the same, without keeping them on this PC
//   POST /api/artwork?remember  only leaves the list here, for the next one
//   POST /api/artwork?again  the images of that list. The app asks for them as it starts,
//                            before its page exists: the first thing it gets is the list
//                            itself, as an image without a name.
//
// Answer, for each image as soon as it's here: length of its path (2 bytes), its path,
// its size (4 bytes; 0 = couldn't get it) and the image. Big-endian.
import { mkdirSync } from "node:fs"
import { readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const TMDB_IMAGES = "https://image.tmdb.org/t/p"
const dataDir = join(fileURLToPath(new URL("..", import.meta.url)), ".vicio-data")
const storeDir = join(dataDir, "artwork")
const LAST_LIST = join(dataDir, "artwork-last.json")
/** Only TMDB's own names: this is what reaches the disk and the network. */
const IMAGE = /^\/(w\d{2,4}(?:_and_h\d{2,4}_bestv2)?)\/([A-Za-z0-9]{10,40}\.(?:jpg|png))$/
const MAX_IMAGES = 4000
const MAX_BODY = 512 * 1024
const AT_ONCE = 24
const TIMEOUT_MS = 10_000

export function parseImage(path) {
  const match = typeof path === "string" ? IMAGE.exec(path) : null
  return match && { path, size: match[1], file: match[2] }
}

/** One image, from this PC's disk or from TMDB. Null when there is no way to get it. */
async function getImage({ path, size, file }, keep) {
  const stored = join(storeDir, size, file)
  const known = await readFile(stored).catch(() => null)
  if (known?.length) return known
  try {
    const response = await fetch(TMDB_IMAGES + path, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!response.ok) return null
    const image = Buffer.from(await response.arrayBuffer())
    if (keep && image.length) await store(stored, image)
    return image
  } catch {
    return null
  }
}

export function frame(path, image) {
  const name = Buffer.from(path)
  const head = Buffer.alloc(2 + name.length + 4)
  head.writeUInt16BE(name.length, 0)
  name.copy(head, 2)
  head.writeUInt32BE(image?.length ?? 0, 2 + name.length)
  return image ? Buffer.concat([head, image]) : head
}

async function readBody(req) {
  const parts = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > MAX_BODY) return null
    parts.push(part)
  }
  return Buffer.concat(parts).toString("utf8")
}

/** Written apart and renamed: never half of it, whoever reads meanwhile. */
async function store(path, bytes) {
  mkdirSync(dirname(path), { recursive: true })
  const partial = `${path}.${process.pid}-${Math.random().toString(36).slice(2)}`
  await writeFile(partial, bytes).then(() => rename(partial, path)).catch(() => {})
}

export async function handleArtwork(req, res, next, load = getImage, lastList = LAST_LIST) {
  const url = new URL(req.url, "http://tv")
  if (url.pathname !== "/api/artwork") return next()
  if (req.method !== "POST") {
    res.statusCode = 405
    return res.end()
  }
  const again = url.searchParams.has("again")
  let images = null
  try {
    images = JSON.parse(again ? await readFile(lastList, "utf8").catch(() => "[]") : (await readBody(req)) ?? "").map(parseImage)
  } catch {
    // Not a list.
  }
  if (!images || images.length > MAX_IMAGES) {
    res.statusCode = 400
    return res.end()
  }
  images = images.filter(Boolean)
  const list = JSON.stringify(images.map((image) => image.path))
  if (url.searchParams.has("remember")) {
    await store(lastList, list)
    res.statusCode = 204
    return res.end()
  }
  const keep = !url.searchParams.has("once")
  res.setHeader("Content-Type", "application/octet-stream")
  res.setHeader("Cache-Control", "no-store")

  if (again) res.write(frame("", Buffer.from(list)))
  let gone = false
  const free = new Set()
  const wake = () => {
    for (const resolve of free) resolve()
    free.clear()
  }
  res.on("drain", wake)
  res.on("close", () => {
    gone = true
    wake()
  })
  let index = 0
  const worker = async () => {
    while (!gone && index < images.length) {
      const image = images[index++]
      const bytes = await load(image, keep)
      if (gone) return
      // The box reads slower than this PC: wait for it rather than pile it all up here.
      if (!res.write(frame(image.path, bytes)) && !gone) await new Promise((resolve) => free.add(resolve))
    }
  }
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, images.length) }, worker))
  if (!gone) res.end()
}
