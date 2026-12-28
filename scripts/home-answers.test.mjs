// node --test scripts/home-answers.test.mjs
// The keys of the home page's answers have to be the very requests src/lib/tmdb.ts makes:
// these tests run it against them.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { buildHomeAnswers, handleHome, LOCALES } from "./home-answers.mjs"

const src = new URL("../src/", import.meta.url)
// Vite's part: the `@/` alias and the build's constants.
registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@/")) return next(specifier, context)
    return { url: new URL(specifier.slice(2) + (/\.mjs$/.test(specifier) ? "" : ".ts"), src).href, shortCircuit: true }
  },
  load(url, context, next) {
    if (!url.startsWith(src.href) || !url.endsWith(".ts")) return next(url, context)
    const source = readFileSync(fileURLToPath(url), "utf8").replaceAll("import.meta.env", "globalThis.__env")
    return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true }
  },
})
globalThis.__env = { PUBLIC_TMDB_TOKEN: "x.eyJhdWQiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZiJ9.x" }
globalThis.window = {}
const tmdb = await import("../src/lib/tmdb.ts")
const { TMDB_LOCALES } = await import("../src/i18n/translations.ts")

const item = (id, more) => ({ id, title: `T${id}`, poster_path: `/p${id}.jpg`, backdrop_path: `/b${id}.jpg`, genre_ids: [28], adult: false, ...more })
/** A small TMDB: movies 1–30, series 100–130, anime 200–230. */
function fakeTmdb(endpoint) {
  const { pathname: path, searchParams: query } = new URL(endpoint, "https://tmdb")
  const page = (from, count, more) => ({ page: 1, total_pages: 9, total_results: 99, results: Array.from({ length: count }, (_, i) => item(from + i, more)) })
  if (path.startsWith("/genre/")) return { genres: [{ id: 28, name: "Acción" }] }
  if (path === "/trending/all/week") return { ...page(1, 10, { media_type: "movie" }), results: [...page(1, 10, { media_type: "movie" }).results, ...page(100, 10, { media_type: "tv" }).results, item(900, { media_type: "person" })] }
  if (path === "/discover/tv") return page(query.has("with_genres") ? 210 : 200, 20)
  if (/^\/(tv\/|trending\/tv)/.test(path) && !/\d/.test(path)) return page(path.includes("top") ? 110 : 100, 20)
  if (!/\d/.test(path)) return page(path.includes("top") ? 11 : 1, 20)
  const group = path.match(/^\/tv\/episode_group\/g(\d+)$/)
  if (group) return { id: `g${group[1]}`, groups: [1, 2, 3].map((order) => ({ name: `Parte ${order}`, order, episodes: [{ id: order, name: "largo" }] })) }
  const id = Number(path.match(/\d+/)[0])
  return {
    ...item(id), overview: "o", runtime: 100, homepage: "x", number_of_seasons: 1, number_of_episodes: 24, seasons: [{ season_number: 1, name: "Temporada 1", overview: "largo" }],
    episode_groups: { results: id % 2 ? [{ id: `g${id}`, name: "TV", type: 7, group_count: 3, episode_count: 24 }] : [] },
    videos: { results: [{ key: "k", site: "YouTube", type: "Trailer", iso_639_1: "es", iso_3166_1: "MX", official: true }] },
  }
}

test("la página no pide nada más a TMDB para mostrar el inicio", async () => {
  assert.deepEqual([...LOCALES].sort(), Object.values(TMDB_LOCALES).sort())
  const home = await buildHomeAnswers("es-MX", async (endpoint) => fakeTmdb(endpoint))
  assert.equal(home.missing, 0)
  const direct = []
  globalThis.fetch = async (url) => (direct.push(String(url)), new Response(JSON.stringify(fakeTmdb(String(url).replace("https://api.themoviedb.org/3", "")))))
  window.__vicioHome = { language: "es-MX", response: Promise.resolve(new Response(JSON.stringify(home))) }

  const lang = "es"
  await tmdb.loadHomeAnswers(lang)
  await tmdb.fetchGenres(lang)
  const pages = await Promise.all([
    tmdb.fetchPopular("movie", 1, lang), tmdb.fetchNowPlaying(1, lang), tmdb.fetchTrending("movie", 1, lang), tmdb.fetchTopRated("movie", 1, lang),
    tmdb.fetchPopular("tv", 1, lang), tmdb.fetchTvTrending(1, lang), tmdb.fetchTvTopRated(1, lang),
    tmdb.fetchAnime(1, lang), tmdb.fetchAnimeByGenre(1, lang), tmdb.fetchAnimeTopRated(1, lang), tmdb.fetchTrendingAll(1, lang),
  ])
  const [popular, now, trending, top, tv, tvTrending, tvTop, anime, animeGenre, animeTop, all] = pages.map(({ items }) => items)
  for (const { id } of [popular, now, trending, top].flat()) assert.equal((await tmdb.fetchDetail(id, "movie", lang)).runtime, 100)
  const first = (...rows) => [...new Set(rows.flat().map(({ id }) => id))].slice(0, 20)
  for (const id of [...first(tv, tvTrending, tvTop), ...first(anime, animeGenre, animeTop)]) {
    const detail = await tmdb.fetchDetail(id, "tv", lang)
    const seasons = await tmdb.fetchTvEpisodeGroupSeasons(id, detail.number_of_episodes, detail.number_of_seasons, lang, {}, true)
    assert.deepEqual(seasons.map(({ title }) => title), id % 2 ? ["Parte 1", "Parte 2", "Parte 3"] : [])
  }
  for (const { id, media_type: type } of all.filter((title) => title.media_type !== "person")) {
    const { trailerUrl } = await tmdb.fetchDetailWithVideos(id, type, lang)
    assert.match(trailerUrl, /embed\/k\?/)
  }
  assert.deepEqual(direct, [])

  // The second part: the page of any of those titles opens without asking for anything.
  globalThis.fetch = async (url) => (direct.push(String(url)), new Response(JSON.stringify({ titles: home.titles })))
  await tmdb.loadTitleAnswers(lang)
  assert.deepEqual(direct.splice(0), ["/api/home?language=es-MX&part=titles"])
  for (const title of Object.keys(home.titles)) {
    const [type, id] = title.split("/")
    const { detail, trailerUrl } = await tmdb.fetchCreativeCredits(Number(id), type, lang)
    assert.equal(detail.runtime, 100)
    assert.match(trailerUrl, /embed\/k\?/)
  }
  assert.deepEqual(direct, [])
  globalThis.fetch = async (url) => (direct.push(String(url)), new Response(JSON.stringify(fakeTmdb(String(url).replace("https://api.themoviedb.org/3", "")))))

  // A title's page needs the episodes themselves: those do come from TMDB, with no
  // header that would make the browser ask for permission first.
  assert.equal((await tmdb.fetchTvEpisodeGroupSeasons(101, 24, 1, lang))[0].episodes[0].name, "largo")
  assert.deepEqual(direct, ["https://api.themoviedb.org/3/tv/episode_group/g101?language=es-MX&api_key=0123456789abcdef0123456789abcdef"])
})

test("si un título falla queda para la página; sin las listas no hay respuesta", async () => {
  const home = await buildHomeAnswers("es-MX", async (endpoint) => {
    if (endpoint.startsWith("/movie/7?")) throw new Error("TMDB 500")
    return fakeTmdb(endpoint)
  })
  assert.equal(home.missing, 1)
  assert.equal("/movie/7?language=es-MX" in home.answers, false)
  await assert.rejects(buildHomeAnswers("es-MX", async () => { throw new Error("TMDB 500") }))
})

test("una sola preparación para muchas visitas, y ninguna para otros idiomas", async () => {
  let builds = 0
  let fail = true
  const build = async (language) => {
    builds++
    if (fail) throw new Error("TMDB 500")
    return { language, answers: { a: 1 }, missing: 0 }
  }
  const server = createServer((req, res) => handleHome(req, res, build))
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { fetch: ask } = await import("node:http").then(({ get }) => ({
    fetch: (path) => new Promise((resolve) => get({ port: server.address().port, path }, (res) => { res.resume(); res.on("end", () => resolve(res)) })),
  }))
  const error = console.error
  console.error = () => {}
  try {
    assert.equal((await ask("/api/home?language=xx-XX")).statusCode, 400)
    assert.equal((await ask("/api/home?language=fr-FR")).statusCode, 502)
    fail = false
    const answers = await Promise.all(Array.from({ length: 5 }, () => ask("/api/home?language=fr-FR")))
    assert.deepEqual(answers.map(({ statusCode }) => statusCode), [200, 200, 200, 200, 200])
    assert.match(answers[0].headers["vercel-cdn-cache-control"], /stale-while-revalidate/)
    assert.equal(builds, 2)
  } finally {
    console.error = error
    server.close()
  }
})
