// How dialogue looks in VICIO: the same letter, size and outline for every film and
// series, whatever its file says. Defined once, here, and applied to the text of the
// track before it is drawn (ass-renderer.ts), so the web, the phone and the TV — which
// all draw with it — can't look different. No DOM in here: scripts/subtitle-style.test.mjs.
//
// White Trebuchet MS in bold, with a thin black outline, and under it, faint, a soft shadow:
// each line is drawn twice, first only its shadow. In one line, or two (subtitle-fit.mjs). The size and place are those of the anime "The
// Ramparts of Ice" (Arial, 16 of 288 lines tall, 10 from the bottom): 16.5 of Trebuchet
// draws letters as tall as those 16 of Arial. Kept as shares of the picture's height, so it is the same
// size on a phone and on a TV. A wider film (2.40:1) has a shorter picture: the height
// counted is then the one a 16:9 picture as wide would have, or its letters would come out
// a quarter smaller than an episode's on the same screen.
//
// Only what people say is restyled. Signs, songs and translations placed on the picture
// keep their author's position, fonts and effects.

import { fitTwoLines } from "./subtitle-fit.mjs"

export const DIALOGUE = {
  font: "Trebuchet MS",
  /** Shares of the (16:9) height. */
  size: 16.5 / 288,
  outline: 0.7 / 288,
  /** How far the shadow spreads, and how much shows through it (ASS counts to 255, in hex). */
  blur: 7 / 1080,
  shadowAlpha: "20",
  bottom: 10 / 288,
  /** Share of the width. */
  side: 10 / 384,
}

/** The sizes offered; 1 is the reference. */
export const SUBTITLE_SIZES = [0.8, 1, 1.25, 1.5]

/** The names of ours in a track. */
export const STYLE_BOTTOM = "VICIO"
export const STYLE_TOP = "VICIO arriba"

/** @typedef {{ width: number, height: number, size?: number, lift?: number }} Look  the picture's shape, the viewer's size, and how far up the lines go (share of the height) */
/** @typedef {Record<string, string>} Fields */

const NUMBER = (/** @type {string | undefined} */ value, fallback = 0) => {
  const number = Number.parseFloat(value ?? "")
  return Number.isFinite(number) ? number : fallback
}

const DEFAULT_STYLE_FORMAT = "Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding"
const DEFAULT_EVENT_FORMAT = "Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
const names = (/** @type {string} */ format) => format.split(",").map((name) => name.trim().toLowerCase())

/** What an ASS header says that matters here. */
export function readHeader(/** @type {string} */ header) {
  /** @type {Map<string, Fields>} */
  const styles = new Map()
  let styleFormat = names(DEFAULT_STYLE_FORMAT)
  let eventFormat = names(DEFAULT_EVENT_FORMAT)
  let section = ""
  let old = false
  /** @type {Fields} */
  const info = {}
  for (const raw of header.split(/\r\n?|\n/)) {
    const line = raw.trim()
    if (line.startsWith("[")) {
      section = line.toLowerCase()
      if (section === "[v4 styles]") old = true
      continue
    }
    const colon = line.indexOf(":")
    if (colon < 0 || line.startsWith(";")) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (section.includes("styles")) {
      if (key === "format") styleFormat = names(value)
      else if (key === "style") {
        const parts = value.split(",")
        /** @type {Fields} */
        const style = {}
        styleFormat.forEach((name, i) => (style[name] = (parts[i] ?? "").trim()))
        styles.set(style.name.replace(/^\*/, ""), style)
      }
    } else if (section === "[events]") {
      if (key === "format") eventFormat = names(value)
    } else info[key] = value
  }
  // The renderer's own rules for a script that gives one of them, or neither.
  let width = NUMBER(info.playresx)
  let height = NUMBER(info.playresy)
  if (!width && !height) [width, height] = [384, 288]
  else if (!height) height = width === 1280 ? 1024 : (width * 3) / 4
  else if (!width) width = height === 1024 ? 1280 : (height * 4) / 3
  return { width, height, layout: NUMBER(info.layoutresy), styles, styleFormat, eventFormat, old, scaledBorder: !/^no$/i.test(info.scaledborderandshadow ?? "no") }
}

const round = (/** @type {number} */ value) => String(Math.round(value * 100) / 100)

/** How much taller than the picture a 16:9 one as wide would be: 1 up to 16:9, 1.35 for 2.40:1. */
function widescreen(/** @type {Look} */ look) {
  return look.width > 0 && look.height > 0 ? Math.max(1, (look.width * 9) / 16 / look.height) : 1
}
/** The letter's height, as a share of the picture's. */
export const dialogueSize = (/** @type {Look} */ look) => DIALOGUE.size * widescreen(look) * (look.size || 1)
/**
 * How much bigger letters are drawn where the picture is so small (a phone held upright)
 * that they'd be hard to read. In steps, so dragging a window doesn't redraw at every pixel.
 * @param {Look} look
 * @param {number} height  the picture's on the screen, in CSS pixels
 */
export function smallScreenBoost(look, height) {
  const letters = dialogueSize(look) * height
  return letters > 0 ? Math.min(1.4, Math.max(1, Math.ceil((LEAST_PX / letters) * 10) / 10)) : 1
}
const LEAST_PX = 14
/** How far from the bottom, likewise. */
export const dialogueBottom = (/** @type {Look} */ look) => DIALOGUE.bottom * widescreen(look)

/** The picture's height in dots, which is what a blur is counted in (as is a border that isn't scaled). */
const dots = (/** @type {Look} */ look) => (look.height > 100 ? look.height : 1080)

/** Our styles, as lines of this script: in its units, in the order of its fields. */
function ourStyles(/** @type {ReturnType<typeof readHeader>} */ script, /** @type {Look} */ look) {
  const outline = DIALOGUE.outline * widescreen(look) * (look.size || 1)
  const line = (/** @type {string} */ name, /** @type {string} */ alignment, lift = 0) => {
    /** @type {Fields} */
    const fields = {
      name,
      fontname: DIALOGUE.font,
      fontsize: round(dialogueSize(look) * script.height),
      primarycolour: "&H00FFFFFF",
      secondarycolour: "&H00FFFFFF",
      outlinecolour: "&H00000000",
      tertiarycolour: "&H00000000",
      backcolour: "&H00000000",
      bold: "-1",
      scalex: "100",
      scaley: "100",
      borderstyle: "1",
      // A script that doesn't scale its borders counts them in the picture's own dots.
      outline: round(outline * (script.scaledBorder ? script.height : dots(look))),
      alignment,
      marginl: String(Math.round(DIALOGUE.side * script.width)),
      marginr: String(Math.round(DIALOGUE.side * script.width)),
      marginv: String(Math.round((dialogueBottom(look) + lift) * script.height)),
      encoding: "1",
    }
    return `Style: ${script.styleFormat.map((field) => fields[field] ?? "0").join(",")}`
  }
  // SSA (v4) counts the top row as 5, 6, 7.
  return [line(STYLE_BOTTOM, "2", look.lift ?? 0), line(STYLE_TOP, script.old ? "6" : "8")]
}

/** The header with our styles in it. */
export function dressHeader(/** @type {string} */ header, /** @type {Look} */ look) {
  const script = readHeader(header)
  const lines = header.split(/\r\n?|\n/)
  const ours = ourStyles(script, look)
  let at = -1
  lines.forEach((line, i) => {
    if (/^\s*Style\s*:/i.test(line)) at = i
  })
  if (at < 0) at = lines.findIndex((line, i) => /^\s*Format\s*:/i.test(line) && lines.slice(0, i).reverse().find((above) => above.trim().startsWith("["))?.toLowerCase().includes("styles"))
  if (at < 0) {
    const events = lines.findIndex((line) => /^\s*\[Events\]/i.test(line))
    const section = ["[V4+ Styles]", `Format: ${DEFAULT_STYLE_FORMAT}`, ...ours, ""]
    lines.splice(events < 0 ? lines.length : events, 0, ...section)
  } else lines.splice(at + 1, 0, ...ours)
  // Blurs count in the file's own dots, also when a lower quality of it is being played.
  const top = lines.findIndex((line) => /^\s*\[Script Info\]/i.test(line))
  if (top >= 0 && !script.layout && look.height > 100) lines.splice(top + 1, 0, `LayoutResX: ${look.width}`, `LayoutResY: ${look.height}`)
  return lines.join("\n")
}

/** Styles for what is written on the picture, sung or explained, by the names they're given. */
const NOT_SPEECH = /sign|\bcart(el|a)?\b|letrero|title|t[ií]tulo|titre|titolo|song|canci[oó]n|karaoke|\bkara\b|\b(op|ed)\d*\b|opening|ending|romaji|romanji|kanji|lyric|\bletra|insert|typeset|\bts\b|\bos\b|on.?screen|\bmask|\bnot[ae]s?\b|\bstaff|credit|cr[eé]dito|edici[oó]n|\blogo|eyecatch|preview|pantalla/i
/** A song and its translation come as a pair: "Rouge no Dengon" and "Rouge no Dengon - TL". */
const TRANSLATED = /\s*-\s*(tl|trad\w*|english|es|en)$/i

/** Whether a style is for speech, by its name and those of the others in the script. */
function speechStyle(/** @type {string} */ name, /** @type {Map<string, Fields>} */ styles) {
  if (NOT_SPEECH.test(name.replace(/_/g, " ")) || TRANSLATED.test(name)) return false
  for (const other of styles.keys()) if (other !== name && TRANSLATED.test(other) && other.replace(TRANSLATED, "") === name) return false
  return true
}
/** Tags that place, cut, draw, move or sing: the line belongs to a spot of the picture. */
const PLACED = /\\(?:pos|move|org|i?clip|p[1-9]|t\s*\(|k[fot]?\d|K\d|fr[xyz]?-?[\d.]|fa[xy]-?[\d.])/
/** What an author does to a line's looks; ours come from the style. */
const LOOKS = /\\(?:fn[^\\}]*|fs(?:c[xy]?|p)?[+-]?[\d.]*|[xy]?bord[\d.]*|[xy]?shad-?[\d.]*|be[\d.]*|blur[\d.]*|b\d*(?![a-z])|[1-4]?c(?:&H?[0-9a-f]*&?)?|(?:alpha|[1-4]a)(?:&H?[0-9a-f]*&?)?|r[^\\}]*|fe\d*|q\d|an\d+|a\d+)/gi

const ALIGNMENT = /\\an?(\d+)/g

const OVER_SIGNS = 1000

/** Rows and columns of an alignment as ASS numbers them: 1–9 like a phone's keys. */
const fromOld = (/** @type {number} */ value) => (value >= 9 ? value - 5 : value >= 5 ? value + 2 : value)

/**
 * Puts what is said in our style, in two lines at most, and leaves the rest alone. What
 * is said comes back as two events: its shadow and, over it, the letters.
 * @param {ReturnType<typeof readHeader>} script
 * @param {Look} look
 */
export function lineDresser(script, look) {
  const blur = round(DIALOGUE.blur * widescreen(look) * (look.size || 1) * (script.layout || dots(look)))
  const shadow = `\\blur${blur}\\1c&H000000&\\1a&H${DIALOGUE.shadowAlpha}&\\3a&H${DIALOGUE.shadowAlpha}&`
  const size = dialogueSize(look)
  const ofWidth = look.width > 0 && look.height > 0 ? (size * look.height) / look.width : (size * 9) / 16
  const at = Object.fromEntries(script.eventFormat.map((name, i) => [name, i]))
  const fields = script.eventFormat.length
  /** @type {Map<string, boolean>} */
  const speech = new Map()
  return (/** @type {string} */ line) => {
    if (!line.startsWith("Dialogue:")) return line
    const parts = line.slice(9).split(",")
    if (parts.length < fields) return line
    const text = parts.slice(fields - 1).join(",")
    const styleName = (parts[at.style] ?? "").trim().replace(/^\*/, "")
    const style = script.styles.get(styleName)
    const top = alignmentIfSpeech(parts, text, styleName, style)
    if (top === null) return line
    parts[at.style] = top ? STYLE_TOP : STYLE_BOTTOM
    for (const margin of ["marginl", "marginr", "marginv"]) if (at[margin] !== undefined) parts[at[margin]] = "0"
    const italic = NUMBER(style?.italic) !== 0
    // Back to the style's own (\r) is back to ours, which isn't slanted.
    const clean = text.replace(/\{([^}]*)\}/g, (_, /** @type {string} */ tags) => {
      if (!tags.includes("\\")) return ""
      const kept = tags.replace(/\\r[^\\}]*/g, italic ? "\\i1" : "\\i0").replace(LOOKS, "")
      return kept.trim() ? `{${kept}}` : ""
    })
    const fitted = fitTwoLines(clean, ofWidth)
    // \q2: it breaks where we say, and nowhere else.
    const looks = `\\q2${fitted.scale < 1 ? `\\fs${round(size * script.height * fitted.scale)}` : ""}${italic ? "\\i1" : ""}`
    const draw = (/** @type {string} */ tags) => `Dialogue:${[...parts.slice(0, fields - 1), `{${looks}${tags}}${fitted.text}`].join(",")}`
    // SSA (v4) has no layers, and two lines in the same one would make room for each other.
    if (at.layer === undefined) return draw("")
    // Over the signs, and each layer's shadows apart from any other's letters.
    const layer = OVER_SIGNS + 2 * NUMBER(parts[at.layer])
    parts[at.layer] = ` ${layer}`
    const under = draw(shadow)
    parts[at.layer] = ` ${layer + 1}`
    return `${under}\n${draw("")}`
  }

  /** Speech: whether it goes on top. Null: it isn't speech. */
  function alignmentIfSpeech(/** @type {string[]} */ parts, /** @type {string} */ text, /** @type {string} */ styleName, /** @type {Fields | undefined} */ style) {
    if (at.effect !== undefined && parts[at.effect]?.trim()) return null
    if (!speech.has(styleName)) speech.set(styleName, speechStyle(styleName, script.styles))
    if (!speech.get(styleName)) return null
    const tags = (text.match(/\{[^}]*\}/g) ?? []).join("")
    if (PLACED.test(tags)) return null
    let asked = 0
    for (const [tag, value] of tags.matchAll(ALIGNMENT)) asked = tag.startsWith("\\an") ? Number(value) : fromOld(Number(value))
    // The line itself says to one side, or in the middle: something in the picture is why.
    if (asked) return asked === 2 ? false : asked === 8 ? true : null
    // Its style may start lines at the left (two people speaking): still speech.
    const row = script.old ? fromOld(NUMBER(style?.alignment, 2)) : NUMBER(style?.alignment, 2)
    return row <= 3 ? false : row >= 7 ? true : null
  }
}

/** Splits an ASS document into its header (up to the first event) and its events. */
export function splitAss(/** @type {string} */ text) {
  const all = text.replace(/\r\n?/g, "\n").split("\n")
  const first = all.findIndex((line) => /^(Dialogue|Comment):/.test(line))
  if (first === -1) return { header: text, lines: /** @type {string[]} */ ([]) }
  return { header: all.slice(0, first).join("\n"), lines: all.slice(first).filter((line) => line.startsWith("Dialogue:")) }
}

/** The fonts `lines` need: their styles', and those named inside them. */
export function fontsOf(/** @type {string} */ header, /** @type {string[]} */ lines) {
  const script = readHeader(header)
  const at = script.eventFormat.indexOf("style")
  /** @type {Set<string>} */
  const fonts = new Set()
  const add = (/** @type {string | undefined} */ name) => name && fonts.add(name.trim().replace(/^@/, ""))
  for (const line of lines) {
    add(script.styles.get((line.slice(9).split(",", at + 1)[at] ?? "").trim().replace(/^\*/, ""))?.fontname)
    for (const match of line.matchAll(/\\fn([^\\}]+)/g)) add(match[1])
    for (const match of line.matchAll(/\\r([^\\}]+)/g)) add(script.styles.get(match[1].trim())?.fontname)
  }
  fonts.delete("")
  return [...fonts]
}
