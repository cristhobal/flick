// What TMDB knows about every title of the library, in one answer for the opening of the TV
// app (src/lib/tv-preload.ts) and of the web and the phone (src/lib/library-ahead.ts). Asking for them one by one from the box took it over
// 3 s; this PC asks instead and remembers the answers for a while, in memory.
//
//   POST /api/titles?language=es-MX&videos=es-MX,es,en,null   [["movie", 603], ["tv", 1396], …]
//
// Answer: a list in the same order with TMDB's details + credits + videos of each title
// (null: couldn't get it). The credits come cut down to what a title's page may show.
import { promisify } from "node:util"
import { gzip } from "node:zlib"

const gzipped = promisify(gzip)
const TMDB = "https://api.themoviedb.org/3"
const FRESH_MS = 12 * 60 * 60 * 1000
const MAX_TITLES = 400
const AT_ONCE = 12
const TIMEOUT_MS = 10_000
/** A superset of the jobs the page names (CREATIVE_JOBS in src/lib/tmdb.ts). */
const CREATIVE = /direct|creat|story|screenplay|writ/i

/** "movie 603 es-MX es,en,null" → { at, title } */
const answers = new Map()

export function parseTitles(body) {
  let list
  try {
    list = JSON.parse(body)
  } catch {
    return null
  }
  if (!Array.isArray(list) || list.length > MAX_TITLES) return null
  const valid = (title) => Array.isArray(title) && (title[0] === "movie" || title[0] === "tv") && Number.isInteger(title[1]) && title[1] > 0
  return list.every(valid) ? list : null
}

const cut = ({ id, name, character, job, department, profile_path, order }) => ({ id, name, character, job, department, profile_path, order })

/** What of a title's credits its page may show: TMDB lists everybody, hundreds. */
export const trimCredits = (credits) => ({
  cast: (credits?.cast ?? []).slice(0, 12).map(cut),
  crew: (credits?.crew ?? []).filter(({ job }) => CREATIVE.test(job ?? "")).map(cut),
})

async function askTmdb(type, id, language, videos) {
  const token = process.env.PUBLIC_TMDB_TOKEN
  if (!token) return null
  const query = new URLSearchParams({ language, append_to_response: "credits,videos", include_video_language: videos })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`${TMDB}/${type}/${id}?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (response.ok) {
        const title = await response.json()
        return { ...title, credits: trimCredits(title.credits) }
      }
      if (response.status !== 429) return null
      await new Promise((resolve) => setTimeout(resolve, (Number(response.headers.get("Retry-After")) || 1) * 1000))
    } catch {
      // Again.
    }
  }
  return null
}

async function readBody(req) {
  let body = ""
  for await (const part of req) {
    body += part
    if (body.length > 64 * 1024) return ""
  }
  return body
}

export async function handleTitles(req, res, next, ask = askTmdb) {
  const url = new URL(req.url, "http://tv")
  if (url.pathname !== "/api/titles") return next()
  const language = url.searchParams.get("language") ?? ""
  const videos = url.searchParams.get("videos") ?? ""
  const titles = req.method === "POST" ? parseTitles(await readBody(req)) : null
  if (!titles || !/^[a-z]{2}-[A-Z]{2}$/.test(language) || !/^[a-zA-Z,-]{2,30}$/.test(videos)) {
    res.statusCode = 400
    return res.end()
  }
  const result = new Array(titles.length).fill(null)
  let index = 0
  const worker = async () => {
    while (index < titles.length) {
      const at = index++
      const [type, id] = titles[at]
      const key = `${type} ${id} ${language} ${videos}`
      const known = answers.get(key)
      if (known && Date.now() - known.at < FRESH_MS) {
        result[at] = known.title
        continue
      }
      const title = await ask(type, id, language, videos)
      if (title) answers.set(key, { at: Date.now(), title })
      // TMDB doesn't answer: what it said last is better than nothing.
      result[at] = title ?? known?.title ?? null
    }
  }
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, titles.length) }, worker))
  res.setHeader("Content-Type", "application/json")
  res.setHeader("Cache-Control", "no-store")
  // A whole library is over a megabyte of text: a phone away from home gets a fifth of it.
  const body = Buffer.from(JSON.stringify(result))
  if (!/\bgzip\b/.test(req.headers["accept-encoding"] ?? "") || body.length < 2048) return res.end(body)
  res.setHeader("Content-Encoding", "gzip")
  res.end(await gzipped(body))
}
