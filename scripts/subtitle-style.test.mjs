// Every film's dialogue in the same style; signs, songs and effects as they came.
import assert from "node:assert/strict"
import { test } from "node:test"
import { dialogueSize, dressHeader, fontsOf, lineDresser, readHeader, smallScreenBoost, splitAss, STYLE_BOTTOM, STYLE_TOP } from "../src/lib/subtitle-style.mjs"

const header = (styles, info = "PlayResX: 1920\nPlayResY: 1080\nScaledBorderAndShadow: yes") =>
  `[Script Info]\n${info}\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n${styles
    .map(([name, font = "Trebuchet MS", italic = 0, alignment = 2]) => `Style: ${name},${font},72,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,${italic},0,0,100,100,0,0,1,3,1,${alignment},60,60,50,1`)
    .join("\n")}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`
const line = (style, text, effect = "") => `Dialogue: 0,0:00:01.00,0:00:03.00,${style},,0,0,0,${effect},${text}`
const dress = (styles, ...lines) => lines.map(lineDresser(readHeader(header(styles)), { width: 1920, height: 1080 })).map(letters)
// What is said comes as two events: its shadow and, over it, the letters.
const letters = (dressed) => dressed.split("\n").at(-1)
const styleOf = (dressed) => dressed.split(",")[3]
const textOf = (dressed) => dressed.split(",").slice(9).join(",")
const field = (text, name, n) => text.split("\n").find((l) => l.startsWith(`Style: ${name},`)).split(",")[n]

test("the same share of the picture whatever the script's units", () => {
  const picture = { width: 1920, height: 1080 }
  const full = dressHeader(header([["Default"]]), picture)
  assert.equal(field(full, STYLE_BOTTOM, 1), "Trebuchet MS")
  assert.equal(field(full, STYLE_BOTTOM, 7), "-1")
  assert.equal(Number(field(full, STYLE_BOTTOM, 2)), 61.88) // 1080 × 16.5/288
  assert.equal(Number(field(full, STYLE_BOTTOM, 16)), 2.63)
  assert.equal(field(full, STYLE_BOTTOM, 21), "38")
  const small = dressHeader(header([["Default", "Arial"]], "PlayResX: 384\nPlayResY: 288\nScaledBorderAndShadow: yes"), picture)
  assert.equal(Number(field(small, STYLE_BOTTOM, 2)), 16.5)
  assert.equal(Number(field(small, STYLE_BOTTOM, 16)), 0.7)
  assert.equal(field(small, STYLE_BOTTOM, 21), "10")
})

test("a wide film's letters are as big as an episode's on the same screen", () => {
  const wide = { width: 1920, height: 800 }
  assert.ok(Math.abs(dialogueSize(wide) * 800 - 61.875) < 0.01)
  assert.equal(dialogueSize({ width: 1440, height: 1080 }), 16.5 / 288)
  assert.equal(dialogueSize({ width: 1920, height: 1080, size: 1.5 }), 24.75 / 288)
})

test("what is said gets our style, its italics and breaks kept", () => {
  const styles = [["Default"], ["Gen_Italics", "Trebuchet MS", -1], ["Gen_Main_Up", "Trebuchet MS", 0, 8], ["Dialogos"], ["Pensamientos", "Kaoruko Sans", -1]]
  const [a, b, c, d, e] = dress(styles,
    line("Default", "{\\fnComic\\fs90\\c&H00FF00&}Hola,\\N{\\i1}¿qué tal?{\\i0} ¡Bien!"),
    line("Gen_Italics", "pensando"), line("Gen_Main_Up", "arriba"), line("Dialogos", "{\\be0.8}{Hey!}Oigan"), line("Default", "{\\an8}también arriba"))
  assert.equal(styleOf(a), STYLE_BOTTOM)
  assert.equal(textOf(a), "{\\q2}Hola, {\\i1}¿qué tal?{\\i0} ¡Bien!")
  assert.equal(textOf(b), "{\\q2\\i1}pensando")
  assert.equal(styleOf(c), STYLE_TOP)
  assert.equal(textOf(d), "{\\q2}Oigan")
  assert.equal(styleOf(e), STYLE_TOP)
})

test("the shadow is as soft in any resolution, and nothing takes the bold away", () => {
  const script = "PlayResX: 384\nPlayResY: 288\nScaledBorderAndShadow: yes"
  const soft = (look, info = script) => textOf(lineDresser(readHeader(header([["Default"]], info)), look)(line("Default", "Hola"))).match(/blur([\d.]+)/)[1]
  assert.equal(soft({ width: 3840, height: 2160 }), "14")
  assert.equal(soft({ width: 1920, height: 800 }), "7") // as on an episode of the same width
  assert.equal(soft({ width: 16, height: 9 }), "7")
  // Counted in the file's dots, whatever quality is playing; a script that says which, keeps its own.
  assert.match(dressHeader(header([["Default"]]), { width: 3840, height: 1600 }), /\[Script Info\]\nLayoutResX: 3840\nLayoutResY: 1600\n/)
  const own = `${script}\nLayoutResX: 1280\nLayoutResY: 720`
  assert.equal(dressHeader(header([["Default"]], own), { width: 3840, height: 2160 }).match(/LayoutResY/g).length, 1)
  assert.equal(soft({ width: 3840, height: 2160 }, own), "4.67")
  const [said] = dress([["Default"]], line("Default", "{\\b1\\bord4}Oye{\\b0\\blur9}, {\\b}ven{\\r}!"))
  assert.equal(textOf(said), "{\\q2}Oye, ven{\\i0}!")
})

test("the shadow is another event, under the letters and in the same place", () => {
  const [under, over] = lineDresser(readHeader(header([["Default"]])), { width: 1920, height: 1080 })(line("Default", "Hola")).split("\n")
  assert.equal(under.split(",")[0], "Dialogue: 1000")
  assert.equal(over.split(",")[0], "Dialogue: 1001")
  assert.deepEqual(under.split(",").slice(1, 9), over.split(",").slice(1, 9))
  assert.equal(textOf(under), "{\\q2\\blur7\\1c&H000000&\\1a&H20&\\3a&H20&}Hola")
})

test("letters grow only where the picture is tiny", () => {
  const film = { width: 1920, height: 1080 }
  assert.equal(smallScreenBoost(film, 1080), 1)
  assert.equal(smallScreenBoost(film, 390), 1) // a phone on its side
  assert.equal(smallScreenBoost(film, 219), 1.2) // upright
  assert.equal(smallScreenBoost({ width: 1920, height: 800 }, 163), 1.2) // the same, a wide film
  assert.equal(smallScreenBoost(film, 0), 1)
})

test("signs, songs and effects are left exactly as they came", () => {
  const styles = [["Default"], ["Signs"], ["Cart_A_Tre"], ["Gen_Nota"], ["OS"], ["OP-R"], ["Opening - Traducción"], ["Kanata Haluka", "X", 0, 8], ["Kanata Haluka - TL"]]
  for (const kept of [
    line("Signs", "SALIDA"), line("Cart_A_Tre", "Episodio 1"), line("Gen_Nota", "nota"), line("OS", "Hospital"), line("OP-R", "la la"),
    line("Opening - Traducción", "canción"), line("Kanata Haluka", "sora"), line("Kanata Haluka - TL", "cielo"),
    line("Default", "{\\pos(300,200)}Bar"), line("Default", "{\\an5}centro"), line("Default", "{\\move(1,2,3,4)}x"), line("Default", "{\\p1}m 0 0 l 1 1"),
    line("Default", "{\\k20}la{\\k30}la"), line("Default", "x", "Banner;20"),
  ]) assert.equal(dress(styles, kept)[0], kept)
})

test("old SSA scripts, and ones without styles", () => {
  const ssa = "[Script Info]\nPlayResY: 480\n\n[V4 Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, TertiaryColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, AlphaLevel, Encoding\nStyle: *Default,Arial,30,16777215,255,0,0,0,0,1,2,1,2,10,10,10,0,0\nStyle: Arriba,Arial,30,16777215,255,0,0,0,0,1,2,1,6,10,10,10,0,0\n\n[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  const dresser = lineDresser(readHeader(ssa), { width: 16, height: 9 })
  assert.equal(styleOf(dresser("Dialogue: Marked=0,0:00:01.00,0:00:02.00,*Default,,0,0,0,,Hola")), STYLE_BOTTOM)
  assert.equal(styleOf(dresser("Dialogue: Marked=0,0:00:01.00,0:00:02.00,Arriba,,0,0,0,,Hola")), STYLE_TOP)
  assert.equal(field(dressHeader(ssa, { width: 16, height: 9 }), STYLE_BOTTOM, 12), "2")
  assert.equal(field(dressHeader(ssa, { width: 16, height: 9 }), STYLE_TOP, 12), "6")
  assert.match(dressHeader("[Script Info]\n\n[Events]", { width: 16, height: 9 }), /\[V4\+ Styles\]\nFormat: .*\nStyle: VICIO,Trebuchet MS/)
})

test("only the fonts in use are asked for", () => {
  const { header: head, lines } = splitAss(`${header([["Default"], ["Signs", "Gandhi Sans"], ["OP", "Mincho"]])}\n${line("Default", "Hola")}\n${line("Signs", "{\\fnKaoruko}Bar")}`)
  const dressed = lines.map(lineDresser(readHeader(head), { width: 16, height: 9 }))
  assert.deepEqual(fontsOf(dressHeader(head, { width: 16, height: 9 }), dressed).sort(), ["Gandhi Sans", "Kaoruko", "Trebuchet MS"])
})
