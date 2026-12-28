// The dark fades over the TV app's artwork, as small images (src/styles/tv-scrims.css).
//
//   node scripts/make-tv-scrims.mjs
//
// Two or three CSS gradients on top of each other, the size of the screen, were most of
// what the TV box's graphics chip did when a title opened: over 300 ms of painting. They
// are all the same colour, so together they are just one amount of it at each point — a
// picture of a few KB, stretched, that costs next to nothing.
import { writeFileSync } from "node:fs"
import { deflateSync } from "node:zlib"
import { fileURLToPath } from "node:url"

/** The page's background (--background, oklch(0.141 0.005 285.823)). */
const PAGE = [9, 9, 11]
const BLACK = [0, 0, 0]

/** How opaque a gradient is at `at` (0–1), from its stops [place, opacity]. */
function gradient(stops, at) {
  if (at <= stops[0][0]) return stops[0][1]
  for (let i = 1; i < stops.length; i++) {
    const [to, end] = stops[i]
    const [from, start] = stops[i - 1]
    if (at <= to) return start + ((end - start) * (at - from)) / (to - from)
  }
  return stops.at(-1)[1]
}
/** Several, one over the other. */
const over = (...opacities) => 1 - opacities.reduce((clear, opacity) => clear * (1 - opacity), 1)

// x from the left, y from the bottom.
const SCRIMS = {
  // TvHome: the billboard.
  "tv-scrim-hero": { color: PAGE, width: 160, height: 90, at: (x, y) => over(
    gradient([[0, 0.92], [0.28, 0.7], [0.58, 0.15], [0.75, 0]], x),
    gradient([[0, 1], [0.06, 1], [0.18, 0.75], [0.34, 0.3], [0.52, 0]], y)) },
  // TvDetail: the artwork takes the right 78% and its left edge melts into the page.
  "tv-scrim-detail": { color: PAGE, width: 160, height: 90, at: (x, y) => over(
    x < 0.22 ? 0 : gradient([[0, 1], [0.3, 0]], (x - 0.22) / 0.78),
    gradient([[0, 1], [0.2, 1], [0.36, 0.88], [0.62, 0.3], [0.85, 0]], x),
    gradient([[0, 1], [0.22, 0.7], [0.5, 0]], y)) },
  // TvPoster: behind the title.
  "tv-scrim-poster": { color: BLACK, width: 1, height: 101, at: (_, y) =>
    gradient([[0, 1], [0.12, 0.97], [0.24, 0.88], [0.36, 0.74], [0.48, 0.56], [0.6, 0.38], [0.72, 0.22], [0.84, 0.1], [1, 0]], y) },
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  let crc = 0xffffffff
  for (const byte of body) crc = CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length)
  body.copy(out, 4)
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4)
  return out
}

/** One colour at 256 opacities (the palette): a byte per point. */
function png({ color, width, height, at }) {
  const rows = []
  for (let row = 0; row < height; row++) {
    const line = Buffer.alloc(width)
    // The first and last points sit on the edges themselves (see the size below).
    for (let col = 0; col < width; col++) line[col] = Math.round(255 * at(width > 1 ? col / (width - 1) : 0.5, 1 - row / (height - 1)))
    rows.push(line)
  }
  // Each point as its difference from the one above: smaller.
  const data = Buffer.concat(rows.flatMap((line, i) => [Buffer.from([2]), line.map((value, x) => value - (i ? rows[i - 1][x] : 0))]))
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 3, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("PLTE", Buffer.from(Array(256).fill(color).flat())),
    chunk("tRNS", Buffer.from(Array.from({ length: 256 }, (_, i) => i))),
    chunk("IDAT", deflateSync(data, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

/** So that the outer points fall on the edges, not half a point inside. */
const stretch = (points) => (points > 1 ? `${+((100 * points) / (points - 1)).toFixed(4)}%` : "100%")

const css = Object.entries(SCRIMS).map(([name, scrim]) => {
  const image = png(scrim)
  console.log(name, image.length, "bytes")
  return `.${name} {\n  background: url("data:image/png;base64,${image.toString("base64")}") center / ${stretch(scrim.width)} ${stretch(scrim.height)} no-repeat;\n}\n`
})
writeFileSync(
  fileURLToPath(new URL("../src/styles/tv-scrims.css", import.meta.url)),
  `/* Made by scripts/make-tv-scrims.mjs: change them there. */\n${css.join("")}`
)
