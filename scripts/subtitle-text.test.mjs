// Accents, "ñ", "¿" and "¡" whatever the subtitle was written in.
import assert from "node:assert/strict"
import { test } from "node:test"
import { asUtf8, legacyEncoding, linesBetween, utf8Lines } from "./subtitle-text.mjs"

const said = "¿Mañana? ¡Sí, «pingüino»! — 5 €…"
const old = Buffer.concat([Buffer.from("uno\n"), Buffer.from([0xbf, 0x4d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x3f, 0x20, 0xa1, 0x53, 0xed, 0x21, 0x20, 0x80, 0x85, 0x0a])])

test("UTF-8 goes through untouched, a Windows text is read for what it is", () => {
  const right = Buffer.from(said)
  assert.equal(asUtf8(right), right)
  assert.equal(asUtf8(old, "spa").toString(), "uno\n¿Mañana? ¡Sí! €…\n")
  // A file put together from both.
  assert.equal(asUtf8(Buffer.concat([Buffer.from(`${said}\n`), old])).toString(), `${said}\nuno\n¿Mañana? ¡Sí! €…\n`)
  assert.equal(asUtf8(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), "rus").toString(), "Привет")
  assert.equal(legacyEncoding("jpn"), "shift_jis")
  assert.equal(legacyEncoding(""), "windows-1252")
})

test("a stretch of a script: its styles and what is on screen in it", () => {
  const line = (from, to, text) => `Dialogue: 0,${from},${to},Default,,0,0,0,,${text}`
  const head = "[Script Info]\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  const script = [head, line("0:00:01.00", "0:00:02.00", "a, b"), "Comment: 0,0:00:01.00,0:00:09.00,x,,0,0,0,,note", line("0:00:05.00", "0:01:30.50", "long"), line("1:00:00.00", "1:00:02.00", "late"), ""].join("\n")
  assert.equal(linesBetween(script, 0, 3), `${head}\n${line("0:00:01.00", "0:00:02.00", "a, b")}\n`)
  assert.equal(linesBetween(script, 60, 90), `${head}\n${line("0:00:05.00", "0:01:30.50", "long")}\n`)
  assert.equal(linesBetween(script, 3590, 3700), `${head}\n${line("1:00:00.00", "1:00:02.00", "late")}\n`)
  assert.equal(linesBetween(head, 0, 9), head)
})

test("cut anywhere on its way, a letter is never split", async () => {
  const text = Buffer.concat([Buffer.from(`${said}\n`), old, Buffer.from("fin ñ")])
  for (const size of [1, 3, 7]) {
    const lines = utf8Lines("spa")
    const out = []
    lines.on("data", (chunk) => out.push(chunk))
    for (let at = 0; at < text.length; at += size) lines.write(text.subarray(at, at + size))
    lines.end()
    await new Promise((done) => lines.on("end", done))
    assert.equal(Buffer.concat(out).toString(), `${said}\nuno\n¿Mañana? ¡Sí! €…\nfin ñ`)
  }
})
