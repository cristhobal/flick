/* eslint-disable react-hooks/set-state-in-effect */
import { useState, useEffect, useCallback, useRef } from "react"
import type { Movie, Category } from "@/lib/data"
import {
  fetchTrending,
  fetchPopular,
  fetchNowPlaying,
  fetchTopRated,
  discoverByGenre,
  fetchAnime,
  fetchAnimeByGenre,
  fetchAnimeTopRated,
  fetchTvTopRated,
  fetchTvTrending,
  fetchTrendingAll,
  fetchDetail,
  fetchDetailWithVideos,
  fetchTvEpisodeGroupSeasons,
  mapGenres,
  fetchGenres,
  loadHomeAnswers,
  searchMulti,
  type TMDbMovie,
  type TMDbMovieDetail,
} from "@/lib/tmdb"
import { useI18n } from "@/i18n/I18nProvider"
import { displayLanguage, translateGenre, type Lang } from "@/i18n/translations"
import { buildHomeGenreCategories } from "@/lib/home-rows"

const QUALITIES = ["4K", "1080p", "4K HDR", "1080p HDR", "720p"]
const SECTION_ITEM_TARGET = 500
const MAX_PAGES = Math.ceil(SECTION_ITEM_TARGET / 20)
const DETAIL_CONCURRENCY = 4
// Details fetched before the home page first appears: higher, since the user is
// waiting on them (tmdb.ts backs off and retries on a 429).
const DISPLAY_DETAIL_CONCURRENCY = 8
const FETCH_CONCURRENCY = 4  // max parallel endpoint fetches to avoid rate limiting
const PAGES_PER_ENDPOINT = 2
const INITIAL_PAGES = 1
const CATALOG_CACHE_TTL_MS = 10 * 60 * 1000
const BACKGROUND_DETAIL_LIMIT = 72

type CachedCatalog = Pick<TMDbState, "hero" | "categories" | "allMovies" | "movies" | "series" | "anime"> & {
  savedAt: number
}

function catalogCacheKey(lang: Lang): string {
  return `vicio:tmdb-catalog:v4:${lang}`
}

function readCatalogCache(lang: Lang): CachedCatalog | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.sessionStorage.getItem(catalogCacheKey(lang))
    if (!raw) return null
    const cached = JSON.parse(raw) as CachedCatalog
    if (!cached.savedAt || Date.now() - cached.savedAt > CATALOG_CACHE_TTL_MS) {
      window.sessionStorage.removeItem(catalogCacheKey(lang))
      return null
    }
    return cached
  } catch {
    return null
  }
}

function writeCatalogCache(
  lang: Lang,
  catalog: Omit<CachedCatalog, "savedAt">
): void {
  if (typeof window === "undefined") return
  try {
    window.sessionStorage.setItem(
      catalogCacheKey(lang),
      JSON.stringify({ ...catalog, savedAt: Date.now() })
    )
  } catch {
    // Storage can be unavailable in private mode or constrained browsers.
  }
}

function runtimeStr(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return "-"
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h <= 0) return `${m}m`
  if (m <= 0) return `${h}h`
  return `${h}h ${m}m`
}

function detailRuntime(detail: TMDbMovieDetail | null): number | null {
  if (!detail) return null
  if (detail.runtime && detail.runtime > 0) return detail.runtime
  const episodeRuntime = detail.episode_run_time?.find((minutes) => minutes > 0)
  if (episodeRuntime) return episodeRuntime
  const lastEpisodeRuntime = detail.last_episode_to_air?.runtime
  return lastEpisodeRuntime && lastEpisodeRuntime > 0 ? lastEpisodeRuntime : null
}

function pickQuality(): string {
  return QUALITIES[Math.floor(Math.random() * QUALITIES.length)]
}

const CONTENT_RATINGS = ["+7", "+13", "+14", "+16", "+18", "R", "PG-13", "TV-MA", "TV-14"]
function pickContentRating(): string {
  return CONTENT_RATINGS[Math.floor(Math.random() * CONTENT_RATINGS.length)]
}

function releaseTime(item: TMDbMovie): number {
  const date = item.release_date || item.first_air_date || ""
  const time = Date.parse(date)
  return Number.isFinite(time) ? time : 0
}

function byReleaseDateDesc(a: TMDbMovie, b: TMDbMovie): number {
  return releaseTime(b) - releaseTime(a)
}

function byApiScoreDesc(a: TMDbMovie, b: TMDbMovie): number {
  return (b.popularity || 0) - (a.popularity || 0)
    || (b.vote_average || 0) - (a.vote_average || 0)
    || releaseTime(b) - releaseTime(a)
}

function featuredScore(item: TMDbMovie, sourceBoost = 0): number {
  const daysSinceRelease = Math.max(
    0,
    (Date.now() - releaseTime(item)) / 86_400_000
  )
  const recencyScore = releaseTime(item) > 0 ? Math.max(0, 1 - daysSinceRelease / 365) : 0
  const popularityScore = Math.log10((item.popularity || 0) + 1)
  const ratingScore = (item.vote_average || 0) / 10

  return sourceBoost + popularityScore * 0.45 + ratingScore * 0.3 + recencyScore * 0.25
}

function buildFeaturedRaw(sources: {
  trending: TMDbMovie[]
  popular: TMDbMovie[]
  topRated: TMDbMovie[]
  recent: TMDbMovie[]
}): TMDbMovie[] {
  const scores = new Map<number, number>()
  const items = new Map<number, TMDbMovie>()

  const add = (list: TMDbMovie[], boost: number) => {
    for (const item of list) {
      items.set(item.id, item)
      scores.set(item.id, Math.max(scores.get(item.id) || 0, featuredScore(item, boost)))
    }
  }

  add(sources.trending, 0.45)
  add(sources.popular, 0.3)
  add(sources.topRated, 0.2)
  add(sources.recent, 0.25)

  return [...items.values()].sort((a, b) =>
    (scores.get(b.id) || 0) - (scores.get(a.id) || 0)
      || byApiScoreDesc(a, b)
  )
}

function pickLanguages(detail: TMDbMovieDetail | null, lang: Lang): string[] {
  const spokenLanguages = Array.isArray(detail?.spoken_languages) ? detail.spoken_languages : []
  if (spokenLanguages.length > 0) {
    return spokenLanguages
      .slice(0, 2)
      .map((language) => displayLanguage(language.iso_639_1 || language.english_name, lang))
  }
  return [displayLanguage("es", lang), displayLanguage("en", lang)]
}

function fallbackDescription(overview: string, fallback: string): string {
  if (overview && overview.length > 10) return overview
  return fallback
}

export function toMovie(
  item: TMDbMovie,
  detail: TMDbMovieDetail | null,
  genreNames: string,
  type: Movie["type"],
  _index: number,
  trailerUrl: string | undefined,
  titleFallback: string,
  descriptionFallback: string,
  generalLabel: string,
  lang: Lang
): Movie {
  const title = item.title || item.name || titleFallback
  const originalTitle =
    detail?.original_title || detail?.original_name || item.original_title || item.original_name || ""
  const date = item.release_date || item.first_air_date || ""
  const year = date ? new Date(date).getFullYear() : 2024
  const desc = fallbackDescription(item.overview || "", descriptionFallback)
  const longDesc = detail?.overview
    ? detail.overview
    : item.overview || desc
  const runtimeMinutes = detailRuntime(detail)
  const genreLabel = translateGenre(genreNames || generalLabel, lang)

  return {
    id: `${type}-${item.id}`,
    tmdbId: item.id,
    title,
    ...(originalTitle && originalTitle.trim() !== title.trim() ? { originalTitle } : {}),
    year: isNaN(year) ? 2024 : year,
    duration: runtimeStr(runtimeMinutes),
    durationSeconds: runtimeMinutes ? runtimeMinutes * 60 : undefined,
    quality: pickQuality(),
    rating: Math.round((item.vote_average || 0) * 10) / 10,
    contentRating: pickContentRating(),
    genre: genreLabel,
    language: pickLanguages(detail, lang),
    subtitles: [displayLanguage("es", lang), displayLanguage("en", lang)],
    description: desc,
    longDescription: longDesc,
    type,
    // The real TMDB shape, independent of `type` — "anime" can be a TV show or a
    // standalone film, and `item.media_type` (set by every caller) says which.
    mediaType: item.media_type === "tv" ? "tv" : "movie",
    // Only a TV-shaped detail actually carries season/episode counts — an anime
    // *movie* (type "anime" but fetched from the /movie endpoint, as local-mode
    // anime films are) has neither, and defaulting to "1 Temporada" mislabels it.
    ...((type === "series" || type === "anime") && detail && detail.number_of_seasons !== undefined
      ? {
          seasons: detail.number_of_seasons ?? 1,
          episodes: detail.number_of_episodes ?? 10,
        }
      : {}),
    posterPath: item.poster_path || null,
    backdropPath: item.backdrop_path || item.poster_path || null,
    popularity: item.popularity || 0,
    trailerUrl,
  }
}

// Deduplicate by type and TMDB id so movie/tv/anime records with the same numeric id can coexist.
function dedupe(items: Movie[]): Movie[] {
  const seen = new Set<string>()
  return items.filter((m) => {
    const key = `${m.type}:${m.tmdbId}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function hasPoster(item: TMDbMovie): boolean {
  return Boolean(item.poster_path)
}

function hasMoviePoster(item: Movie): boolean {
  return Boolean(item.posterPath)
}

function capSectionItems(items: Movie[]): Movie[] {
  return dedupe(items).filter(hasMoviePoster).slice(0, SECTION_ITEM_TARGET)
}

function dedupeRaw(items: TMDbMovie[]): TMDbMovie[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = `${item.media_type || "movie"}:${item.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// fetch multiple pages from a paginated fetcher — stops at maxPages or when TMDB says no more
async function fetchPages(
  fetcher: (page: number) => Promise<{ items: TMDbMovie[]; totalPages: number }>,
  maxPages: number
): Promise<TMDbMovie[]> {
  const all: TMDbMovie[] = []
  const seen = new Set<number>()
  for (let page = 1; page <= maxPages; page++) {
    let result: { items: TMDbMovie[]; totalPages: number }
    try {
      result = await fetcher(page)
    } catch {
      break // on error (including persistent 429), stop gracefully
    }
    const { items, totalPages } = result
    if (!items || items.length === 0) break
    for (const item of items) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        all.push(item)
      }
    }
    if (items.length < 20 || page >= totalPages) break
  }
  return all
}

// Run an array of async tasks with max concurrency
async function runWithConcurrency<T>(
  tasks: (() => Promise<T>)[],
  concurrency: number
): Promise<T[]> {
  const results: T[] = new Array(tasks.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const index = nextIndex++
      results[index] = await tasks[index]()
    }
  })
  await Promise.all(workers)
  return results
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await mapper(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

function heroStorageId(item: TMDbMovie): string {
  return `${item.media_type || "movie"}-${item.id}`
}

function pickHeroItem(items: TMDbMovie[]): TMDbMovie | null {
  if (items.length === 0) return null
  const topApiResults = items.slice(0, Math.min(items.length, 24))
  return topApiResults[Math.floor(Math.random() * topApiResults.length)]
}

/** The local library (the TV app's) can't be reached: why. */
export interface LibraryUnavailable {
  reason: "disk" | "server"
}

export interface TMDbState {
  hero: Movie | null
  categories: Category[]
  allMovies: Movie[]
  movies: Movie[]
  series: Movie[]
  anime: Movie[]
  loading: boolean
  error: string | null
  trendingTmdbIds: Set<number>
  search: (query: string) => Promise<Movie[]>
  loadDetail: (tmdbId: number, type: Movie["type"]) => Promise<Movie | null>
  /** Local library only: set while it can't be reached (checked again on its own). */
  unavailable?: LibraryUnavailable | null
  /** Local library only: a check is in flight. */
  checking?: boolean
  /** Local library only: check again now. */
  retry?: () => void
}

export function useTMDB(): TMDbState {
  const { lang, t: translate } = useI18n()
  const initialCatalog = readCatalogCache(lang)
  const [hero, setHero] = useState<Movie | null>(() => initialCatalog?.hero ?? null)
  const [categories, setCategories] = useState<Category[]>(() => initialCatalog?.categories ?? [])
  const [allMovies, setAllMovies] = useState<Movie[]>(() => initialCatalog?.allMovies ?? [])
  const [movies, setMovies] = useState<Movie[]>(() => initialCatalog?.movies ?? [])
  const [animeList, setAnimeList] = useState<Movie[]>(() => initialCatalog?.anime ?? [])
  const [series, setSeries] = useState<Movie[]>(() => initialCatalog?.series ?? [])
  const [loading, setLoading] = useState(() => !initialCatalog)
  const [error, setError] = useState<string | null>(null)
  const fetched = useRef<Lang | null>(null)
  const fetchGeneration = useRef(0)
  const stableCategoriesPublished = useRef(false)
  const searchCacheRef = useRef<Map<string, Movie[]>>(new Map())
  const trendingTmdbIdsRef = useRef<Set<number>>(new Set())

  const fetchAll = useCallback(async () => {
    if (fetched.current === lang) return
    fetched.current = lang
    const generation = ++fetchGeneration.current
    stableCategoriesPublished.current = false
    setLoading(true)
    setError(null)
    const cached = readCatalogCache(lang)
    if (cached) {
      setHero(cached.hero)
      setCategories(cached.categories)
      setAllMovies(cached.allMovies)
      setMovies(cached.movies)
      setSeries(cached.series)
      setAnimeList(cached.anime)
      setLoading(false)
    }
    try {
      await loadHomeAnswers(lang)
      const genres = await fetchGenres(lang)
      const genreMap: Record<number, string> = {}
      for (const g of genres) genreMap[g.id] = g.name

      const resolveGenre = (ids: number[] = []) =>
        (Array.isArray(ids) ? ids : [])
          .map((id) => genreMap[id])
          .filter(Boolean)
          .join(", ") || "General"

      const detailCache = new Map<string, Promise<TMDbMovieDetail | null>>()
      const tmdbTypeFor = (type: Movie["type"]) =>
        type === "series" || type === "anime" ? "tv" : "movie"
      const getCachedDetail = (id: number, type: Movie["type"]) => {
        const tmdbType = tmdbTypeFor(type)
        const key = `${tmdbType}-${id}`
        if (!detailCache.has(key)) {
          detailCache.set(
            key,
            fetchDetail(id, tmdbType, lang).catch(() => null)
          )
        }
        return detailCache.get(key)!
      }
      const rebuildMovie = (
        movie: Movie,
        detail: TMDbMovieDetail | null,
        type: Movie["type"],
        index: number,
        trailerUrl?: string
      ) =>
        toMovie(
          {
            id: movie.tmdbId,
            title: movie.title,
            name: movie.title,
            poster_path: movie.posterPath,
            backdrop_path: movie.backdropPath,
            overview: movie.description,
            vote_average: movie.rating,
            release_date: String(movie.year),
            first_air_date: String(movie.year),
            genre_ids: [],
            original_language: "",
            popularity: 0,
            media_type: tmdbTypeFor(type),
          },
          detail,
          movie.genre,
          type,
          index,
          trailerUrl,
          translate("movie.unknown"),
          translate("movie.fallback"),
          translate("common.general"),
          lang
        )

      const enrichMovie = async (movie: Movie, type: Movie["type"], index: number) => {
        const detail = await getCachedDetail(movie.tmdbId, type)
        const rebuilt = detail ? rebuildMovie(movie, detail, type, index, movie.trailerUrl) : movie
        if (!detail || (type !== "series" && type !== "anime")) return rebuilt

        const detailSeasonCount = detail.number_of_seasons || rebuilt.seasons || 0
        const groupedSeasons = await fetchTvEpisodeGroupSeasons(
          movie.tmdbId,
          detail.number_of_episodes || rebuilt.episodes || 0,
          detailSeasonCount,
          lang,
          Object.fromEntries(
            (detail.seasons || [])
              .filter((season) => season.season_number > 0 && season.name)
              .map((season) => [season.season_number, season.name])
          ),
          true
        )
        if (groupedSeasons.length === 0) return rebuilt

        return {
          ...rebuilt,
          seasons: Math.max(rebuilt.seasons || 0, groupedSeasons.length),
          totalSeasons: Math.max(rebuilt.totalSeasons || 0, groupedSeasons.length),
          seasonList: groupedSeasons.map((season) => ({
            season: season.season,
            title: season.title,
            episodes: [],
          })),
        }
      }

      // Every item whose details have been fetched (or are being fetched), so each
      // title is resolved once and every list it appears in gets the same object.
      const enrichedCache = new Map<string, Promise<Movie>>()
      const enrichedKey = (movie: Movie) => `${movie.type}-${movie.tmdbId}`
      const rememberEnriched = (items: Movie[]) => {
        for (const movie of items) enrichedCache.set(enrichedKey(movie), Promise.resolve(movie))
      }
      // Fetches the details (runtime, seasons, ...) of every item in `groups` and
      // resolves once all are in. Items already fetched are not asked for again.
      const enrichForDisplay = async (
        groups: { items: Movie[]; type: Movie["type"] }[],
        concurrency = DISPLAY_DETAIL_CONCURRENCY
      ) => {
        const pending: { movie: Movie; type: Movie["type"]; index: number }[] = []
        const seen = new Set<string>()
        for (const { items, type } of groups) {
          items.forEach((movie, index) => {
            const key = enrichedKey(movie)
            if (seen.has(key) || enrichedCache.has(key)) return
            seen.add(key)
            pending.push({ movie, type, index })
          })
        }
        await mapWithConcurrency(pending, concurrency, ({ movie, type, index }) => {
          const task = (
            type === "movie"
              ? getCachedDetail(movie.tmdbId, type).then((detail) =>
                  detail ? rebuildMovie(movie, detail, type, index, movie.trailerUrl) : movie
                )
              : enrichMovie(movie, type, index)
          ).catch(() => movie)
          enrichedCache.set(enrichedKey(movie), task)
          return task
        })
      }
      const applyEnriched = (items: Movie[]) =>
        Promise.all(items.map((movie) => enrichedCache.get(enrichedKey(movie)) ?? movie))

      const buildHeroMovie = async (heroItem: TMDbMovie): Promise<Movie> => {
        let heroDetail: TMDbMovieDetail | null = null
        let heroTrailer: string | undefined
        const mediaType = (heroItem.media_type || "movie") as "movie" | "tv"
        try {
          const result = await fetchDetailWithVideos(heroItem.id, mediaType, lang)
          heroDetail = result.detail
          heroTrailer = result.trailerUrl || undefined
        } catch {
          try {
            heroDetail = await fetchDetail(heroItem.id, mediaType, lang)
          } catch {
            // Keep the basic TMDB item when localized details are unavailable.
          }
        }
        return toMovie(
          heroItem,
          heroDetail,
          resolveGenre(heroItem.genre_ids || []),
          (heroItem.media_type === "tv" ? "series" : "movie") as Movie["type"],
          0,
          heroTrailer,
          translate("movie.unknown"),
          translate("movie.fallback"),
          translate("common.general"),
          lang
        )
      }

      const publishInitialContent = async () => {
        const initialTasks = [
          () => fetchPages((p) => fetchPopular("movie", p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchNowPlaying(p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchTrending("movie", p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchTopRated("movie", p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchPopular("tv", p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchTvTrending(p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchTvTopRated(p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchAnime(p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchAnimeByGenre(p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchAnimeTopRated(p, lang), INITIAL_PAGES),
          () => fetchPages((p) => fetchTrendingAll(p, lang), INITIAL_PAGES),
        ]
        const [
          popularMoviesRaw,
          nowPlayingMoviesRaw,
          trendingMoviesRaw,
          topRatedMoviesRaw,
          popularTvRaw,
          trendingTvRaw,
          topRatedTvRaw,
          animeKeywordRaw,
          animeGenreRaw,
          animeTopRatedRaw,
          trendingAllRaw,
        ] = await runWithConcurrency(initialTasks, FETCH_CONCURRENCY)

        const trendingIds = new Set([...trendingMoviesRaw, ...trendingTvRaw, ...trendingAllRaw].map((i) => i.id))
        trendingTmdbIdsRef.current = new Set([...trendingTmdbIdsRef.current, ...trendingIds])

        const animeIds = new Set<number>()
        const animeRaw: TMDbMovie[] = []
        for (const item of [...animeKeywordRaw, ...animeGenreRaw, ...animeTopRatedRaw]) {
          if (!animeIds.has(item.id)) {
            animeIds.add(item.id)
            animeRaw.push({ ...item, media_type: "tv" })
          }
        }

        const toBasicMovie = (items: TMDbMovie[], type: Movie["type"]): Movie[] =>
          items.map((item, i) =>
            toMovie(item, null, resolveGenre(item.genre_ids || []), type, i, undefined, translate("movie.unknown"), translate("movie.fallback"), translate("common.general"), lang)
          )

        const movieIds = new Set<number>()
        const seriesIds = new Set<number>()
        const movieRaw: TMDbMovie[] = []
        const seriesRaw: TMDbMovie[] = []
        const addMovies = (items: TMDbMovie[]) => {
          for (const item of items) {
            if (!movieIds.has(item.id)) {
              movieIds.add(item.id)
              movieRaw.push({ ...item, media_type: item.media_type || "movie" })
            }
          }
        }
        const addSeries = (items: TMDbMovie[]) => {
          for (const item of items) {
            if (!seriesIds.has(item.id)) {
              seriesIds.add(item.id)
              seriesRaw.push({ ...item, media_type: "tv" })
            }
          }
        }

        addMovies(popularMoviesRaw)
        addMovies(nowPlayingMoviesRaw)
        addMovies(trendingMoviesRaw)
        addMovies(topRatedMoviesRaw)
        addSeries(popularTvRaw)
        addSeries(trendingTvRaw)
        addSeries(topRatedTvRaw)

        const featuredMovieRaw = buildFeaturedRaw({
          trending: trendingMoviesRaw,
          popular: popularMoviesRaw,
          topRated: topRatedMoviesRaw,
          recent: nowPlayingMoviesRaw,
        })
        const recentMovieRaw = dedupeRaw(
          nowPlayingMoviesRaw.length > 0
            ? nowPlayingMoviesRaw
            : [...popularMoviesRaw, ...trendingMoviesRaw, ...topRatedMoviesRaw]
        ).sort(byReleaseDateDesc)

        const masterMovie = capSectionItems(toBasicMovie(movieRaw.filter(hasPoster), "movie"))
        const masterSeries = capSectionItems(toBasicMovie(seriesRaw.filter((item) => !animeIds.has(item.id) && hasPoster(item)), "series"))
        const masterAnime = capSectionItems(toBasicMovie(animeRaw.filter(hasPoster), "anime"))
        const featuredMovies = capSectionItems(toBasicMovie(featuredMovieRaw.filter(hasPoster), "movie"))
        const recentMovies = capSectionItems(toBasicMovie(recentMovieRaw.filter(hasPoster), "movie"))

        const heroRaw = [
          ...trendingAllRaw,
          ...trendingMoviesRaw.map((item) => ({ ...item, media_type: item.media_type || "movie" })),
          ...popularMoviesRaw.map((item) => ({ ...item, media_type: item.media_type || "movie" })),
          ...popularTvRaw.map((item) => ({ ...item, media_type: item.media_type || "tv" })),
          ...animeRaw.map((item) => ({ ...item, media_type: item.media_type || "tv" })),
        ]
        const heroCandidates = heroRaw.filter(
          (item) =>
            item.backdrop_path &&
            (item.media_type === "movie" || item.media_type === "tv")
        )
        const heroItem = pickHeroItem(heroCandidates.length > 0 ? heroCandidates : heroRaw)

        // Fetch the details of everything the home page shows (its rows and the
        // hero) before it appears, so no card is drawn without its runtime/seasons.
        const [heroMovie] = await Promise.all([
          heroItem ? buildHeroMovie(heroItem) : Promise.resolve(null),
          enrichForDisplay([
            { items: featuredMovies.slice(0, 20), type: "movie" },
            { items: recentMovies.slice(0, 20), type: "movie" },
            { items: masterAnime.slice(0, 20), type: "anime" },
            { items: masterSeries.slice(0, 20), type: "series" },
            { items: buildHomeGenreCategories(masterMovie, lang).flatMap((row) => row.items), type: "movie" },
          ]),
        ])
        const [initialMovies, initialSeries, initialAnime, initialFeatured, initialRecent] = await Promise.all([
          applyEnriched(masterMovie),
          applyEnriched(masterSeries),
          applyEnriched(masterAnime),
          applyEnriched(featuredMovies.slice(0, 20)),
          applyEnriched(recentMovies.slice(0, 20)),
        ])
        const initialCategories: Category[] = [
          { title: translate("home.featuredMovies"), items: initialFeatured },
          { title: translate("home.recent"), items: initialRecent },
          { title: translate("common.anime"), items: initialAnime.slice(0, 20) },
          { title: translate("common.series"), items: initialSeries.slice(0, 20) },
        ]

        if (generation !== fetchGeneration.current) return false
        setHero(heroMovie)
        setCategories(initialCategories)
        setMovies(initialMovies)
        setSeries(initialSeries)
        setAnimeList(initialAnime)
        const initialAllMovies = dedupe([...initialMovies, ...initialSeries, ...initialAnime])
        setAllMovies(initialAllMovies)
        writeCatalogCache(lang, {
          hero: heroMovie,
          categories: initialCategories,
          movies: initialMovies,
          series: initialSeries,
          anime: initialAnime,
          allMovies: initialAllMovies,
        })
        setLoading(false)
        return true
      }

      if (!(await publishInitialContent())) return

      // ---- Fetch all content with controlled concurrency to respect TMDB rate limits ----
      // Core endpoints (high quality, fetch all real pages)
      const CORE_PAGES = MAX_PAGES
      // Genre endpoints (first N pages = top 100×N by popularity — more than enough per genre)
      const GENRE_PAGES = PAGES_PER_ENDPOINT

      const MOVIE_GENRE_IDS = [28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 10770, 53, 10752, 37]
      const TV_GENRE_IDS   = [10759, 16, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768, 37]

      // Build task list — each is a lazy (() => Promise) so we can run them with concurrency control
      type FetchTask = { key: string; run: () => Promise<TMDbMovie[]> }
      const tasks: FetchTask[] = [
        { key: "popularMovies",  run: () => fetchPages((p) => fetchPopular("movie", p, lang), CORE_PAGES) },
        { key: "nowPlayingMovies", run: () => fetchPages((p) => fetchNowPlaying(p, lang), CORE_PAGES) },
        { key: "trendingMovies", run: () => fetchPages((p) => fetchTrending("movie", p, lang), CORE_PAGES) },
        { key: "topRatedMovies", run: () => fetchPages((p) => fetchTopRated("movie", p, lang), CORE_PAGES) },
        { key: "popularTv",      run: () => fetchPages((p) => fetchPopular("tv", p, lang), CORE_PAGES) },
        { key: "trendingTv",     run: () => fetchPages((p) => fetchTvTrending(p, lang), CORE_PAGES) },
        { key: "topRatedTv",     run: () => fetchPages((p) => fetchTvTopRated(p, lang), CORE_PAGES) },
        { key: "animeKeyword",   run: () => fetchPages((p) => fetchAnime(p, lang), CORE_PAGES) },
        { key: "animeGenre",     run: () => fetchPages((p) => fetchAnimeByGenre(p, lang), CORE_PAGES) },
        { key: "animeTopRated",  run: () => fetchPages((p) => fetchAnimeTopRated(p, lang), CORE_PAGES) },
        { key: "trendingAll",    run: () => fetchPages((p) => fetchTrendingAll(p, lang), CORE_PAGES) },
        ...MOVIE_GENRE_IDS.map((id) => ({
          key: `movieGenre_${id}`,
          run: () => fetchPages((p) => discoverByGenre(id, "movie", p, lang), GENRE_PAGES),
        })),
        ...TV_GENRE_IDS.map((id) => ({
          key: `tvGenre_${id}`,
          run: () => fetchPages((p) => discoverByGenre(id, "tv", p, lang), GENRE_PAGES),
        })),
      ]

      // Run all tasks with controlled concurrency
      const results = await runWithConcurrency(
        tasks.map((t) => t.run),
        FETCH_CONCURRENCY
      )

      const resultMap: Record<string, TMDbMovie[]> = {}
      for (let i = 0; i < tasks.length; i++) {
        resultMap[tasks[i].key] = results[i]
      }

      const popularMoviesRaw  = resultMap["popularMovies"]
      const nowPlayingMoviesRaw = resultMap["nowPlayingMovies"]
      const trendingMoviesRaw = resultMap["trendingMovies"]
      const topRatedMoviesRaw = resultMap["topRatedMovies"]
      const popularTvRaw      = resultMap["popularTv"]
      const trendingTvRaw     = resultMap["trendingTv"]
      const topRatedTvRaw     = resultMap["topRatedTv"]
      const trendingAllRaw    = resultMap["trendingAll"]
      const trendingPhase2 = new Set([...trendingMoviesRaw, ...trendingTvRaw, ...trendingAllRaw].map((i) => i.id))
      trendingTmdbIdsRef.current = new Set([...trendingTmdbIdsRef.current, ...trendingPhase2])

      // Merge all anime sources into one deduplicated set
      const animeIds = new Set<number>()
      const animeRaw: TMDbMovie[] = []
      for (const key of ["animeKeyword", "animeGenre", "animeTopRated"]) {
        for (const item of resultMap[key]) {
          if (!animeIds.has(item.id)) {
            animeIds.add(item.id)
            animeRaw.push({ ...item, media_type: "tv" })
          }
        }
      }
      // ---- Build full movie/series/anime lists (without detail enrichment) ----
      const allIds = new Set<string>()
      const allRaw: TMDbMovie[] = []

      const addRaw = (items: TMDbMovie[], mediaType?: "movie" | "tv") => {
        for (const item of items) {
          if (!hasPoster(item)) continue
          const normalized = mediaType ? { ...item, media_type: mediaType } : item
          const key = `${normalized.media_type || "movie"}:${normalized.id}`
          if (!allIds.has(key)) {
            allIds.add(key)
            allRaw.push(normalized)
          }
        }
      }

      addRaw(popularMoviesRaw, "movie")
      addRaw(nowPlayingMoviesRaw, "movie")
      addRaw(trendingMoviesRaw, "movie")
      addRaw(topRatedMoviesRaw, "movie")
      addRaw(popularTvRaw, "tv")
      addRaw(trendingTvRaw, "tv")
      addRaw(topRatedTvRaw, "tv")
      addRaw(animeRaw, "tv")
      addRaw(trendingAllRaw)
      // Add all genre discover results
      for (const key of Object.keys(resultMap)) {
        if (key.startsWith("movieGenre_")) addRaw(resultMap[key], "movie")
        if (key.startsWith("tvGenre_")) addRaw(resultMap[key], "tv")
      }
      // Separate by type
      const movieRaw: TMDbMovie[] = []
      const seriesRaw: TMDbMovie[] = []
      const animeRawItems: TMDbMovie[] = []

      for (const item of allRaw) {
        const isAnime = animeIds.has(item.id)
        const isTv =
          item.media_type === "tv" ||
          popularTvRaw.some((t) => t.id === item.id) ||
          trendingTvRaw.some((t) => t.id === item.id) ||
          topRatedTvRaw.some((t) => t.id === item.id)

        if (isAnime) {
          animeRawItems.push(item)
        } else if (isTv) {
          seriesRaw.push(item)
        } else {
          movieRaw.push(item)
        }
      }

      // ---- Convert raw items to Movie type (without details) ----
      const toBasicMovie = (
        items: TMDbMovie[],
        type: Movie["type"]
      ): Movie[] =>
        items.map((item, i) =>
          toMovie(item, null, resolveGenre(item.genre_ids || []), type, i, undefined, translate("movie.unknown"), translate("movie.fallback"), translate("common.general"), lang)
        )

      const allMoviesRaw = toBasicMovie(movieRaw, "movie")
      const allSeriesRaw = toBasicMovie(seriesRaw, "series")
      const allAnimeRaw = toBasicMovie(animeRawItems, "anime")

      const masterMovie = capSectionItems(allMoviesRaw)
      const masterSeries = capSectionItems(allSeriesRaw)
      const masterAnime = capSectionItems(allAnimeRaw)

      // ---- Hero (random trending item with backdrop) ----
      const heroRaw = [
        ...trendingAllRaw,
        ...trendingMoviesRaw.map((item) => ({ ...item, media_type: item.media_type || "movie" })),
        ...popularMoviesRaw.map((item) => ({ ...item, media_type: item.media_type || "movie" })),
        ...popularTvRaw.map((item) => ({ ...item, media_type: item.media_type || "tv" })),
        ...animeRaw.map((item) => ({ ...item, media_type: item.media_type || "tv" })),
      ]
      const heroIds = new Set<string>()
      const heroRawUnique = heroRaw.filter((item) => {
        const id = heroStorageId(item)
        if (heroIds.has(id)) return false
        heroIds.add(id)
        return true
      })
      const heroPool = heroRawUnique.filter(
        (item) =>
          item.backdrop_path &&
          (item.media_type === "movie" || item.media_type === "tv")
      )
      const fallbackHeroPool = heroRawUnique.filter(
        (item) => item.media_type === "movie" || item.media_type === "tv"
      )
      const heroCandidates = heroPool.length > 0 ? heroPool : fallbackHeroPool
      const heroItem = pickHeroItem(heroCandidates)

      const heroMovie: Movie | null = heroItem ? await buildHeroMovie(heroItem) : null
      if (generation !== fetchGeneration.current) return

      // ---- Enrich only items that go into carousels ----
      const enrichBatch = async (
        items: Movie[],
        type: Movie["type"]
      ): Promise<Movie[]> => {
        const results: Movie[] = []
        for (const movie of items) {
          let detail: TMDbMovieDetail | null
          let trailerUrl: string | undefined
          try {
            const result = await fetchDetailWithVideos(movie.tmdbId, tmdbTypeFor(type), lang)
            detail = result.detail
            trailerUrl = result.trailerUrl || undefined
            detailCache.set(`${tmdbTypeFor(type)}-${movie.tmdbId}`, Promise.resolve(detail))
          } catch {
            detail = await getCachedDetail(movie.tmdbId, type)
          }
          if (detail || trailerUrl) {
            const rebuilt = rebuildMovie(movie, detail, type, 0, trailerUrl)
            results.push(type === "movie" ? rebuilt : await enrichMovie(rebuilt, type, 0))
          } else {
            results.push(movie)
          }
        }
        return results
      }

      // Use full master lists for carousels — no artificial caps
      const featuredMovieRaw = buildFeaturedRaw({
        trending: trendingMoviesRaw,
        popular: popularMoviesRaw,
        topRated: topRatedMoviesRaw,
        recent: nowPlayingMoviesRaw,
      })
      const recentMovieRaw = dedupeRaw(
        nowPlayingMoviesRaw.length > 0
          ? nowPlayingMoviesRaw
          : [...popularMoviesRaw, ...trendingMoviesRaw, ...topRatedMoviesRaw]
      ).sort(byReleaseDateDesc)
      const destacadasPool = dedupe(
        featuredMovieRaw.filter(hasPoster).map((item, index) =>
          toMovie(item, null, resolveGenre(item.genre_ids || []), "movie", index, undefined, translate("movie.unknown"), translate("movie.fallback"), translate("common.general"), lang)
        )
      ).slice(0, 20)
      const recientesPool = dedupe(
        recentMovieRaw.filter(hasPoster).map((item, index) =>
          toMovie(item, null, resolveGenre(item.genre_ids || []), "movie", index, undefined, translate("movie.unknown"), translate("movie.fallback"), translate("common.general"), lang)
        )
      ).slice(0, 20)

      const [
        destacadas,
        recientes,
        animeCat,
        seriesCat,
      ] = await Promise.all([
        enrichBatch(destacadasPool, "movie"),
        enrichBatch(recientesPool, "movie"),
        enrichBatch(masterAnime.slice(0, 20), "anime"),
        enrichBatch(masterSeries.slice(0, 20), "series"),
      ])

      rememberEnriched([...destacadas, ...recientes, ...animeCat, ...seriesCat])
      const cats: Category[] = [
        { title: translate("home.featuredMovies"), items: destacadas },
        { title: translate("home.recent"), items: recientes },
        { title: translate("common.anime"), items: animeCat },
        { title: translate("common.series"), items: seriesCat },
      ]
      // The full catalog reshuffles the genre rows: fetch the details of the cards
      // that are new there before swapping them in.
      await enrichForDisplay([
        { items: buildHomeGenreCategories(masterMovie, lang).flatMap((row) => row.items), type: "movie" },
      ])
      const [fullMovies, fullSeries, fullAnime] = await Promise.all([
        applyEnriched(masterMovie),
        applyEnriched(masterSeries),
        applyEnriched(masterAnime),
      ])
      const fullAllMovies = dedupe([...fullMovies, ...fullSeries, ...fullAnime])

      if (generation !== fetchGeneration.current) return
      setHero(heroMovie)
      setCategories(cats)
      stableCategoriesPublished.current = true
      setAllMovies(fullAllMovies)
      setMovies(fullMovies)
      setSeries(fullSeries)
      setAnimeList(fullAnime)
      writeCatalogCache(lang, {
        hero: heroMovie,
        categories: cats,
        movies: fullMovies,
        series: fullSeries,
        anime: fullAnime,
        allMovies: fullAllMovies,
      })
      setLoading(false)

      void (async () => {
        await enrichForDisplay(
          [
            { items: masterMovie.slice(0, BACKGROUND_DETAIL_LIMIT), type: "movie" },
            { items: masterSeries.slice(0, BACKGROUND_DETAIL_LIMIT), type: "series" },
            { items: masterAnime.slice(0, BACKGROUND_DETAIL_LIMIT), type: "anime" },
          ],
          DETAIL_CONCURRENCY
        )
        const [enrichedMovies, enrichedSeries, enrichedAnime] = await Promise.all([
          applyEnriched(masterMovie),
          applyEnriched(masterSeries),
          applyEnriched(masterAnime),
        ])
        if (generation !== fetchGeneration.current) return

        const enrichedAll = dedupe([...enrichedMovies, ...enrichedSeries, ...enrichedAnime])
        const enrichedById = new Map(
          enrichedAll.map((movie) => [`${movie.type}-${movie.tmdbId}`, movie])
        )
        const enrichedCategories = cats.map((category) => ({
          ...category,
          items: category.items.map((movie) => enrichedById.get(`${movie.type}-${movie.tmdbId}`) || movie),
        }))

        setCategories(enrichedCategories)
        setAllMovies(enrichedAll)
        setMovies(enrichedMovies)
        setSeries(enrichedSeries)
        setAnimeList(enrichedAnime)
        writeCatalogCache(lang, {
          hero: heroMovie,
          categories: enrichedCategories,
          movies: enrichedMovies,
          series: enrichedSeries,
          anime: enrichedAnime,
          allMovies: enrichedAll,
        })
      })()
    } catch (err) {
      if (generation !== fetchGeneration.current) return
      setError(
        err instanceof Error ? err.message : translate("tmdb.loadError")
      )
    } finally {
      if (generation === fetchGeneration.current) setLoading(false)
    }
  }, [lang, translate])

  useEffect(() => {
    fetchAll()
  }, [fetchAll])

  // ---- Search with pagination ----
  const search = useCallback(
    async (query: string): Promise<Movie[]> => {
      const trimmed = query.trim()
      if (!trimmed) return []

      const cacheKey = `${trimmed}:${lang}`
      const cached = searchCacheRef.current.get(cacheKey)
      if (cached) return cached

      // Evict oldest if cache exceeds limit
      if (searchCacheRef.current.size >= 50) {
        const firstKey = searchCacheRef.current.keys().next().value
        if (firstKey !== undefined) searchCacheRef.current.delete(firstKey)
      }

      try {
        // Fetch all 5 pages in parallel
        const pagesResults = await Promise.all(
          Array.from({ length: 5 }, (_, i) => searchMulti(trimmed, i + 1, lang))
        )

        const allSearchResults: TMDbMovie[] = []
        const seenSearchIds = new Set<string>()
        for (const items of pagesResults) {
          if (!items || items.length === 0) continue
          for (const item of items) {
            if (!hasPoster(item)) continue
            const key = `${item.media_type || "movie"}:${item.id}`
            if (!seenSearchIds.has(key)) {
              seenSearchIds.add(key)
              allSearchResults.push(item)
            }
          }
        }

        // Resolve genres via the already-cached genre list (fetched during catalog load)
        const genres = await fetchGenres(lang)
        const genreMap: Record<number, string> = {}
        for (const g of genres) genreMap[g.id] = g.name

        const resolveGenre = (ids: number[] = []) =>
          (Array.isArray(ids) ? ids : [])
            .map((id) => genreMap[id])
            .filter(Boolean)
            .join(", ") || "General"

        const enriched: Movie[] = []
        const limit = Math.min(allSearchResults.length, 60)
        for (let i = 0; i < limit; i++) {
          const item = allSearchResults[i]
          const mediaType = item.media_type || "movie"
          const t: Movie["type"] = mediaType === "tv" ? "series" : "movie"
          const g = resolveGenre(item.genre_ids || [])
          enriched.push(
            toMovie(item, null, g, t, i, undefined, translate("movie.unknown"), translate("movie.fallback"), translate("common.general"), lang)
          )
        }

        searchCacheRef.current.set(cacheKey, enriched)
        return enriched
      } catch {
        return []
      }
    },
    [lang, translate]
  )

  const loadDetail = useCallback(async (tmdbId: number, type: Movie["type"]): Promise<Movie | null> => {
    try {
      const tmdbType = type === "series" || type === "anime" ? "tv" : "movie"
      const result = await fetchDetailWithVideos(tmdbId, tmdbType, lang)
      if (!result.detail) return null

      const genreNames = await mapGenres(
        (result.detail.genres || []).map((g) => g.id),
        lang
      )
      const movieItem: TMDbMovie = {
        id: tmdbId,
        title: result.detail.title || result.detail.name || translate("movie.unknown"),
        name: result.detail.name || result.detail.title || translate("movie.unknown"),
        original_title: result.detail.original_title,
        original_name: result.detail.original_name,
        poster_path: result.detail.poster_path,
        backdrop_path: result.detail.backdrop_path,
        overview: result.detail.overview || "",
        vote_average: result.detail.vote_average || 0,
        release_date: result.detail.release_date || result.detail.first_air_date || "",
        first_air_date: result.detail.first_air_date || result.detail.release_date || "",
        genre_ids: (result.detail.genres || []).map((g) => g.id),
        original_language: (result.detail as any).original_language || "",
        popularity: result.detail.popularity || 0,
        media_type: tmdbType,
      }
      const movie = toMovie(
        movieItem,
        result.detail,
        genreNames,
        type,
        0,
        result.trailerUrl || undefined,
        translate("movie.unknown"),
        translate("movie.fallback"),
        translate("common.general"),
        lang
      )

      if (type === "series" || type === "anime") {
        const detailSeasonCount = result.detail.number_of_seasons || 1
        const groupedSeasons = await fetchTvEpisodeGroupSeasons(
          tmdbId,
          result.detail.number_of_episodes || movie.episodes || 0,
          detailSeasonCount,
          lang,
          Object.fromEntries(
            (result.detail.seasons || [])
              .filter((season) => season.season_number > 0 && season.name)
              .map((season) => [season.season_number, season.name])
          )
        )
        if (groupedSeasons.length > 0) {
          return {
            ...movie,
            seasons: Math.max(movie.seasons || 0, groupedSeasons.length),
            totalSeasons: Math.max(movie.totalSeasons || 0, groupedSeasons.length),
            seasonList: groupedSeasons.map((season) => ({
              season: season.season,
              title: season.title,
              episodes: [],
            })),
          }
        }
      }

      return movie
    } catch {
      return null
    }
  }, [lang, translate])

  return {
    hero,
    categories,
    allMovies,
    movies,
    series,
    anime: animeList,
    loading,
    error,
    search,
    loadDetail,
    trendingTmdbIds: trendingTmdbIdsRef.current,
  }
}
