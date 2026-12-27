// Which language a subtitle track is REALLY in, read from its text instead of its tags.
// Rips often carry no language tag, the wrong one, or a site name as the title; the
// text itself says what it is. No dependencies: writing system first (Japanese, Korean,
// Cyrillic… are unmistakable), then the share of each language's most common words
// for the Latin-script ones, and, for Spanish, Spain vs Latin American by the forms
// only one of them uses (vosotros/habéis vs ustedes/ahorita).

// Frequent words that are distinctive enough to tell close languages apart: a word
// common to two of them (e.g. "que" in Spanish/Portuguese/French) is left out.
const WORDS = {
  spa: "el la los las del al lo es está están y pero por para con sin qué cómo cuándo dónde yo tú él ella usted nosotros muy bien sí también ahora aquí eso esto hay ser hacer tengo tiene puedo puedes vamos nada todo algo señor gracias porque cuando entonces siempre nunca hasta",
  por: "não você vocês é uma um isso isto está estão eu ele ela nós muito bem sim também agora aqui ser fazer tenho tem posso pode vamos nada tudo algo senhor obrigado obrigada porque quando então sempre nunca até ao à do da dos das com sem",
  eng: "the and you to is it that of what this in have for not with be are was my me your we he she they do don't can just know there here yeah okay right all get go got no yes oh",
  fre: "le la les et est je tu il elle nous vous ils pas ne ce c'est qu'est-ce un une des du au aux mais avec pour sur dans très oui non merci monsieur bien tout rien quoi",
  ita: "il lo la gli le e è non che di un una per con sono sei ma cosa come questo quello bene sì grazie signore tutto niente anche ancora perché qui adesso",
  ger: "der die das und ist nicht ich du er sie wir ihr es ein eine zu mit auf für was wie ja nein danke bitte aber auch noch hier jetzt schon kann",
  dut: "de het een en is niet ik jij je hij zij wij we jullie van op voor wat hoe ja nee dank maar ook nog hier nu al kan",
  pol: "nie jest się to że jak co tak na do ja ty on ona my wy oni ale czy już tylko mnie mi tego tu dlaczego dziękuję teraz",
  cze: "je se na to že ne já ty on ona my vy oni co jak ale tak už jsem jsi jsou byl bylo tady teď proč děkuji ano jo něco nic mě tě",
  hrv: "je se na da ne ja ti on ona mi vi oni što kako ali tako već sam si su bio ovdje sada zašto hvala nešto ništa me te",
  tur: "bir ve bu da de ne için ben sen o biz siz onlar değil var yok çok ama evet hayır teşekkürler şimdi burada",
  dan: "jeg du han hun vi det er ikke og at en et til på med for som har var men så hvad hvorfor her nu jo nej tak kan skal vil være også mig dig sig noget nogen meget efter sådan",
  swe: "jag du han hon vi det är inte och att en ett till på med för som har var men så vad varför här nu ja nej tack kan ska vill vara också mig dig sig något någon mycket efter",
  nob: "jeg du han hun vi det er ikke og at en et til på med for som har var men så hva hvorfor her nå ja nei takk kan skal vil være også meg deg seg noe noen mye etter sånn",
  fin: "minä sinä hän me te he se on ei ja että mutta mitä miksi missä kun nyt tässä täällä kiitos kyllä joo en et olen olet oli ole tämä",
  hun: "a az és hogy nem van egy is de már csak még meg mi te ő én mit miért itt most igen köszönöm vagy lesz volt",
  rum: "și să nu este e în la cu pe de ce că eu tu el ea noi voi mai dar da mulțumesc acum aici asta ești sunt fost",
  ind: "yang dan di ke dari ini itu tidak aku kamu dia kami kita mereka apa ada akan sudah bisa saja untuk dengan tapi ya terima kasih sekarang",
  fil: "ang ng mga sa na ay ako ikaw siya kami tayo sila hindi oo salamat ano bakit dito ngayon lang naman po ko mo niya",
  cat: "és els les amb per però què com jo tu ell ella nosaltres molt bé sí també ara aquí això res tot gràcies perquè quan sempre mai fins",
  baq: "eta da ez bat hau hori zer nola ni zu gu baina bai eskerrik asko orain hemen dut duzu naiz zara dago dira",
  glg: "o a os as non é eu ti el ela nós moi ben si tamén agora aquí iso isto nada todo grazas porque cando sempre nunca ata coa co unha",
}
// A word in two or more lists tells nothing apart: dropped from all of them.
const SHARED = (() => {
  const seen = new Map()
  for (const list of Object.values(WORDS)) for (const word of new Set(list.split(" "))) seen.set(word, (seen.get(word) || 0) + 1)
  return new Set([...seen].filter(([, n]) => n > 1).map(([word]) => word))
})()
const WORD_SETS = Object.fromEntries(Object.entries(WORDS).map(([lang, list]) => [lang, new Set(list.split(" ").filter((w) => !SHARED.has(w)))]))

// Script → language, for the ones a writing system settles by itself.
const SCRIPTS = [
  ["jpn", /[぀-ヿ]/g], // hiragana/katakana (checked before Han)
  ["kor", /[가-힯]/g],
  ["chi", /[一-鿿]/g],
  ["rus", /[Ѐ-ӿ]/g], // Cyrillic (Ukrainian/Bulgarian read as Russian is fine here)
  ["ara", /[؀-ۿ]/g],
  ["heb", /[֐-׿]/g],
  ["gre", /[Ͱ-Ͽ]/g],
  ["tha", /[฀-๿]/g],
  ["hin", /[ऀ-ॿ]/g],
]

// Whole words only; \b doesn't work next to accented letters, hence the lookarounds.
const SPAIN = /(?<!\p{L})(vosotr[oa]s|vuestr[oa]s?|os|habéis|tenéis|sois|estáis|podéis|queréis|sabéis|vais|venís|decís|hacéis|vale|tío|tía|joder|gilipollas|ordenador|coche|móvil|\p{L}+(?:áis|éis))(?!\p{L})/gu
const LATIN = /(?<!\p{L})(ustedes|ahorita|acá|carro|computadora|celular|chamaco|güey|platicar|manejar|lindo|linda|chévere|plata|apúrate|apúrense|siéntense|váyanse|cállense)(?!\p{L})/gu

// Plain dialogue lines from SRT/ASS/WebVTT text: no timings, styles or tags.
export function subtitleText(raw) {
  const lines = []
  for (const line of String(raw).split(/\r?\n/)) {
    let text = line
    if (/^Dialogue:/i.test(text)) text = text.split(",").slice(9).join(",")
    else if (/^\s*(\d+|\d[\d:.,]+ --> .*|WEBVTT.*|\[.*\]|[A-Za-z]+:.*)\s*$/.test(text)) continue
    text = text.replace(/\u0000/g, "").replace(/\{[^}]*\}/g, "").replace(/<[^>]+>/g, "").replace(/\\[Nnh]/g, " ").trim()
    if (text) lines.push(text)
  }
  return lines.join("\n")
}

// Spain vs Latin American Spanish from the forms only one of them uses; "" if unclear.
// Also used on transcripts of Spanish audio.
export function spanishVariant(text) {
  const lower = String(text).toLowerCase()
  const spain = (lower.match(SPAIN) || []).length
  const latin = (lower.match(LATIN) || []).length
  if (spain >= 3 && spain >= latin * 2) return "espana"
  if (latin >= 3 && latin >= spain * 2) return "latino"
  return ""
}

// → { language, variant, confidence, words } or null when there's too little text to say.
export function detectLanguage(raw) {
  const text = subtitleText(raw)
  if (text.length < 40) return null
  const letters = (text.match(/\p{L}/gu) || []).length || 1
  for (const [lang, pattern] of SCRIPTS) {
    const count = (text.match(pattern) || []).length
    if (count / letters <= 0.3) continue
    const ukrainian = lang === "rus" && (text.match(/[іїєґІЇЄҐ]/g) || []).length / count > 0.02
    return { language: ukrainian ? "ukr" : lang, variant: "", confidence: 1, words: count }
  }
  // Vietnamese: Latin letters, but its own diacritics are everywhere.
  if ((text.match(/[ơưđạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/giu) || []).length / letters > 0.05) {
    return { language: "vie", variant: "", confidence: 1, words: letters }
  }
  const words = text.toLowerCase().match(/[\p{L}']+/gu) || []
  // Too little text (a forced track with a dozen signs) says nothing reliable.
  if (words.length < 150) return null
  const scores = Object.entries(WORD_SETS)
    .map(([lang, set]) => [lang, words.reduce((sum, word) => sum + (set.has(word) ? 1 : 0), 0)])
    .sort((a, b) => b[1] - a[1])
  const [[best, top], [, second]] = scores
  // Needs real support (≥ 8% of all words) and a clear lead over the runner-up.
  if (top / words.length < 0.06 || top < second * 1.6) return null
  const variant = best === "spa" ? spanishVariant(text) : ""
  return { language: best, variant, confidence: Math.min(1, (top - second) / top), words: words.length }
}
