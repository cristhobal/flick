// Dialogue in one line or two, never three, whatever the screen, the size chosen or how the
// file breaks it. The renderer only breaks a line when it runs out of picture, so the
// breaks are chosen here, before it is drawn, by measuring the words. No DOM in here:
// scripts/subtitle-fit.test.mjs.

/** Widths of Trebuchet MS Bold, upright or slanted (the wider), in hundredths of an em. */
const WIDTHS = new Map(
  Object.entries({
    28: "I", 30: " '", 32: "lł", 33: "iı", 37: "!(),-.:;¡‘’–·", 39: '"j', 40: "/", 41: "f", 43: "*ºª", 44: "?t¿", 45: "r", 46: "s", 48: "\\",
    49: "[]{}", 51: "Sc", 53: "Jz", 54: "g", 55: "LkvŁ", 56: "y", 57: "eoø", 58: "xß", 59: "#$+0123456789<=>EFP^_`abdhnu|~«»“”„€đ", 60: "Bpq",
    61: "CZ", 62: "R", 63: "A", 64: "D", 65: "KĐ", 66: "X", 67: "N", 68: "GHUVY", 69: "T", 70: "OØ", 71: "&", 73: "%—…", 77: "@Q", 78: "w",
    79: "M", 86: "m", 89: "æ", 93: "Wœ", 96: "Æ", 106: "Œ",
  }).flatMap(([width, letters]) => [...letters].map((letter) => /** @type {const} */ ([letter, Number(width) / 100])))
)
/** Letters as wide as they are tall. */
const WIDE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/u
/** Chinese and Japanese, written without spaces: a line may break between any two. */
const UNSPACED = /[\u2e80-\u312f\u31a0-\u9fff\uf900-\ufaff\uff00-\uff60]/u
/** Never first in a line. */
const CLOSING = /[、。，．！？：；」』）】〉》・ー]/u
/** Other alphabets: a little more than their average, as they come in another font. */
const OTHER = 0.72
/** The renderer's letter size counts the whole row; the em, which widths are shares of, is this much of it. */
const EM = 1 / 1.161

/** Shares of the picture's width: what reads at a glance, and what a longer line may take before its letters shrink. */
const EASY = 0.7
const MOST = 0.88

function letterWidth(/** @type {string} */ letter) {
  const known = WIDTHS.get(letter)
  if (known) return known
  if (WIDE.test(letter)) return 1
  const [base, ...marks] = letter.normalize("NFD")
  if (/\p{M}/u.test(base)) return 0
  return (marks.length > 0 && WIDTHS.get(base)) || OTHER
}

/** @typedef {{ word: string, width: number, gap: string, broken: boolean }} Piece  a word with the tags inside it, and what follows: its space, and whether the file breaks there */

/** The text as words. */
function pieces(/** @type {string} */ text) {
  /** @type {Piece[]} */
  const list = []
  let word = ""
  let width = 0
  const end = (/** @type {string} */ gap, broken = false) => {
    if (width > 0) {
      list.push({ word, width, gap, broken })
      word = ""
      width = 0
    } else if (list.length > 0) {
      // Nothing to see since the last word: its tags go with the next one.
      const last = list[list.length - 1]
      if (gap) last.gap = gap
      if (broken) last.broken = true
    }
  }
  for (const [part] of text.matchAll(/\{[^}]*\}|\\[Nnh]|\s+|[^\s\\{]|[\\{]/gu)) {
    if (part.length > 1 && part.startsWith("{")) word += part
    else if (part === "\\N") end(" ", true)
    else if (part === "\\n" || /^\s+$/.test(part)) end(" ")
    else if (part === "\\h") {
      word += part
      width += letterWidth(" ")
    } else {
      if (UNSPACED.test(part) && !CLOSING.test(part)) end("")
      word += part
      width += letterWidth(part)
      if (UNSPACED.test(part)) end("")
    }
  }
  end("")
  if (word && list.length > 0) list[list.length - 1].word += word
  return list
}

const SPACE = letterWidth(" ")
const widthOf = (/** @type {Piece[]} */ list) => list.reduce((sum, piece, i) => sum + piece.width + (i < list.length - 1 && piece.gap ? SPACE : 0), 0)
const written = (/** @type {Piece[]} */ list) => list.map((piece, i) => piece.word + (i < list.length - 1 ? piece.gap : "")).join("")
const plain = (/** @type {Piece | undefined} */ piece) => (piece?.word ?? "").replace(/\{[^}]*\}/g, "")
/** Where somebody starts to speak, when two do in the same subtitle. */
const SPEAKER = /^[-–—]/

/**
 * The text in one line or two, and how much smaller its letters must be to fit (1: as they are).
 * @param {string} text  with its tags
 * @param {number} size  the letter's height as a share of the picture's width
 */
export function fitTwoLines(text, size) {
  const list = pieces(text)
  if (list.length === 0) return { text, scale: 1 }
  const em = size * EM
  const whole = widthOf(list) * em
  // Two people speaking keep a line each.
  const turns = list.flatMap((piece, i) => (i > 0 && list[i - 1].broken && SPEAKER.test(plain(piece)) ? [i] : []))
  if (turns.length === 0 && whole <= EASY) return { text: written(list), scale: 1 }

  // The most even break, a little to the side of where the sentence takes a breath, or
  // where the file's author put it.
  let best = { at: 0, cost: Infinity, width: whole }
  for (let at = 1; at < list.length; at++) {
    if (turns.length > 0 && !turns.includes(at)) continue
    const first = widthOf(list.slice(0, at)) * em
    const second = widthOf(list.slice(at)) * em
    const width = Math.max(first, second)
    let cost = width
    if (/[.,;:!?…]["”»)]?$/.test(plain(list[at - 1]))) cost -= 0.06
    if (list[at - 1].broken) cost -= 0.06
    // Better the short one on top.
    if (first > second) cost += 0.01
    if (width > MOST) cost += width
    if (cost < best.cost) best = { at, cost, width }
  }
  if (best.at === 0) return { text: written(list), scale: Math.min(1, MOST / whole) }
  return {
    text: `${written(list.slice(0, best.at))}\\N${written(list.slice(best.at))}`,
    scale: Math.min(1, MOST / best.width),
  }
}
