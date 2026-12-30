// Never more than two lines, however the file breaks them and whatever the size.
import assert from "node:assert/strict"
import { test } from "node:test"
import { fitTwoLines } from "../src/lib/subtitle-fit.mjs"

const NORMAL = ((16.5 / 288) * 9) / 16 // the usual size on a 16:9 picture
const lines = (text) => text.split("\\N")

test("what fits comfortably goes in one line, whatever the file does", () => {
  assert.deepEqual(fitTwoLines("Hola,\\N¿qué tal?", NORMAL), { text: "Hola, ¿qué tal?", scale: 1 })
  assert.equal(fitTwoLines("uno\\Ndos\\Ntres", NORMAL).text, "uno dos tres")
})

test("a longer one goes in two even lines, better where it takes a breath", () => {
  const { text, scale } = fitTwoLines("Considérense como ingredientes de una degustación conceptual que nadie más probará.", NORMAL)
  assert.equal(scale, 1)
  assert.equal(lines(text).length, 2)
  assert.ok(Math.abs(lines(text)[0].length - lines(text)[1].length) < 14, text)
  assert.deepEqual(lines(fitTwoLines("No me digas que vas a volver allí, porque no pienso esperarte despierta.", NORMAL).text), ["No me digas que vas a volver allí,", "porque no pienso esperarte despierta."])
})

test("two people speaking keep a line each, and three share two", () => {
  assert.deepEqual(fitTwoLines("-Hola.\\N-Adiós.", NORMAL), { text: "-Hola.\\N-Adiós.", scale: 1 })
  assert.equal(lines(fitTwoLines("-Uno.\\N-Dos.\\N-Tres.", NORMAL).text).length, 2)
})

test("more text than two lines hold: smaller letters, never a third line", () => {
  const long = "Una frase larguísima que no termina nunca ".repeat(6).trim()
  for (const size of [0.8, 1, 1.25, 1.5]) {
    const { text, scale } = fitTwoLines(long, NORMAL * size)
    assert.equal(lines(text).length, 2)
    assert.ok(scale < 1 && scale > 0.2)
  }
  assert.ok(fitTwoLines("Donaudampfschifffahrtsgesellschaft".repeat(3), NORMAL).scale < 1)
})

test("tags stay with their words, and don't count", () => {
  assert.equal(fitTwoLines("{\\i1}¿Qué{\\i0}\\Nhaces?{\\i0}", NORMAL).text, "{\\i1}¿Qué{\\i0} haces?{\\i0}")
  assert.equal(fitTwoLines("{\\fad(200,0)}{\\i1} Hola", NORMAL).text, "{\\fad(200,0)}{\\i1}Hola")
  assert.equal(fitTwoLines("", NORMAL).text, "")
  assert.equal(fitTwoLines("{\\i1}", NORMAL).text, "{\\i1}")
})

test("a language written without spaces breaks too, not before its full stop", () => {
  const { text } = fitTwoLines(`${"私は今日の夜に友達と一緒に映画を見に行くつもりです".repeat(2)}。`, NORMAL)
  assert.equal(lines(text).length, 2)
  assert.doesNotMatch(lines(text)[1], /^。/)
  assert.match(fitTwoLines("본모습을 보여 주고 싶어도 바로 안 나온달까 ".repeat(2), NORMAL).text, /[가-힣]\\N[가-힣]/)
  assert.ok(!/싶\\N어도|보\\N여/.test(fitTwoLines("본모습을 보여 주고 싶어도 바로 안 나온달까 ".repeat(2), NORMAL).text))
})
