// GET /api/library-status → { disk }: is the movies' disk connected right now?
//
// The one thing VICIO WEB (the public website, src/lib/pc-link.ts) asks this PC, from a
// browser that reaches it over Tailscale, before opening the library here instead of its
// own catalog. Only that website may read the answer from another origin.
import { libraryAvailable } from "./local-media-server.mjs"

const PATH = "/api/library-status"

/** The website's origins: VICIO_WEB_ORIGINS in .env (separated by spaces or commas) or the deployed one. */
function webOrigins() {
  const configured = (process.env.VICIO_WEB_ORIGINS || "").split(/[\s,]+/).filter(Boolean)
  return configured.length > 0 ? configured : ["https://playvicio.vercel.app"]
}

/** Connect-style middleware; anything else goes on. */
export function handleLibraryStatus(req, res, next, available = libraryAvailable) {
  if (!req.url || req.url.split("?")[0] !== PATH) return next()
  const origin = req.headers.origin
  res.setHeader("Vary", "Origin")
  if (origin && webOrigins().includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin)
    // Browsers that ask first before letting a public page reach a private address.
    res.setHeader("Access-Control-Allow-Private-Network", "true")
  }
  res.setHeader("Cache-Control", "no-store")
  if (req.method === "OPTIONS") {
    res.statusCode = 204
    return res.end()
  }
  if (req.method !== "GET") {
    res.statusCode = 405
    return res.end()
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  res.end(JSON.stringify({ disk: available() }))
}
