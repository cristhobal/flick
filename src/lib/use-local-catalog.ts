/* eslint-disable react-hooks/set-state-in-effect */
// Development-only data source: reads the local movie library scanned by
// scripts/local-media-server.mjs (via /api/local-library) and matches each file
// against TMDB just for metadata (poster, backdrop, overview, genres, cast lookups
// stay data-driven through movie.tmdbId). Playback always points at the local file
// through /api/local-video/*, never at a YouTube trailer. Only used when
// import.meta.env.DEV is true — see use-catalog.ts.
import { useCallback, useEffect, useRef, useState } from "react"
import type { Movie, Category } from "@/lib/data"
import { searchMulti, fetchDetail, fetchTvSeasonEpisodes, fetchTvEpisodeGroupSeasons, mapGenres, type TMDbMovie, type TMDbMovieDetail, type TMDbEpisode } from "@/lib/tmdb"
import { toMovie, type LibraryUnavailable, type TMDbState } from "@/lib/use-tmdb"
import { useI18n } from "@/i18n/I18nProvider"
import { startProgressSync } from "@/lib/progress-sync"
import type { Lang } from "@/i18n/translations"

const VIDEO_API_PREFIX = "/api/local-video/"
const MATCH_CONCURRENCY = 4

interface LocalMovieEntry { id: string; relPath: string; title: string; year: number }
interface LocalEpisodeEntry { id: string; relPath: string; season: number; episode: number; title: string }
interface LocalShowEntry { id: string; title: string; year: number; episodes: LocalEpisodeEntry[] }
interface LocalLibraryResponse {
  movies: LocalMovieEntry[]
  series: LocalShowEntry[]
  animeMovies: LocalMovieEntry[]
  animeSeries: LocalShowEntry[]
  error?: string
  /** Set by the server when the library's folder (its disk) isn't there. */
  code?: "library-unavailable"
}

// While the library can't be reached the app checks again on its own this often.
const UNAVAILABLE_RETRY_MS = 10_000

function localVideoUrl(relPath: string): string {
  return `${VIDEO_API_PREFIX}${encodeURIComponent(relPath)}`
}

// Local files don't have a TMDB id until matched — give unmatched ones a stable
// negative pseudo-id derived from their path so they stay unique and truthy.
function pseudoId(relPath: string): number {
  let hash = 0
  for (let i = 0; i < relPath.length; i++) {
    hash = (hash * 31 + relPath.charCodeAt(i)) | 0
  }
  return -Math.abs(hash) - 1
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await mapper(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

function fallbackTMDbMovie(local: { id: string; title: string; year: number }, mediaType: "movie" | "tv"): TMDbMovie {
  return {
    id: pseudoId(local.id),
    title: local.title,
    name: local.title,
    poster_path: null,
    backdrop_path: null,
    overview: "",
    vote_average: 0,
    release_date: local.year ? `${local.year}-01-01` : "",
    first_air_date: local.year ? `${local.year}-01-01` : "",
    genre_ids: [],
    original_language: "",
    popularity: 0,
    media_type: mediaType,
  }
}

async function findTmdbMatch(title: string, year: number, mediaType: "movie" | "tv", lang: Lang): Promise<TMDbMovie | null> {
  try {
    const results = await searchMulti(title, 1, lang)
    const candidates = results.filter((item) => (item.media_type || "movie") === mediaType)
    if (candidates.length === 0) return null
    if (year) {
      const dated = candidates.find((item) => {
        const date = item.release_date || item.first_air_date || ""
        return date.startsWith(String(year))
      })
      if (dated) return dated
    }
    return candidates[0]
  } catch {
    return null
  }
}

async function buildMovie(
  local: LocalMovieEntry,
  type: Movie["type"],
  lang: Lang,
  translate: (key: string) => string
): Promise<Movie> {
  const mediaType = "movie"
  const match = await findTmdbMatch(local.title, local.year, mediaType, lang)
  let detail: TMDbMovieDetail | null = null
  let genreNames = ""
  if (match) {
    try {
      detail = await fetchDetail(match.id, mediaType, lang)
      genreNames = (detail.genres || []).map((g) => g.name).join(", ")
    } catch {
      detail = null
    }
  }
  const item = match || fallbackTMDbMovie(local, mediaType)
  const movie = toMovie(
    item,
    detail,
    genreNames,
    type,
    0,
    localVideoUrl(local.relPath),
    translate("movie.unknown"),
    translate("movie.fallback"),
    translate("common.general"),
    lang
  )
  return { ...movie, year: local.year || movie.year }
}

// One TMDB season fetch per season present in the local file set (usually just
// one), so each local episode can carry its real still/overview/runtime instead
// of falling back to the show's own poster and synopsis for every episode.
async function fetchEpisodesBySeason(
  tmdbId: number,
  seasons: number[],
  lang: Lang
): Promise<Map<number, Map<number, TMDbEpisode>>> {
  const bySeasonNumber = new Map<number, Map<number, TMDbEpisode>>()
  await Promise.all(
    seasons.map(async (season) => {
      const episodes = await fetchTvSeasonEpisodes(tmdbId, season, lang)
      if (episodes.length === 0) return
      const byEpisodeNumber = new Map(episodes.map((episode) => [episode.episode_number, episode]))
      bySeasonNumber.set(season, byEpisodeNumber)
    })
  )
  return bySeasonNumber
}

// Many anime are listed on TMDB as ONE long season (e.g. 28 episodes) while the
// files on disk are split into "Temporada 1" / "Temporada 2". Those local seasons
// don't exist on TMDB, so their episodes never matched and kept the filename as
// their title. Resolve them, in order of preference:
//   1. A TMDB episode group that splits the show into seasons ("Seasons",
//      "TV"…): local SxEy → that group's season x, y-th episode.
//   2. Absolute numbering, when TMDB has a single regular season: local SxEy →
//      TMDB S1E(y + episodes of the local seasons before x).
// Results are written into `bySeason` under the LOCAL season number.
async function fillMissingSeasons(
  tmdbId: number,
  local: LocalShowEntry,
  missing: number[],
  tmdbSeasonNumbers: Set<number>,
  bySeason: Map<number, Map<number, TMDbEpisode>>,
  lang: Lang
): Promise<void> {
  const regularSeasons = [...tmdbSeasonNumbers].filter((s) => s > 0)
  const groupSeasons = await fetchTvEpisodeGroupSeasons(tmdbId, 0, regularSeasons.length, lang).catch(() => [])
  const unresolved: number[] = []
  for (const season of missing) {
    const group = groupSeasons.find((g) => g.season === season)
    if (!group) {
      unresolved.push(season)
      continue
    }
    bySeason.set(season, new Map(group.episodes.map((episode, index) => [index + 1, episode])))
  }

  if (unresolved.length === 0 || regularSeasons.length !== 1) return
  const tmdbSeason = regularSeasons[0]
  let absolute = bySeason.get(tmdbSeason)
  if (!absolute) {
    const episodes = await fetchTvSeasonEpisodes(tmdbId, tmdbSeason, lang)
    absolute = new Map(episodes.map((episode) => [episode.episode_number, episode]))
  }
  if (absolute.size === 0) return
  // Highest whole episode number of each local season, to know how many come before.
  const lastEpisodeOf = new Map<number, number>()
  for (const ep of local.episodes) {
    lastEpisodeOf.set(ep.season, Math.max(lastEpisodeOf.get(ep.season) ?? 0, Math.floor(ep.episode)))
  }
  for (const season of unresolved) {
    let offset = 0
    for (const [s, last] of lastEpisodeOf) if (s < season) offset += last
    const mapped = new Map<number, TMDbEpisode>()
    for (const ep of local.episodes) {
      if (ep.season !== season) continue
      const tmdbEpisode = absolute.get(ep.episode + offset)
      if (tmdbEpisode) mapped.set(ep.episode, tmdbEpisode)
    }
    if (mapped.size > 0) bySeason.set(season, mapped)
  }
}

function buildEpisodeMovie(
  parent: Movie,
  ep: LocalEpisodeEntry,
  tmdbEpisode?: TMDbEpisode,
  // Disambiguator for the rare case two files resolve to the same season/episode
  // (e.g. a ".5" special a stricter filename parser folded into the base number).
  // Empty for the first/only file at that number — keeps existing ids stable.
  idSuffix = ""
): Movie {
  const overview = tmdbEpisode?.overview || ""
  const stillPath = tmdbEpisode?.still_path || null
  return {
    ...parent,
    id: `${parent.id}-s${ep.season}e${ep.episode}${idSuffix}`,
    seriesTitle: parent.title,
    episodeTitle: tmdbEpisode?.name || ep.title,
    episodeNumber: ep.episode,
    seasonNumber: ep.season,
    ...(overview ? { description: overview, longDescription: overview, episodeSynopsis: overview } : {}),
    ...(tmdbEpisode?.runtime ? { duration: `${tmdbEpisode.runtime}m`, durationSeconds: tmdbEpisode.runtime * 60 } : {}),
    // `rating` stays the show's, not the episode's. It sits next to the show's poster and
    // the show's title wherever it is drawn, so a per-episode score made the same title
    // read as two different ones — 8.1 in "Continue Watching", 8.7 in its own row.
    posterPath: parent.posterPath || stillPath,
    stillPath,
    backdropPath: stillPath || parent.backdropPath,
    trailerUrl: localVideoUrl(ep.relPath),
    seriesEpisodes: undefined,
    seasonList: undefined,
  }
}

async function buildShow(
  local: LocalShowEntry,
  type: Movie["type"],
  lang: Lang,
  translate: (key: string) => string
): Promise<Movie> {
  const mediaType = "tv"
  const match = await findTmdbMatch(local.title, local.year, mediaType, lang)
  let detail: TMDbMovieDetail | null = null
  let genreNames = ""
  if (match) {
    try {
      detail = await fetchDetail(match.id, mediaType, lang)
      genreNames = (detail.genres || []).map((g) => g.name).join(", ")
    } catch {
      detail = null
    }
  }
  const item = match || fallbackTMDbMovie(local, mediaType)
  const base = toMovie(
    item,
    detail,
    genreNames,
    type,
    0,
    undefined,
    translate("movie.unknown"),
    translate("movie.fallback"),
    translate("common.general"),
    lang
  )
  const withYear = { ...base, year: local.year || base.year }
  const seasons = [...new Set(local.episodes.map((ep) => ep.season))].sort((a, b) => a - b)
  // Only ask TMDB for seasons it actually lists — a local "Temporada 2" folder
  // for a show TMDB only has one season of would otherwise fire a guaranteed
  // 404 (noisy in the console, though already caught). Those episodes still get
  // built, just with the show's own art/synopsis instead of per-episode data.
  const tmdbSeasonNumbers = new Set((detail?.seasons || []).map((s) => s.season_number))
  const seasonsToFetch = tmdbSeasonNumbers.size > 0
    ? seasons.filter((s) => tmdbSeasonNumbers.has(s))
    : seasons
  const tmdbEpisodesBySeason = match
    ? await fetchEpisodesBySeason(match.id, seasonsToFetch, lang).catch(() => new Map<number, Map<number, TMDbEpisode>>())
    : new Map<number, Map<number, TMDbEpisode>>()
  if (match && tmdbSeasonNumbers.size > 0) {
    const missing = seasons.filter((s) => !tmdbSeasonNumbers.has(s))
    if (missing.length > 0) {
      await fillMissingSeasons(match.id, local, missing, tmdbSeasonNumbers, tmdbEpisodesBySeason, lang)
    }
  }
  const episodeNumberSeen = new Map<string, number>()
  const seriesEpisodes = local.episodes.map((ep) => {
    const key = `${ep.season}-${ep.episode}`
    const seen = episodeNumberSeen.get(key) ?? 0
    episodeNumberSeen.set(key, seen + 1)
    return buildEpisodeMovie(
      withYear,
      ep,
      tmdbEpisodesBySeason.get(ep.season)?.get(ep.episode),
      seen === 0 ? "" : `-${seen + 1}`
    )
  })
  const seasonList = seasons.map((season) => ({
    season,
    title: `${translate("common.season")} ${season}`,
    episodes: [],
  }))
  return {
    ...withYear,
    seasons: seasons.length,
    totalSeasons: seasons.length,
    episodes: local.episodes.length,
    seriesEpisodes,
    seasonList,
  }
}

function pickHero(movies: Movie[]): Movie | null {
  const withBackdrop = movies.filter((m) => m.backdropPath || m.posterPath)
  const pool = withBackdrop.length > 0 ? withBackdrop : movies
  if (pool.length === 0) return null
  return pool[Math.floor(Math.random() * pool.length)]
}

// The built catalog (library + its TMDB matches, ~80 TMDB requests) is kept, so
// the next start shows it at once instead of matching everything again. It's
// rebuilt in the background when the library changes or the copy is a day old.
const CATALOG_CACHE_KEY = "flick-local-catalog-v1"
const CATALOG_CACHE_MAX_AGE = 24 * 60 * 60 * 1000

interface BuiltCatalog {
  movies: Movie[]
  series: Movie[]
  anime: Movie[]
}

interface CatalogCache extends BuiltCatalog {
  lang: Lang
  /** The /api/local-library response it was built from. */
  library: string
  savedAt: number
}

function readCatalogCache(lang: Lang): CatalogCache | null {
  try {
    const cache = JSON.parse(localStorage.getItem(CATALOG_CACHE_KEY) ?? "null") as CatalogCache | null
    return cache && cache.lang === lang && Array.isArray(cache.movies) ? cache : null
  } catch {
    return null
  }
}

function saveCatalogCache(cache: CatalogCache) {
  try {
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Quota or storage disabled: the next start just builds it again.
  }
}

// The local library has no "trending" concept. This must be ONE stable object, not
// a `new Set()` in the return value: consumers list it as a useMemo/useEffect
// dependency (HomePage's hero scoring), and a fresh Set on every render made that
// memo recompute, re-run its effect, set state, re-render… forever.
const NO_TRENDING_IDS = new Set<number>()

export function useLocalCatalog(): TMDbState {
  const { lang, t: translate } = useI18n()
  const [hero, setHero] = useState<Movie | null>(null)
  const [categories, setCategories] = useState<Category[]>([])
  const [allMovies, setAllMovies] = useState<Movie[]>([])
  const [movies, setMovies] = useState<Movie[]>([])
  const [series, setSeries] = useState<Movie[]>([])
  const [anime, setAnime] = useState<Movie[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Why the library can't be reached right now: its disk isn't connected to the
  // PC, or the PC's server doesn't answer. The app shows a screen for it — even
  // over a cached catalog, whose titles couldn't be played anyway.
  const [unavailable, setUnavailable] = useState<LibraryUnavailable | null>(null)
  const [checking, setChecking] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const fetched = useRef<string | null>(null)

  // The watch history also lives on the PC (progress-sync.ts).
  useEffect(() => startProgressSync(), [])

  useEffect(() => {
    const key = `${lang}#${attempt}`
    if (fetched.current === key) return
    const sameLang = fetched.current?.startsWith(`${lang}#`) ?? false
    fetched.current = key
    let cancelled = false
    setError(null)

    const show = ({ movies: moviesBuilt, series: seriesBuilt, anime: animeAll }: BuiltCatalog, keepHero: boolean) => {
      const all = [...moviesBuilt, ...seriesBuilt, ...animeAll]
      setHero((current) => {
        if (keepHero && current) return all.find((movie) => movie.id === current.id) ?? current
        return pickHero(moviesBuilt.length > 0 ? moviesBuilt : all)
      })
      setCategories([
        { title: translate("common.movies"), items: moviesBuilt.slice(0, 20) },
        { title: translate("common.series"), items: seriesBuilt.slice(0, 20) },
        { title: translate("common.anime"), items: animeAll.slice(0, 20) },
      ])
      setMovies(moviesBuilt)
      setSeries(seriesBuilt)
      setAnime(animeAll)
      setAllMovies(all)
      setLoading(false)
    }

    // Last start's catalog, straight away; the check below runs behind it.
    // (A new check in the same language keeps the hero it had.)
    const cached = readCatalogCache(lang)
    if (cached) show(cached, sameLang)
    else if (!sameLang) setLoading(true)
    if (attempt > 0) setChecking(true)

    ;(async () => {
      let res: Response
      try {
        res = await fetch("/api/local-library")
      } catch {
        // No answer at all: the PC is off, asleep or its server isn't running.
        if (cancelled) return
        setUnavailable({ reason: "server" })
        setChecking(false)
        setLoading(false)
        return
      }
      const libraryText = await res.text()
      const library: LocalLibraryResponse = JSON.parse(libraryText)
      if (cancelled) return
      setChecking(false)
      if (library.code === "library-unavailable") {
        setUnavailable({ reason: "disk" })
        setLoading(false)
        return
      }
      setUnavailable(null)
      if (cached && cached.library === libraryText && Date.now() - cached.savedAt < CATALOG_CACHE_MAX_AGE) return
      if (library.error && library.movies.length === 0 && library.series.length === 0) {
        setError(library.error)
        setLoading(false)
        return
      }

      const [moviesBuilt, seriesBuilt, animeMoviesBuilt, animeSeriesBuilt] = await Promise.all([
        mapWithConcurrency(library.movies, MATCH_CONCURRENCY, (m) => buildMovie(m, "movie", lang, translate)),
        mapWithConcurrency(library.series, MATCH_CONCURRENCY, (s) => buildShow(s, "series", lang, translate)),
        mapWithConcurrency(library.animeMovies, MATCH_CONCURRENCY, (m) => buildMovie(m, "anime", lang, translate)),
        mapWithConcurrency(library.animeSeries, MATCH_CONCURRENCY, (s) => buildShow(s, "anime", lang, translate)),
      ])
      if (cancelled) return

      const built = { movies: moviesBuilt, series: seriesBuilt, anime: [...animeMoviesBuilt, ...animeSeriesBuilt] }
      // A refresh behind the cached catalog keeps the title on screen as the hero.
      show(built, Boolean(cached))
      saveCatalogCache({ ...built, lang, library: libraryText, savedAt: Date.now() })
    })().catch((err) => {
      if (cancelled || cached) return
      setError(err instanceof Error ? err.message : translate("tmdb.loadError"))
      setLoading(false)
    })

    return () => {
      cancelled = true
    }
  }, [lang, translate, attempt])

  // Unavailable: look again every few seconds, so the app comes back by itself
  // as soon as the disk is plugged in (or the PC wakes up).
  useEffect(() => {
    if (!unavailable || checking) return
    const timer = window.setTimeout(() => setAttempt((n) => n + 1), UNAVAILABLE_RETRY_MS)
    return () => window.clearTimeout(timer)
  }, [unavailable, checking, attempt])

  const retry = useCallback(() => {
    if (!checking) setAttempt((n) => n + 1)
  }, [checking])

  const search = useCallback(
    async (query: string): Promise<Movie[]> => {
      const trimmed = query.trim().toLowerCase()
      if (!trimmed) return []
      return allMovies.filter((movie) => movie.title.toLowerCase().includes(trimmed))
    },
    [allMovies]
  )

  // Anything reached from outside the local library (e.g. a filmography credit on
  // an actor page) is purely informational — pull it straight from TMDB rather than
  // requiring a matching local file, same as production TMDB mode does.
  const loadDetail = useCallback(
    async (tmdbId: number, type: Movie["type"]): Promise<Movie | null> => {
      const local = allMovies.find((movie) => movie.tmdbId === tmdbId && movie.type === type)
      if (local) return local
      const mediaType = type === "series" || type === "anime" ? "tv" : "movie"
      try {
        const detail = await fetchDetail(tmdbId, mediaType, lang)
        const genreNames = await mapGenres((detail.genres || []).map((g) => g.id), lang)
        const item: TMDbMovie = {
          id: tmdbId,
          title: detail.title,
          name: detail.name,
          poster_path: detail.poster_path,
          backdrop_path: detail.backdrop_path,
          overview: detail.overview,
          vote_average: detail.vote_average,
          release_date: detail.release_date,
          first_air_date: detail.first_air_date,
          genre_ids: [],
          original_language: "",
          popularity: detail.popularity,
          media_type: mediaType,
        }
        return toMovie(
          item,
          detail,
          genreNames,
          type,
          0,
          undefined,
          translate("movie.unknown"),
          translate("movie.fallback"),
          translate("common.general"),
          lang
        )
      } catch {
        return null
      }
    },
    [allMovies, lang, translate]
  )

  return {
    hero,
    categories,
    allMovies,
    movies,
    series,
    anime,
    loading,
    error,
    search,
    loadDetail,
    trendingTmdbIds: NO_TRENDING_IDS,
    unavailable,
    checking,
    retry,
  }
}
