// Subtitles always reach the player as UTF-8. Old ones were often written in the
// encoding of their language's Windows, and read as UTF-8 their "ñ", "¿" and accents
// come out as "�" (or ffmpeg drops the line). ffmpeg is told to let the bytes through
// (RAW_TEXT) and each line that isn't UTF-8 is read here for what it is.
import { isUtf8 } from "node:buffer"
import { Transform } from "node:stream"

/** ffmpeg input option: neither check nor convert the text. */
export const RAW_TEXT = ["-sub_charenc_mode", "ignore"]

const ENCODINGS = {
  "windows-1250": ["pol", "cze", "ces", "slo", "slk", "hun", "slv", "hrv", "bos", "rum", "ron", "alb", "sqi"],
  "windows-1251": ["rus", "ukr", "bul", "srp", "mac", "mkd", "bel"],
  "windows-1253": ["gre", "ell"],
  "windows-1254": ["tur"],
  "windows-1255": ["heb"],
  "windows-1256": ["ara", "per", "fas"],
  "windows-1257": ["lit", "lav", "est"],
  "windows-1258": ["vie"],
  "windows-874": ["tha"],
  shift_jis: ["jpn"],
  "euc-kr": ["kor"],
  gb18030: ["chi", "zho"],
}

/** What a text in `language` that isn't UTF-8 is most likely written in. */
export function legacyEncoding(language) {
  const found = Object.entries(ENCODINGS).find(([, languages]) => languages.includes(language))
  return found ? found[0] : "windows-1252"
}

const NEWLINE = 0x0a

/** `bytes` as UTF-8: as they are when they were, line by line when they weren't. */
export function asUtf8(bytes, language = "") {
  if (isUtf8(bytes)) return bytes
  const decoder = new TextDecoder(legacyEncoding(language))
  const lines = []
  for (let start = 0; start < bytes.length; ) {
    const newline = bytes.indexOf(NEWLINE, start)
    const end = newline < 0 ? bytes.length : newline + 1
    const line = bytes.subarray(start, end)
    lines.push(isUtf8(line) ? line : Buffer.from(decoder.decode(line)))
    start = end
  }
  return Buffer.concat(lines)
}

const seconds = (time) => {
  const [hours, minutes, rest] = time.split(":")
  return hours * 3600 + minutes * 60 + Number(rest)
}

/** An ASS script with only the lines on screen at some moment between the two. */
export function linesBetween(script, start, end) {
  const lines = script.split("\n")
  const first = lines.findIndex((line) => /^(Dialogue|Comment):/.test(line))
  if (first < 0) return script
  const kept = lines.slice(first).filter((line) => {
    if (!line.startsWith("Dialogue:")) return false
    const [, from, to] = line.split(",", 3)
    return seconds(from) < end && seconds(to) > start
  })
  return `${[...lines.slice(0, first), ...kept].join("\n")}\n`
}

/** The same for a text on its way: whole lines go on as soon as they are in. */
export function utf8Lines(language = "") {
  let rest = Buffer.alloc(0)
  return new Transform({
    transform(chunk, _encoding, done) {
      const bytes = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk
      const end = bytes.lastIndexOf(NEWLINE) + 1
      rest = bytes.subarray(end)
      done(null, end > 0 ? asUtf8(bytes.subarray(0, end), language) : undefined)
    },
    flush(done) {
      done(null, rest.length > 0 ? asUtf8(rest, language) : undefined)
    },
  })
}
