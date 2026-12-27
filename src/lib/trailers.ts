// Which of a title's videos on TMDB is the trailer to play.
//
// TMDB files each one under a language and a country: "es" alone answers with Spain's
// only, Latin America's are under "es-MX" and have to be asked for by that name.

export interface TMDbVideo {
  key: string
  site: string
  type: string
  official: boolean
  name?: string
  iso_639_1?: string
  iso_3166_1?: string
}

/** What to ask TMDB for (`include_video_language`): the viewer's own, then English. */
export function videoLanguages(locale: string): string {
  return [...new Set([locale, locale.split("-")[0], "en", "null"])].join(",")
}

// "[Subtitulado]", "(SUB)", "[VOSE]" / "[Doblado]", "(DOB)", "Español Latino".
const SUBTITLED = /\bsub(s|t[ií]t\w*)?\b|\bvose?\b/i
const DUBBED = /\bdob(lad[oa])?\b|\blatino\b/i

/** Lower is better: the viewer's country, their language, English; in each, dubbed before subtitled. */
function rank(video: TMDbVideo, locale: string): number {
  const [language, country] = locale.split("-")
  const name = video.name ?? ""
  const spoken = video.iso_639_1 !== language ? (video.iso_639_1 === "en" ? 2 : 3) : video.iso_3166_1 === country ? 0 : 1
  const heard = SUBTITLED.test(name) ? 2 : DUBBED.test(name) ? 0 : 1
  return spoken * 100 + heard * 10 + (video.official ? 0 : 1)
}

export function pickTrailer(videos: TMDbVideo[] | undefined, locale: string): TMDbVideo | null {
  const trailers = (Array.isArray(videos) ? videos : []).filter((video) => video.site === "YouTube" && video.type === "Trailer")
  // Equals stay in TMDB's order, the newest first.
  return trailers.sort((a, b) => rank(a, locale) - rank(b, locale))[0] ?? null
}
