// Serves VICIO with the LOCAL library to the Android TV app, in production form:
// one optimized bundle (~0.7 MB) instead of the dev server's 80+ unbundled
// modules (~5 MB of debug React), which the TV box took seconds to parse.
//
//   node scripts/tv-server.mjs --build   # build dist-tv/ first, then serve
//   node scripts/tv-server.mjs           # serve the existing dist-tv/
//
// Browsers get the same page: at home, or anywhere through Tailscale (`tailscale serve`),
// where VICIO WEB opens it while the disk is connected (src/lib/pc-link.ts).
//
// This only runs on this PC. The build goes to dist-tv/ (VICIO_TV_BUILD=1, see
// astro.config.mjs); the Vercel deployment builds dist/ without it and never
// contains the local-library code or this server.
//
// The local-media API is the same middleware `pnpm dev` uses
// (scripts/local-media-server.mjs). Port 4321 like the dev server, so the TV
// app finds it the same way.
import { spawnSync } from "node:child_process"
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { networkInterfaces } from "node:os"
import { extname, join, normalize, sep } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"

const root = fileURLToPath(new URL("..", import.meta.url))
const distDir = join(root, "dist-tv")
const port = Number(process.env.PORT) || 4321

// .env → process.env (LOCAL_MOVIES_DIR…), as Vite does for `pnpm dev`.
const envFile = join(root, ".env")
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2")
    }
  }
}

if (process.argv.includes("--build")) {
  console.log("Compilando VICIO para el TV (dist-tv)…")
  const require = createRequire(import.meta.url)
  const astroPackage = require.resolve("astro/package.json")
  const { bin } = require(astroPackage)
  const astroBin = join(astroPackage, "..", typeof bin === "string" ? bin : bin.astro)
  const result = spawnSync(process.execPath, [astroBin, "build"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, VICIO_TV_BUILD: "1" },
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
if (!existsSync(join(distDir, "index.html"))) {
  console.error("Falta dist-tv/. Ejecuta: node scripts/tv-server.mjs --build")
  process.exit(1)
}

const { localMediaDevPlugin } = await import("./local-media-server.mjs")
const { handleCastUpgrade } = await import("./cast-hub.mjs")
const { handleArtwork } = await import("./artwork-pack.mjs")
const { handleTitles } = await import("./title-details.mjs")
const { handleLibraryStatus } = await import("./library-status.mjs")
const { sharedCatalog } = await import("./shared-catalog.mjs")
const middlewares = [handleArtwork, handleTitles, handleLibraryStatus, sharedCatalog()]
localMediaDevPlugin().configureServer({ middlewares: { use: (fn) => middlewares.push(fn) } })

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
}

// The page's code compressed, a third of its size: away from home it goes up this PC's connection.
const SQUEEZABLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".xml", ".wasm"])
/** file → { at: its mtime, body } */
const squeezed = new Map()

function squeeze(file, at) {
  const known = squeezed.get(file)
  if (known?.at === at) return known.body
  const body = gzipSync(readFileSync(file))
  squeezed.set(file, { at, body })
  return body
}

/** Static files from dist-tv; every other path is a client route → index.html. */
function serveStatic(req, res) {
  const path = decodeURIComponent(new URL(req.url, "http://tv").pathname)
  let file = normalize(join(distDir, path))
  if (!file.startsWith(distDir + sep) && file !== distDir) {
    res.statusCode = 403
    return res.end()
  }
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (extname(path)) {
      res.statusCode = 404
      return res.end()
    }
    file = join(distDir, "index.html")
  }
  const hashed = path.startsWith("/_astro/")
  res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream")
  // Bundles are content-hashed: cache them for good; the page itself never.
  res.setHeader("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "no-cache")
  const { size, mtimeMs } = statSync(file)
  if (SQUEEZABLE.has(extname(file))) {
    res.setHeader("Vary", "Accept-Encoding")
    if (size > 1024 && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) {
      const body = squeeze(file, mtimeMs)
      res.setHeader("Content-Encoding", "gzip")
      res.setHeader("Content-Length", body.length)
      return res.end(req.method === "HEAD" ? undefined : body)
    }
  }
  res.setHeader("Content-Length", size)
  if (req.method === "HEAD") return res.end()
  createReadStream(file).pipe(res)
}

const server = createServer((req, res) => {
  let index = 0
  const next = (error) => {
    if (error) {
      console.error(error)
      if (!res.headersSent) res.statusCode = 500
      return res.end()
    }
    const handler = middlewares[index++]
    if (handler) {
      Promise.resolve(handler(req, res, next)).catch(next)
    } else {
      serveStatic(req, res)
    }
  }
  next()
})

// VICIO Cast: the phone ↔ TV session channel (scripts/cast-hub.mjs).
server.on("upgrade", (req, socket) => {
  if (!handleCastUpgrade(req, socket)) socket.destroy()
})

server.listen(port, "0.0.0.0", () => {
  console.log(`\nVICIO para el TV listo en el puerto ${port}:`)
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal && /^(192\.168|10)\./.test(address.address)) {
        console.log(`  http://${address.address}:${port}/`)
      }
    }
  }
  console.log("Deja esta ventana abierta mientras veas películas en el TV.")
})
