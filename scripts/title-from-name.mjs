// The title and year in a file's or a folder's name, to look it up in TMDB.
//
//   Logan Wolverine (2017)                 → Logan Wolverine, 2017
//   Logan.Wolverine.2017.1080p-dual-lat    → Logan Wolverine, 2017
//   [Grupo] Your Name [BD 1080p]           → Your Name

/** What releases write after the title: from the first of these on, it isn't the title. */
const RELEASE = /(?<![\p{L}\p{N}])(?:\d{3,4}[pi]|4k|uhd|hdr(?:10)?|10bits?|[xh][ .]?26[45]|hevc|xvid|divx|av1|blu-?ray|b[dr]-?rip|bd|dvd-?rip|dvd|web-?(?:dl|rip)|hdtv|hd-?rip|remux|e?ac3|dts|aac|truehd|atmos)(?![\p{L}\p{N}])/iu
const YEAR = /(?<=[\p{L}\p{N}!?.)\]'’ ][ ([-]+)((?:19|20)\d{2})(?![\p{L}\p{N}])/gu

const tidy = (title) => title.replace(/\s{2,}/g, " ").replace(/^[\s\-–—._,]+|[\s\-–—_,([]+$/g, "")

export function titleFromName(name) {
  const plain = name.match(/^(.*?)\s*\((\d{4})\)\s*$/)
  if (plain && plain[1]) return { title: plain[1].trim(), year: Number(plain[2]) }

  // Dots or underscores instead of spaces.
  let text = /\s/.test(name.trim()) ? name : name.replace(/[._]+/g, " ")
  text = text.replace(/^\s*\[[^\]]*\]\s*(?=\S)/, "")
  const release = text.search(RELEASE)
  const head = release > 0 ? text.slice(0, release) : text
  // The last one: "Blade Runner 2049 2017", "2001 Odisea del espacio 1968".
  const year = [...head.matchAll(YEAR)].at(-1)
  // Without anything else of a release's name, a number may well be the title's ("Blade Runner 2049").
  const dated = year && (release > 0 || /[([]$/.test(head.slice(0, year.index)) || text !== name)
  const title = tidy(dated ? head.slice(0, year.index) : head)
  return title ? { title, year: dated ? Number(year[1]) : 0 } : { title: name.trim(), year: 0 }
}
