// Everything VICIO WEB's home page asks TMDB before it appears, in one answer: some 200
// requests that every visitor used to make one after another (over 6 s). api/home.js serves
// it and Vercel's network keeps it, so a visit gets it at once.
//
//   GET /api/home?language=es-MX  →  { language, answers: { "/movie/popular?language=…": …, … } }
//   GET /api/home?language=es-MX&part=titles  →  { language, titles: { "movie/603": …, … } }
//
// The second one is for behind: the details, credits and trailers of those titles, so their
// pages open complete (src/lib/library-ahead.ts).
//
// The keys are the very requests src/lib/tmdb.ts makes (loadHomeAnswers): the page works the
// same with or without this, and asks TMDB itself for whatever is missing here. Each answer
// is cut down to the fields the page reads.
import { seasonGroups } from "../src/lib/season-groups.mjs"
import { trimCredits } from "./title-details.mjs"

const TMDB = "https://api.themoviedb.org/3"
/** TMDB_LOCALES in src/i18n/translations.ts. */
export const LOCALES = ["en-US", "es-MX", "fr-FR", "hi-IN", "zh-CN"]
const FRESH_MS = 60 * 60 * 1000
const AT_ONCE = 14
const TIMEOUT_MS = 8_000
/** Cards in a home row, and some more: which ones make it is for the page to decide. */
const SHOWS = 26
/** The page opens on one of these at random (pickHeroItem in src/lib/use-tmdb.ts). */
const HEROES = 24

const pick = (value, fields) => Object.fromEntries(fields.filter((field) => value?.[field] !== undefined).map((field) => [field, value[field]]))
const ITEM = ["id", "title", "name", "original_title", "original_name", "poster_path", "backdrop_path", "overview", "vote_average", "release_date", "first_air_date", "genre_ids", "media_type", "original_language", "popularity"]
const DETAIL = [
  "id", "title", "name", "original_title", "original_name", "poster_path", "backdrop_path", "overview", "vote_average", "release_date", "first_air_date",
  "runtime", "episode_run_time", "genres", "spoken_languages", "created_by", "production_companies", "networks", "production_countries", "number_of_seasons",
  "number_of_episodes", "status", "popularity", "tagline", "vote_count", "original_language",
]
const trimPage = (page) => ({ ...pick(page, ["page", "total_pages", "total_results"]), results: (page.results ?? []).map((item) => pick(item, ITEM)) })
const trimDetail = (detail) => ({
  ...pick(detail, DETAIL),
  ...(detail.last_episode_to_air ? { last_episode_to_air: pick(detail.last_episode_to_air, ["runtime"]) } : {}),
  ...(detail.seasons ? { seasons: detail.seasons.map((season) => pick(season, ["id", "name", "season_number", "episode_count", "air_date"])) } : {}),
})
const trimVideos = (videos) => ({ results: (videos?.results ?? []).filter(({ site, type }) => site === "YouTube" && type === "Trailer").map((video) => pick(video, ["key", "site", "type", "official", "name", "iso_639_1", "iso_3166_1"])) })

/** The lists the home page is made from (publishInitialContent in src/lib/use-tmdb.ts). */
const lists = (language) => ({
  popular: `/movie/popular?language=${language}&page=1`,
  nowPlaying: `/movie/now_playing?language=${language}&page=1`,
  trending: `/trending/movie/week?language=${language}&page=1`,
  topRated: `/movie/top_rated?language=${language}&page=1`,
  popularTv: `/tv/popular?language=${language}&page=1`,
  trendingTv: `/trending/tv/week?language=${language}&page=1`,
  topRatedTv: `/tv/top_rated?language=${language}&page=1`,
  anime: `/discover/tv?language=${language}&page=1&with_keywords=210024&sort_by=popularity.desc`,
  animeGenre: `/discover/tv?language=${language}&page=1&with_genres=16&with_origin_country=JP&sort_by=popularity.desc`,
  animeTopRated: `/discover/tv?language=${language}&page=1&with_keywords=210024&sort_by=vote_average.desc&vote_count.gte=100`,
  trendingAll: `/trending/all/week?language=${language}&page=1`,
})

/** videoLanguages in src/lib/trailers.ts, as the page writes it in a request. */
const videoLanguages = (language) => encodeURIComponent([...new Set([language, language.split("-")[0], "en", "null"])].join(","))

export async function askTmdb(endpoint) {
  const token = process.env.PUBLIC_TMDB_TOKEN?.trim()
  if (!token) throw new Error("PUBLIC_TMDB_TOKEN is missing")
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(TMDB + endpoint, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (response.ok) return response.json()
    if (response.status !== 429 || attempt === 3) throw new Error(`TMDB ${response.status}`)
    await new Promise((resolve) => setTimeout(resolve, (Number(response.headers.get("Retry-After")) || 0.5 * 2 ** attempt) * 1000))
  }
}

/** @returns {{ language, answers, titles, missing: number }} Throws if TMDB doesn't even give the lists. */
export async function buildHomeAnswers(language, ask = askTmdb) {
  const answers = {}
  const pages = {}
  let missing = 0
  const paths = lists(language)
  const lots = {}
  await Promise.all([
    ...Object.entries(paths).map(async ([name, path]) => {
      const page = trimPage(await ask(path))
      answers[path] = page
      lots[name] = page.results
    }),
    ...["movie", "tv"].map(async (type) => {
      const path = `/genre/${type}/list?language=${language}`
      answers[path] = await ask(path)
    }),
  ])

  const unique = (...rows) => [...new Map(rows.flat().filter((item) => item.poster_path).map((item) => [item.id, item])).values()]
  const anime = unique(lots.anime, lots.animeGenre, lots.animeTopRated)
  const animeIds = new Set([lots.anime, lots.animeGenre, lots.animeTopRated].flat().map(({ id }) => id))
  const series = unique(lots.popularTv, lots.trendingTv, lots.topRatedTv).filter(({ id }) => !animeIds.has(id))
  const heroes = [...lots.trendingAll, ...lots.trending.map((item) => ({ media_type: "movie", ...item }))]
    .filter((item) => item.backdrop_path && (item.media_type === "movie" || item.media_type === "tv"))
    .slice(0, HEROES)

  /** "movie/603" → what of it the page wants, besides its details. */
  const titles = new Map()
  const want = (type, id, what = {}) => titles.set(`${type}/${id}`, { ...titles.get(`${type}/${id}`), ...what })
  for (const { id } of unique(lots.popular, lots.nowPlaying, lots.trending, lots.topRated)) want("movie", id)
  for (const { id } of [...series.slice(0, SHOWS), ...anime.slice(0, SHOWS)]) want("tv", id, { seasons: true })
  for (const { id, media_type } of heroes) want(media_type, id, { videos: true })

  const videos = videoLanguages(language)
  const load = async ([title, { seasons, videos: withVideos }]) => {
    const append = [seasons && "episode_groups", "credits", "videos"].filter(Boolean).join(",")
    const { episode_groups: groups, videos: trailers, credits, ...detail } = await ask(`/${title}?language=${language}&append_to_response=${append}&include_video_language=${videos}`)
    answers[`/${title}?language=${language}`] = trimDetail(detail)
    pages[title] = { ...trimDetail(detail), credits: trimCredits(credits), videos: trimVideos(trailers) }
    if (withVideos) answers[`/${title}/videos?language=${language}&include_video_language=${videos}`] = trimVideos(trailers)
    if (!seasons) return
    answers[`/${title}/episode_groups`] = { results: (groups?.results ?? []).map((group) => pick(group, ["id", "name", "type", "group_count", "episode_count"])) }
    // As fetchTvEpisodeGroupSeasons does: the first group with more seasons than TMDB's own.
    const count = detail.number_of_seasons ?? 1
    for (const { id } of seasonGroups(groups?.results, detail.number_of_episodes || 0, count)) {
      const group = await ask(`/tv/episode_group/${id}?language=${language}`)
      const found = (group.groups ?? []).filter(({ episodes }) => episodes?.length > 0)
      // Only the seasons' names, not their episodes: apart from the whole answer.
      answers[`outline /tv/episode_group/${id}?language=${language}`] = { id, groups: found.map(({ name, order }) => ({ name, order, episodes: [{}] })) }
      if (found.length > Math.max(1, count)) break
    }
  }
  const queue = [...titles]
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      // A title that fails is left for the page to ask for.
      while (queue.length > 0) await load(queue.shift()).catch(() => missing++)
    })
  )
  return { language, answers, titles: pages, missing }
}

/** language → { at, home: Promise }: one function serves many requests. */
const built = new Map()

export async function handleHome(req, res, build = buildHomeAnswers) {
  const query = new URL(req.url, "http://home").searchParams
  const language = query.get("language")
  const part = query.get("part") === "titles" ? "titles" : "answers"
  if (req.method !== "GET" || !LOCALES.includes(language)) {
    res.statusCode = 400
    return res.end()
  }
  let known = built.get(language)
  if (!known || Date.now() - known.at > FRESH_MS) {
    known = { at: Date.now(), home: build(language) }
    built.set(language, known)
    known.home.then(({ missing }) => missing > 0 && built.delete(language), () => built.delete(language))
  }
  try {
    const home = await known.home
    res.setHeader("Content-Type", "application/json; charset=utf-8")
    // Vercel's network answers with the copy it has and renews it behind. An incomplete one, soon.
    res.setHeader("Vercel-CDN-Cache-Control", home.missing > 0 ? "max-age=60, stale-while-revalidate=600" : "max-age=3600, stale-while-revalidate=2592000")
    res.setHeader("Cache-Control", "public, max-age=300")
    res.end(JSON.stringify({ language, [part]: home[part] }))
  } catch (error) {
    console.error(error)
    res.statusCode = 502
    res.setHeader("Cache-Control", "no-store")
    res.end()
  }
}
