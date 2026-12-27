// The library's catalog, already matched against TMDB, for every device that opens the page.
// Matching it takes a browser some 7 s and 100 requests: the first one to do it leaves the
// result here (src/lib/use-local-catalog.ts), on this PC, and the others start with it.
//
//   GET /api/local-catalog?lang=es    the last one built (404: none yet)
//   PUT /api/local-catalog?lang=es    { version, lang, library, savedAt, movies, series, anime }
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

const storeDir = join(fileURLToPath(new URL("..", import.meta.url)), ".vicio-data")
const MAX_BYTES = 16 * 1024 * 1024

/** The catalog in `text`, or null if it isn't one. */
export function parseCatalog(text, lang, now = Date.now()) {
  let catalog
  try {
    catalog = JSON.parse(text)
  } catch {
    return null
  }
  const { version, library, savedAt } = catalog ?? {}
  const lists = [catalog?.movies, catalog?.series, catalog?.anime]
  const complete = lists.every((list) => Array.isArray(list) && list.every((title) => typeof title?.id === "string" && typeof title.title === "string"))
  if (!complete || catalog.lang !== lang || !Number.isInteger(version) || typeof library !== "string" || !Number.isFinite(savedAt)) return null
  if (lists.flat().length === 0) return null
  // A device with its clock ahead can't make it last for ever.
  return { version, lang, library, savedAt: Math.min(savedAt, now), movies: lists[0], series: lists[1], anime: lists[2] }
}

async function readBody(req) {
  const parts = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > MAX_BYTES) return ""
    parts.push(part)
  }
  return Buffer.concat(parts).toString("utf8")
}

export function sharedCatalog(dir = storeDir) {
  /** lang → the stored text, compressed */
  const ready = new Map()
  let writes = 0

  return async function handleSharedCatalog(req, res, next) {
    const url = new URL(req.url, "http://tv")
    if (url.pathname !== "/api/local-catalog") return next()
    const lang = url.searchParams.get("lang") ?? ""
    const end = (status) => {
      res.statusCode = status
      res.end()
    }
    res.setHeader("Cache-Control", "no-store")
    if (!/^[a-z]{2}$/.test(lang)) return end(400)
    const file = join(dir, `catalog-${lang}.json`)

    if (req.method === "PUT") {
      const catalog = parseCatalog(await readBody(req), lang)
      if (!catalog) return end(400)
      const text = JSON.stringify(catalog)
      const partial = `${file}.${++writes}.tmp`
      await mkdir(dir, { recursive: true })
      await writeFile(partial, text)
      await rename(partial, file)
      ready.set(lang, gzipSync(text))
      return end(204)
    }
    if (req.method !== "GET") return end(405)
    if (!ready.has(lang)) {
      const text = await readFile(file, "utf8").catch(() => null)
      if (!text || !parseCatalog(text, lang)) return end(404)
      ready.set(lang, gzipSync(text))
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8")
    res.setHeader("Content-Encoding", "gzip")
    res.end(ready.get(lang))
  }
}
