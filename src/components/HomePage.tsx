"use client"

import { isTV } from "@/lib/tv"
import { useState, useMemo, useCallback, useEffect, useRef, useSyncExternalStore, Suspense, Fragment } from "react"
import Header from "@/components/Header"
import HeroSection from "@/components/HeroSection"
import MovieCarousel from "@/components/MovieCarousel"
import VicioTextLoader from "@/components/VicioTextLoader"
import LibraryUnavailableScreen from "@/components/LibraryUnavailableScreen"
import { Spinner } from "@/components/ui/spinner"
import { useCatalog } from "@/lib/use-catalog"
import { getPlayableMovie, type Movie } from "@/lib/data"
import { listContinueWatching, resolveSeriesTarget, WATCH_PROGRESS_EVENT, type EpisodeRef } from "@/lib/watch-progress"
import { actorPath, categoryPath, contentPath, creditContentPath, parseActorRoute, parseBrowseRoute, parseContentRoute, samePath, sectionPath, slugifyTitle, watchPath, type ParsedContentRoute } from "@/lib/routes"
import { useI18n } from "@/i18n/I18nProvider"
import { translateGenre } from "@/i18n/translations"
import { buildHomeGenreCategories } from "@/lib/home-rows"
import { useScrollViewport } from "@/lib/scroll-container"
import { lazyWithReload } from "@/lib/lazy-with-reload"
import { publishFeatured } from "@/lib/featured-sync"
import { tvRemote } from "@/lib/remote/tv-remote"
import { openingFull, openingOver } from "@/lib/opening"
import { hasWebCatalog, openWebCatalog, whenStaying } from "@/lib/pc-link"
import { reportVicioProgress, signalVicioReady, takeLaunchPath, whenResting } from "@/lib/tv"
import { collectHomeImageUrls, collectTvHomeImageUrls, preloadImages, rowsInSight } from "@/lib/image-preload"
import { loadArtwork, preloadTvLibrary } from "@/lib/tv-preload"
import { holdLibraryAhead, libraryAhead } from "@/lib/library-ahead"

const SearchPage = lazyWithReload(() => import("@/components/SearchPage"))
const TvHome = lazyWithReload(() => import("@/components/TvHome"))
const TvBrowse = lazyWithReload(() => import("@/components/TvBrowse"))
const noSubscribe = () => () => {}
const LibraryPage = lazyWithReload(() => import("@/components/LibraryPage"))
const PlayerPage = lazyWithReload(() => import("@/components/PlayerPage"))
const CategoryPage = lazyWithReload(() => import("@/components/CategoryPage"))
const MovieDetailPage = lazyWithReload(() => import("@/components/MovieDetailPage"))
const MovieDetailsModal = lazyWithReload(() => import("@/components/MovieDetailsModal"))
const ActorPage = lazyWithReload(() => import("@/components/ActorPage"))

type PageView = "home" | "search" | "library" | "player" | "category" | "detail" | "actor"

const HERO_ROTATION_MS = 15_000
const HERO_EXIT_MS = 720
const HERO_MIN_RATING = 6.5


// Resolves a watch-progress entry's id back to the actual playable Movie —
// either a standalone catalog item, or one specific episode nested inside a
// series/anime's seriesEpisodes.
/** A series' playable episodes, as the resume logic (watch-progress.ts) needs them. */
function playableEpisodeRefs(series: Movie | undefined): EpisodeRef[] {
  return (series?.seriesEpisodes || [])
    .filter((episode) => Boolean(episode.trailerUrl))
    .map((episode) => ({ id: episode.id, season: episode.seasonNumber, episode: episode.episodeNumber }))
}

/**
 * What Play opens: a movie or an episode as it is; a series on the episode its
 * history says (the one left mid-way, or the next after the last finished — see
 * resolveSeriesTarget), never blindly its first.
 */
function resolvePlayable(movie: Movie): Movie | null {
  if (movie.trailerUrl) return movie
  const episodes = movie.seriesEpisodes?.filter((episode) => Boolean(episode.trailerUrl)) || []
  const target = resolveSeriesTarget(movie.id, playableEpisodeRefs(movie))
  return episodes.find((episode) => episode.id === target?.id) || getPlayableMovie(movie)
}

function findPlayableById(allMovies: Movie[], id: string): Movie | null {
  for (const item of allMovies) {
    if (item.id === id) return item
    const episode = item.seriesEpisodes?.find((ep) => ep.id === id)
    if (episode) return episode
  }
  return null
}

interface ViewAllCtx {
  t: (key: string) => string
  movies: Movie[]
  series: Movie[]
  anime: Movie[]
  categoryTitles: Record<string, string>
  setCategoryType: (t: "movie" | "series" | "anime") => void
  setCategoryGenre: (g: string | null) => void
  setCurrentPage: (p: string) => void
  setPath: (path: string) => void
  setView: (v: PageView) => void
}

function buildViewAll(
  category: { title: string; items: Movie[] },
  ctx: ViewAllCtx
): (() => void) | undefined {
  const { t, movies, series, anime, setCategoryType, setCategoryGenre, setCurrentPage, setPath, setView } = ctx

  if (category.items.length === 0) return undefined

  const title = category.title

  if (title === t("common.anime")) {
    if (anime.length === 0) return undefined
    return () => {
      setCategoryType("anime")
      setCategoryGenre(null)
      setCurrentPage("anime")
      setPath(sectionPath("anime"))
      setView("category")
    }
  }

  if (title === t("common.series")) {
    if (series.length === 0) return undefined
    return () => {
      setCategoryType("series")
      setCategoryGenre(null)
      setCurrentPage("series")
      setPath(sectionPath("series"))
      setView("category")
    }
  }

  const hasAnime = category.items.some((m) => m.type === "anime")
  const hasSeries = category.items.some((m) => m.type === "series")
  const hasMovies = category.items.some((m) => m.type === "movie")
  const dominantType: "movie" | "series" | "anime" = hasAnime ? "anime" : hasSeries ? "series" : "movie"

  const matchedGenre = category.items
    .flatMap((m) => m.genre.split(",").map((g) => g.trim()).filter(Boolean))
    .find((g) => g.toLowerCase() === title.toLowerCase())

  if (matchedGenre) {
    return () => {
      setCategoryType(dominantType)
      setCategoryGenre(matchedGenre)
      setCurrentPage(dominantType === "movie" ? "movies" : dominantType === "series" ? "series" : "anime")
      setPath(categoryPath(dominantType, matchedGenre))
      setView("category")
    }
  }

  const knownGenreKeys: { key: string; genre: string }[] = [
    { key: "home.action", genre: "Action" },
    { key: "home.horror", genre: "Horror" },
    { key: "home.comedy", genre: "Comedy" },
  ]

  for (const { key, genre } of knownGenreKeys) {
    if (title === t(key)) {
      const genreInData = category.items
        .flatMap((m) => m.genre.split(",").map((g) => g.trim()))
        .find((g) => g.toLowerCase().includes(genre.toLowerCase()))
      if (!genreInData) return undefined
      return () => {
        setCategoryType("movie")
        setCategoryGenre(genreInData)
        setCurrentPage("movies")
        setPath(categoryPath("movie", genreInData))
        setView("category")
      }
    }
  }

  if (hasMovies && movies.length > 0) {
    return () => {
      setCategoryType("movie")
      setCategoryGenre(null)
      setCurrentPage("movies")
      setPath(sectionPath("movie"))
      setView("category")
    }
  }

  return undefined
}

// Production holds the loading screen until the home page's artwork in sight is in;
// local dev shows the page as soon as the local catalog is ready.
const PRELOAD_HOME_IMAGES = !import.meta.env.DEV
/** …but not for longer than this: TMDB takes seconds over an image it hadn't at hand. */
const ARTWORK_PATIENCE_MS = 1500
/** The TV app without the PC: how long its opening waits for the library, once it's known. */
const TV_ALONE_PATIENCE_MS = 6000
/** The library changes in bursts (details coming in, files being copied). */
const AHEAD_AFTER_MS = 400

export default function HomePage() {
  const { lang, t } = useI18n()
  const tmdb = useCatalog()
  const { allMovies, loading, error, hero: tmdbHero, categories, trendingTmdbIds } = tmdb
  // Remote control from the PC (Hermes) opens titles of this catalog (lib/remote/tv-remote.ts).
  useEffect(() => tvRemote.setCatalog(allMovies), [allMovies])
  const scrollViewport = useScrollViewport()

  const [imagesReady, setImagesReady] = useState(
    () => !PRELOAD_HOME_IMAGES || window.location.pathname !== "/"
  )

  const [currentPage, setCurrentPage] = useState("home")
  const [view, setView] = useState<PageView>("home")
  const [categoryType, setCategoryType] = useState<"movie" | "series" | "anime">("movie")
  const [categoryGenre, setCategoryGenre] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  // VICIO TV app: its own home layout (TvHome).
  const tv = useSyncExternalStore(noSubscribe, isTV, () => false)
  // TV: the search screen was opened from the header and stays until closed.
  const searchScreenRef = useRef(false)
  const openSearchScreen = useCallback(() => {
    searchScreenRef.current = true
    setView("search")
  }, [])
  const [searchResults, setSearchResults] = useState<Movie[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [selectedMovie, setSelectedMovie] = useState<Movie | null>(null)
  const [selectedActorId, setSelectedActorId] = useState<number | null>(null)
  const [pendingContentRoute, setPendingContentRoute] = useState<ParsedContentRoute | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [selectedGenres, setSelectedGenres] = useState<string[]>([])
  const [selectedQualities, setSelectedQualities] = useState<string[]>([])
  const [selectedTypes, setSelectedTypes] = useState<string[]>([])
  const [sortBy, setSortBy] = useState("recent")
  const [heroMovieId, setHeroMovieId] = useState<string | null>(null)
  const [visibleHero, setVisibleHero] = useState<Movie | null>(null)
  const [exitingHero, setExitingHero] = useState<Movie | null>(null)
  // Bumped whenever the watch history changes (and on landing back home), so
  // "Continue Watching" is rebuilt from it.
  const [watchHistoryVersion, setWatchHistoryVersion] = useState(0)

  // Re-read progress every time the user lands back on the home view (e.g.
  // after watching something) so "Continue Watching" reflects the latest
  // position without needing a full page reload.
  useEffect(() => {
    if (view === "home") setWatchHistoryVersion((n) => n + 1)
  }, [view])
  useEffect(() => {
    const bump = () => setWatchHistoryVersion((n) => n + 1)
    window.addEventListener(WATCH_PROGRESS_EVENT, bump)
    return () => window.removeEventListener(WATCH_PROGRESS_EVENT, bump)
  }, [])

  // One card per movie left mid-way and per series on the episode it would open
  // (resume or next), newest first.
  const continueWatchingItems = useMemo(() => {
    if (watchHistoryVersion === 0) return []
    const seriesById = new Map(allMovies.filter((item) => item.seriesEpisodes?.length).map((item) => [item.id, item]))
    return listContinueWatching((seriesId) => playableEpisodeRefs(seriesById.get(seriesId)))
      .map((entry) => {
        const movie = findPlayableById(allMovies, entry.id)
        if (!movie) return null
        return { movie, progressRatio: entry.ratio }
      })
      .filter((item): item is { movie: Movie; progressRatio: number } => item !== null)
  }, [watchHistoryVersion, allMovies])

  const continueWatchingProgressById = useMemo(
    () => new Map(continueWatchingItems.map(({ movie, progressRatio }) => [movie.id, progressRatio])),
    [continueWatchingItems]
  )

  const setPath = useCallback((path: string, replace = false) => {
    if (typeof window === "undefined" || samePath(path)) return
    const method = replace ? "replaceState" : "pushState"
    window.history[method](null, "", path)
  }, [])

  const goHome = useCallback((replace = false) => {
    searchScreenRef.current = false
    setView("home")
    setCurrentPage("home")
    setSelectedMovie(null)
    setPath("/", replace)
    scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
  }, [setPath, scrollViewport])

  const hasHeroSynopsis = useCallback((item: Movie | null | undefined) => {
    const description = (item?.description || item?.longDescription || "").trim()
    if (description.length < 24) return false
    return description !== t("movie.fallback")
  }, [t])

  // ---- Genre affinity tracking (localStorage) ----
  const AFFINITY_KEY = "vicio-genre-affinity"
  const getAffinity = useCallback((): Record<string, number> => {
    try {
      const raw = localStorage.getItem(AFFINITY_KEY)
      return raw ? JSON.parse(raw) : {}
    } catch { return {} }
  }, [])

  const trackGenreView = useCallback((genreStr: string) => {
    const genres = genreStr.split(",").map((g) => g.trim().toLowerCase()).filter(Boolean)
    if (genres.length === 0) return
    const affinity = getAffinity()
    for (const genre of genres) {
      affinity[genre] = (affinity[genre] || 0) + 1
    }
    try { localStorage.setItem(AFFINITY_KEY, JSON.stringify(affinity)) } catch { /* ignore */ }
  }, [getAffinity])

  const getUserAffinity = useCallback((movieGenre: string, affinity: Record<string, number>): number => {
    if (Object.keys(affinity).length === 0) return 0.5
    const genres = movieGenre.split(",").map((g) => g.trim().toLowerCase()).filter(Boolean)
    const maxCount = Math.max(...Object.values(affinity), 1)
    let score = 0
    for (const genre of genres) {
      score = Math.max(score, (affinity[genre] || 0) / maxCount)
    }
    return score || 0.5
  }, [])

  // ---- Hero scoring ----
  const HERO_POOL_SIZE = 10
  const currentYear = new Date().getFullYear()

  const scoredHeroCandidates = useMemo(() => {
    const affinity = getAffinity()
    const candidates = allMovies.filter(
      (item) =>
        item.rating >= HERO_MIN_RATING &&
        (item.backdropPath || item.posterPath) &&
        hasHeroSynopsis(item)
    )
    if (candidates.length === 0) return []

    const maxPopularity = Math.max(...candidates.map((m) => m.popularity || 0), 1)
    const years = candidates.map((m) => m.year).filter((y) => y > 0)
    const minYear = Math.min(...years)
    const maxYear = Math.max(...years)
    const yearRange = Math.max(maxYear - minYear, 1)

    const scored = candidates.map((item) => {
      const popularityScore = Math.min((item.popularity || 0) / maxPopularity, 1)
      const trendingScore = trendingTmdbIds.has(item.tmdbId) ? 1 : 0
      const recencyScore = item.year > 0 ? Math.min((item.year - minYear) / yearRange, 1) : 0
      const affinityScore = getUserAffinity(item.genre, affinity)

      const total =
        popularityScore * 0.35 +
        trendingScore * 0.25 +
        recencyScore * 0.15 +
        affinityScore * 0.25

      return { item, score: total }
    })

    return scored.sort((a, b) => b.score - a.score).slice(0, HERO_POOL_SIZE)
  }, [allMovies, trendingTmdbIds, hasHeroSynopsis, getAffinity, getUserAffinity])

  // Local mode: the TV launcher (MyOS) features the same titles in its hero.
  useEffect(() => {
    if (!(import.meta.env.DEV || __VICIO_LOCAL__) || scoredHeroCandidates.length === 0) return
    publishFeatured(
      scoredHeroCandidates.map(({ item }) => item),
      (movie) => translateGenre(movie.genre.split(",")[0]?.trim() || "", lang),
      (count) => `${count} ${count === 1 ? t("common.season") : t("common.seasons")}`,
    )
  }, [scoredHeroCandidates, lang, t])

  // The next title in the pool's order, wrapping around: every candidate gets its
  // turn (picking "the best one that isn't on screen" only ever swapped the top two).
  const chooseNextHero = useCallback((currentId: string | null) => {
    if (scoredHeroCandidates.length === 0) return null
    const index = scoredHeroCandidates.findIndex(({ item }) => item.id === currentId)
    return scoredHeroCandidates[(index + 1) % scoredHeroCandidates.length].item.id
  }, [scoredHeroCandidates])

  useEffect(() => {
    if (scoredHeroCandidates.length === 0) {
      setHeroMovieId(null)
      return
    }
    setHeroMovieId((currentId) => {
      if (currentId && scoredHeroCandidates.some(({ item }) => item.id === currentId)) {
        return currentId
      }
      const tmdbHeroCandidate = tmdbHero
        ? scoredHeroCandidates.find(({ item }) => item.tmdbId === tmdbHero.tmdbId)
        : undefined
      return tmdbHeroCandidate?.item.id || chooseNextHero(currentId)
    })
  }, [scoredHeroCandidates, tmdbHero?.tmdbId, chooseNextHero])

  useEffect(() => {
    if (view !== "home" || scoredHeroCandidates.length < 2) return
    const next = () => setHeroMovieId((currentId) => chooseNextHero(currentId))
    let cancel = () => {}
    const rotationTimer = window.setInterval(() => {
      if (!tv) return next()
      // On the TV not while the viewer is down in the rows, nor on top of a press.
      const page = document.querySelector("[data-tv-snap]")
      if (page && page.scrollTop > page.clientHeight / 2) return
      cancel()
      cancel = whenResting(next)
    }, HERO_ROTATION_MS)
    return () => {
      window.clearInterval(rotationTimer)
      cancel()
    }
  }, [scoredHeroCandidates, view, chooseNextHero, tv])

  const hero = useMemo(() => {
    const found = scoredHeroCandidates.find(({ item }) => item.id === heroMovieId)
    const selected = found?.item || null
    if (selected && tmdbHero?.tmdbId === selected.tmdbId && tmdbHero.duration !== "-") {
      return { ...selected, duration: tmdbHero.duration, durationSeconds: tmdbHero.durationSeconds, trailerUrl: selected.trailerUrl || tmdbHero.trailerUrl }
    }
    return selected
  }, [heroMovieId, tmdbHero, scoredHeroCandidates, hasHeroSynopsis])

  useEffect(() => {
    if (!hero) {
      setVisibleHero(null)
      setExitingHero(null)
      return
    }
    setVisibleHero((current) => {
      if (!current) return hero
      if (current.id === hero.id) return hero
      setExitingHero(current)
      window.setTimeout(() => {
        setExitingHero((previous) => previous?.id === current.id ? null : previous)
      }, HERO_EXIT_MS)
      return hero
    })
  }, [hero])

  useEffect(() => {
    const trimmedQuery = searchQuery.trim()
    if (!trimmedQuery) {
      setSearchResults([])
      setSearchLoading(false)
      // The TV search screen stays open with an empty query (its keyboard is there).
      if (!searchScreenRef.current) setView("home")
      return
    }

    if (view !== "search") setView("search")
    setSearchLoading(true)

    let cancelled = false
    // Debounce so we don't fire a request on every keystroke, and guard
    // against out-of-order responses so a slow, stale request can't
    // overwrite the results of a newer one.
    const debounceId = window.setTimeout(() => {
      tmdb.search(trimmedQuery).then((results) => {
        if (cancelled) return
        setSearchResults(results)
        setSearchLoading(false)
      })
    }, 400)

    return () => {
      cancelled = true
      window.clearTimeout(debounceId)
    }
  }, [searchQuery, tmdb.search])

  const genreFromSlug = useCallback((items: Movie[], genreSlug: string | null) => {
    if (!genreSlug) return null
    return items
      .flatMap((item) => item.genre.split(",").map((genre) => genre.trim()).filter(Boolean))
      .find((genre) => slugifyTitle(genre) === genreSlug) || null
  }, [])

  // Opened from the TV launcher on a title (vicio://movie/123-…, MainActivity): the
  // router below reads the address, so the title's path goes there first.
  useEffect(() => {
    const open = () => {
      const path = takeLaunchPath()
      if (!path || !parseContentRoute(path) || samePath(path)) return
      window.history.pushState(null, "", path)
      window.dispatchEvent(new PopStateEvent("popstate"))
    }
    open()
    window.addEventListener("vicio:launch-path", open)
    return () => window.removeEventListener("vicio:launch-path", open)
  }, [])

  useEffect(() => {
    const applyRoute = () => {
      const actorRoute = parseActorRoute(window.location.pathname)
      if (actorRoute) {
        setSelectedActorId(actorRoute.id)
        setView("actor")
        scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
        return
      }

      const contentRoute = parseContentRoute(window.location.pathname)
      if (contentRoute) {
        const baseItem = allMovies.find((movie) => movie.tmdbId === contentRoute.tmdbId && movie.type === contentRoute.type)
        const item = contentRoute.season && contentRoute.episode
          ? baseItem?.seriesEpisodes?.find((episode) =>
              episode.seasonNumber === contentRoute.season && episode.episodeNumber === contentRoute.episode
            ) || baseItem
          : baseItem
        if (item) {
          setSelectedMovie(item)
          setView(contentRoute.view === "watch" ? "player" : "detail")
          setCurrentPage(contentRoute.type === "movie" ? "movies" : contentRoute.type)
          setPendingContentRoute(null)
          scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
          return
        }
        // Not in catalog — fetch on-demand instead of falling through to browse route
        setPendingContentRoute(contentRoute)
        return
      }

      const browseRoute = parseBrowseRoute(window.location.pathname)
      if (browseRoute) {
        const routeItems = browseRoute.type === "movie" ? tmdb.movies : browseRoute.type === "series" ? tmdb.series : tmdb.anime
        setSelectedMovie(null)
        setCategoryType(browseRoute.type)
        setCategoryGenre(genreFromSlug(routeItems, browseRoute.genreSlug))
        setCurrentPage(browseRoute.type === "movie" ? "movies" : browseRoute.type)
        setView("category")
        scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
        return
      }

      if (!contentRoute) {
        if (window.location.pathname === "/") {
          setView("home")
          setCurrentPage("home")
        }
        return
      }
    }

    applyRoute()
    window.addEventListener("popstate", applyRoute)
    return () => window.removeEventListener("popstate", applyRoute)
  }, [allMovies, genreFromSlug, tmdb.anime, tmdb.movies, tmdb.series, scrollViewport])

  // Fetch content on demand when navigating directly to a URL not in the catalog
  useEffect(() => {
    if (!pendingContentRoute) return
    let cancelled = false
    const fetchContent = async () => {
      const movie = await tmdb.loadDetail(pendingContentRoute.tmdbId, pendingContentRoute.type)
      if (cancelled || !movie) return
      setSelectedMovie(movie)
      setView(pendingContentRoute.view === "watch" ? "player" : "detail")
      setCurrentPage(pendingContentRoute.type === "movie" ? "movies" : pendingContentRoute.type)
      setPendingContentRoute(null)
      scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
    }
    fetchContent()
    return () => { cancelled = true }
  }, [pendingContentRoute, tmdb.loadDetail, scrollViewport])

  const handleNavigate = useCallback((page: string) => {
    if (page === "home") {
      goHome()
    } else if (page === "library") {
      setView("library")
      setCurrentPage(page)
      setPath("/library")
    } else if (page === "movies") {
      trackGenreView("movie")
      setCategoryType("movie")
      setCategoryGenre(null)
      setView("category")
      setCurrentPage("movies")
      setPath(sectionPath("movie"))
    } else if (page === "series") {
      trackGenreView("series")
      setCategoryType("series")
      setCategoryGenre(null)
      setView("category")
      setCurrentPage("series")
      setPath(sectionPath("series"))
    } else if (page === "anime") {
      trackGenreView("anime")
      setCategoryType("anime")
      setCategoryGenre(null)
      setView("category")
      setCurrentPage("anime")
      setPath(sectionPath("anime"))
    } else {
      setCurrentPage(page)
    }
  }, [goHome, setPath, trackGenreView])

  const handlePlay = useCallback((movie: Movie) => {
    const playable = resolvePlayable(movie)
    if (!playable) return
    trackGenreView(movie.genre)
    setSelectedMovie(playable)
    setView("player")
    setPath(watchPath(playable))
    scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
  }, [setPath, trackGenreView, scrollViewport])

  const handleDetails = useCallback((movie: Movie) => {
    trackGenreView(movie.genre)
    setSelectedMovie(movie)
    setView("detail")
    setPath(contentPath(movie))
    scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
  }, [setPath, trackGenreView, scrollViewport])

  const handleMovieClick = useCallback((movie: Movie) => {
    trackGenreView(movie.genre)
    setSelectedMovie(movie)
    setView("detail")
    setPath(contentPath(movie))
    scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
  }, [setPath, trackGenreView, scrollViewport])

  const handleActorClick = useCallback((id: number, name: string) => {
    setSelectedActorId(id)
    setView("actor")
    setPath(actorPath(id, name))
    scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
  }, [setPath, scrollViewport])

  // A filmography credit isn't a full local Movie object — find it in the loaded
  // catalog if it's there, otherwise reuse the same on-demand TMDB fetch the URL
  // router falls back to for a direct link to something outside the catalog.
  const handleCreditClick = useCallback((mediaType: "movie" | "tv", id: number, title: string) => {
    const path = creditContentPath(mediaType, id, title)
    const route = parseContentRoute(path)
    if (!route) return
    setPath(path)
    const item = allMovies.find((movie) => movie.tmdbId === route.tmdbId && movie.type === route.type)
    if (item) {
      setSelectedMovie(item)
      setView("detail")
    } else {
      setPendingContentRoute(route)
    }
    scrollViewport?.scrollTo({ top: 0, behavior: "instant" })
  }, [setPath, scrollViewport, allMovies])


  const handleFilterReset = useCallback(() => {
    setSelectedGenres([])
    setSelectedQualities([])
    setSelectedTypes([])
    setSortBy("recent")
  }, [])

  const handleGenreToggle = useCallback((genre: string) => {
    setSelectedGenres((previous) => previous.includes(genre) ? previous.filter((item) => item !== genre) : [...previous, genre])
  }, [])

  const handleQualityToggle = useCallback((quality: string) => {
    setSelectedQualities((previous) => previous.includes(quality) ? previous.filter((item) => item !== quality) : [...previous, quality])
  }, [])

  const handleTypeToggle = useCallback((type: string) => {
    setSelectedTypes((previous) => previous.includes(type) ? previous.filter((item) => item !== type) : [...previous, type])
  }, [])

  // The TV search shows these under its suggestions while nothing is typed:
  // the most popular titles and the best rated, one card per title.
  const searchSuggestedRows = useMemo(() => {
    const seen = new Set<string>()
    const titles = allMovies.filter((movie) => {
      if (!movie.posterPath || movie.seriesTitle) return false
      const key = `${movie.type}-${movie.tmdbId || movie.id}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    const popular = [...titles]
      .sort((a, b) => Number(trendingTmdbIds.has(b.tmdbId)) - Number(trendingTmdbIds.has(a.tmdbId)) || (b.popularity ?? 0) - (a.popularity ?? 0))
      .slice(0, 8)
    const popularIds = new Set(popular.map((movie) => movie.id))
    const topRated = titles
      .filter((movie) => !popularIds.has(movie.id) && movie.rating > 0)
      .sort((a, b) => b.rating - a.rating)
      .slice(0, 8)
    return [
      { title: t("search.mostViewed"), items: popular },
      { title: t("search.topRated"), items: topRated },
    ].filter((row) => row.items.length > 0)
  }, [allMovies, trendingTmdbIds, t])

  const movies = tmdb.movies
  const series = tmdb.series
  const anime = tmdb.anime
  const moviesByType = useMemo(() => ({ movies, series, anime }), [movies, series, anime])
  const movieGenreCategories = useMemo(() => buildHomeGenreCategories(movies, lang), [lang, movies])
  // A row with no cards is just a title floating over blank space (the local library
  // usually has no Series or Anime, for one) — only rows with something in them show.
  const homeCategories = useMemo(
    () => [...categories, ...movieGenreCategories].filter((category) => category.items.length > 0),
    [categories, movieGenreCategories]
  )

  // Web and phone: the titles as the home lays them out, for their pages to come before
  // anyone opens one (library-ahead.ts).
  const aheadTitles = useMemo(() => {
    if (tv || !PRELOAD_HOME_IMAGES) return null
    const continuing = { title: "", items: continueWatchingItems.map(({ movie }) => movie) }
    const heroes = scoredHeroCandidates.map(({ item }) => item)
    return {
      inSight: [hero, ...rowsInSight([continuing, ...homeCategories]).flatMap((row) => row.items)].filter((movie): movie is Movie => Boolean(movie)),
      soon: heroes,
      // The series themselves too: an episode in "Continue watching" opens its series' page.
      all: [...homeCategories.flatMap((row) => row.items), ...heroes, ...allMovies],
      lang,
    }
  }, [tv, hero, continueWatchingItems, homeCategories, scoredHeroCandidates, allMovies, lang])

  useEffect(() => {
    if (!PRELOAD_HOME_IMAGES || loading || error || imagesReady) return
    const controller = new AbortController()
    // Picked just after the catalog loads.
    if (!hero && scoredHeroCandidates.length > 0) return
    const continueRow = { title: "", items: continueWatchingItems.map(({ movie }) => movie) }
    if (tv) {
      // The TV builds its home, under the opening, while its artwork comes: the app
      // hands each image to the page as soon as it's in (Artwork.kt), and the opening
      // waits for all of them. Without the app, what it opens on loads first.
      const inSight = collectTvHomeImageUrls(hero, [continueRow, ...homeCategories])
      const artwork = window.VicioTV?.loadArtwork ? void loadArtwork(inSight) : preloadImages(inSight, undefined, controller.signal)
      Promise.all([artwork, TvHome.preload()])
        .catch(() => {})
        .then(() => { if (!controller.signal.aborted) setImagesReady(true) })
      return () => controller.abort()
    }
    const inSight = collectHomeImageUrls([hero], rowsInSight([continueRow, ...homeCategories]))
    void MovieDetailPage.preload().catch(() => {})
    const artwork = Promise.race([
      Promise.all([preloadImages(inSight, undefined, controller.signal), aheadTitles && libraryAhead(aheadTitles)]),
      new Promise((resolve) => window.setTimeout(resolve, ARTWORK_PATIENCE_MS)),
    ])
    Promise.all([artwork, whenStaying()])
      .catch(() => {})
      .then(() => (controller.signal.aborted ? undefined : openingFull()))
      .then(async () => {
        if (controller.signal.aborted) return
        setImagesReady(true)
        await openingOver()
        // The code of the other screens, behind it. The player's, got on the way to a film,
        // held its first picture back.
        for (const screen of [PlayerPage, ActorPage, SearchPage, CategoryPage, LibraryPage]) void screen.preload().catch(() => {})
      })
    return () => controller.abort()
  }, [loading, error, imagesReady, scoredHeroCandidates, homeCategories, tv, hero, continueWatchingItems, aheadTitles])

  // Inside: the rest of the home's artwork and of the library, and whatever is added to
  // it. Also when the page was opened on a title, with no opening to do it in.
  useEffect(() => {
    if (!aheadTitles || loading || error || !imagesReady) return
    let timer = 0
    let cancelled = false
    void openingOver().then(() => {
      if (!cancelled) timer = window.setTimeout(() => void libraryAhead(aheadTitles), AHEAD_AFTER_MS)
    })
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [aheadTitles, loading, error, imagesReady])
  useEffect(() => holdLibraryAhead(view === "player"), [view])

  // The TV: the whole library — every title's details and artwork — and the code of
  // every screen, into memory while the opening is up. It ends when this has (TvHome).
  const [tvLoaded, setTvLoaded] = useState(!PRELOAD_HOME_IMAGES)
  const tvLoadingRef = useRef(false)
  useEffect(() => {
    if (!tv || !PRELOAD_HOME_IMAGES || loading || tvLoadingRef.current) return
    tvLoadingRef.current = true
    const screens = [
      TvBrowse.preload(),
      SearchPage.preload(),
      MovieDetailPage.preload(),
      PlayerPage.preload(),
      ActorPage.preload(),
    ]
    const heroes = scoredHeroCandidates.map(({ item }) => item)
    const library = preloadTvLibrary({ movies: allMovies, heroes, lang }, reportVicioProgress)
    // Without the PC it all comes from the internet, 45 s on the box: the opening waits for
    // some of it and the rest arrives behind the home.
    const enough = window.VicioTV?.source?.() === "app"
      ? Promise.race([library, new Promise((resolve) => window.setTimeout(resolve, TV_ALONE_PATIENCE_MS))])
      : library
    Promise.allSettled([enough, ...screens]).then(() => setTvLoaded(true))
  }, [tv, loading, allMovies, scoredHeroCandidates, lang])

  // The TV home's rows. The same objects until something in them changes: TvHome draws
  // again only the rows that did (the hero's rotation used to redraw every card).
  const tvContinueRow = useMemo(
    () => ({
      title: t("home.continue"),
      items: continueWatchingItems.map(({ movie }) => movie),
      progress: (movie: Movie) => continueWatchingProgressById.get(movie.id),
    }),
    [t, continueWatchingItems, continueWatchingProgressById]
  )
  const tvRows = useMemo(
    () => (tvContinueRow.items.length > 0 ? [tvContinueRow, ...homeCategories] : homeCategories),
    [tvContinueRow, homeCategories]
  )

  // The TV app's opening (public/vicio-intro.js) stays until the app has
  // something to show. On the TV's home, TvHome says so once its first screen
  // is painted.
  useEffect(() => {
    if (loading || (!imagesReady && !error)) return
    if (tv && view === "home" && !error) return
    signalVicioReady()
  }, [loading, imagesReady, error, tv, view])

  const selectedSeries = useMemo(() => {
    if (!selectedMovie) return undefined
    if (selectedMovie.seriesEpisodes) return selectedMovie
    if (!selectedMovie.seriesTitle) return undefined
    return allMovies.find((item) => item.title === selectedMovie.seriesTitle && item.seriesEpisodes)
  }, [selectedMovie, allMovies])

  const episodeList = useMemo(() => selectedSeries?.seriesEpisodes || [], [selectedSeries])

  const relatedMovies = useMemo(() => {
    if (!selectedMovie) return []
    const reference = selectedSeries || selectedMovie
    const referenceGenres = new Set(reference.genre.split(",").map((genre) => genre.trim()).filter(Boolean))

    if (reference.type === "movie") {
      return allMovies.filter((item) =>
        item.type === "movie" &&
        item.id !== reference.id &&
        item.genre.split(",").some((genre) => referenceGenres.has(genre.trim()))
      ).slice(0, 10)
    }

    return allMovies.filter((item) =>
      item.id !== reference.id &&
      item.type === reference.type &&
      item.genre.split(",").some((genre) => referenceGenres.has(genre.trim()))
    ).slice(0, 10)
  }, [selectedMovie, selectedSeries, allMovies])

  const categoryItems = useMemo(() => {
    if (categoryType === "movie") return movies
    if (categoryType === "series") return series
    return anime
  }, [categoryType, movies, series, anime])

  const categoryTitles: Record<string, string> = {
    movie: t("common.movies"),
    series: t("common.series"),
    anime: t("common.anime"),
  }

  // The TV's home stays built behind the screens opened from it, just not drawn:
  // coming back to it is immediate (building it again took the box most of a second).
  // Not behind the player, which needs the memory more.
  const [homeSeen, setHomeSeen] = useState(false)
  if (view === "home" ? !homeSeen : view === "player" && homeSeen) setHomeSeen(view === "home")

  // The library's disk (or the PC) isn't there: nothing here could play. In a browser,
  // VICIO WEB's own catalog takes over; this screen, only if that can't be reached either.
  const unavailable = Boolean(tmdb.unavailable)
  const [noWebCatalog, setNoWebCatalog] = useState(false)
  useEffect(() => {
    if (unavailable && hasWebCatalog()) void openWebCatalog().then((left) => setNoWebCatalog(!left))
  }, [unavailable])
  // A title's page is where films are played from: the player's code comes with it.
  useEffect(() => {
    if (view === "detail") void PlayerPage.preload().catch(() => {})
  }, [view])

  if (tmdb.unavailable) {
    if (hasWebCatalog() && !noWebCatalog) return <LoadingScreen />
    return <LibraryUnavailableScreen reason={tmdb.unavailable.reason} checking={tmdb.checking ?? false} onRetry={tmdb.retry ?? (() => window.location.reload())} />
  }

  // TV sections: the rail, filter tabs and a poster grid (TvBrowse).
  const tvShell = {
    currentPage,
    hasSeries: series.length > 0,
    hasAnime: anime.length > 0,
    onNavigate: handleNavigate,
    onOpenSearch: openSearchScreen,
    onPlay: handlePlay,
    onDetails: handleDetails,
  }
  const tvHome = tv && !loading && imagesReady && !error && (view === "home" || (homeSeen && view !== "player"))
  /** A screen, with the TV's home behind it. */
  const overHome = (screen: React.ReactNode) =>
    tvHome ? (
      <>
        <div key="tv-home" className={`tv-home-layer ${view === "home" ? "animate-page-fade" : "tv-away"}`}>
          <Suspense fallback={<PageFallback />}>
            <TvHome featured={visibleHero ?? hero} rows={tvRows} loaded={tvLoaded} active={view === "home"} {...tvShell} currentPage="home" />
          </Suspense>
        </div>
        <Fragment key="screen">{screen}</Fragment>
      </>
    ) : (
      screen
    )

  if (view === "detail" && selectedMovie) {
    return overHome(
      <PageTransition key="detail">
        <Suspense fallback={<PageFallback />}>
          <MovieDetailPage
            // An episode (opened from "Continue Watching", or on the way back from the
            // player) carries no episode list of its own, so the page fell back to
            // TMDB's — listing episodes that aren't on disk. Show its parent series.
            movie={selectedSeries || selectedMovie}
            related={relatedMovies}
            onBack={() => goHome()}
            onPlay={handlePlay}
            onMovieClick={handleMovieClick}
            onActorClick={handleActorClick}
          />
        </Suspense>
      </PageTransition>
    )
  }

  if (view === "actor" && selectedActorId) {
    return overHome(
      <PageTransition key="actor">
        <Suspense fallback={<PageFallback />}>
          <ActorPage
            key={selectedActorId}
            actorId={selectedActorId}
            onBack={() => goHome()}
            onCreditClick={handleCreditClick}
          />
        </Suspense>
      </PageTransition>
    )
  }

  if (view === "player" && selectedMovie) {
    return (
      <PageTransition key="player">
        <Suspense fallback={<PageFallback />}>
          <PlayerPage
            movie={selectedMovie}
            episodes={episodeList}
            seriesId={selectedSeries?.id}
            related={relatedMovies}
            onBack={() => goHome()}
            onPlayMovie={handlePlay}
            onMovieClick={handleMovieClick}
            onActorClick={handleActorClick}
          />
        </Suspense>
      </PageTransition>
    )
  }

  const tvDetailsModal = detailsOpen && (
    <Suspense fallback={null}>
      <MovieDetailsModal movie={selectedMovie} open={detailsOpen} onOpenChange={setDetailsOpen} onPlay={handlePlay} />
    </Suspense>
  )

  if (view === "category" && tv) {
    const genres = [...new Set(categoryItems.flatMap((item) => item.genre.split(",").map((g) => g.trim()).filter(Boolean)))]
      .sort((a, b) => translateGenre(a, lang).localeCompare(translateGenre(b, lang)))
    const groups = [
      { id: "", label: t("common.all"), items: categoryItems },
      ...genres.map((genre) => ({
        id: genre,
        label: translateGenre(genre, lang),
        items: categoryItems.filter((item) => item.genre.split(",").map((g) => g.trim()).includes(genre)),
      })),
    ]
    return overHome(
      <PageTransition key={`category-${categoryType}`}>
        <Suspense fallback={<PageFallback />}>
          <TvBrowse key={categoryType} title={categoryTitles[categoryType]} groups={groups} initialGroup={categoryGenre ?? ""} {...tvShell} />
        </Suspense>
        {tvDetailsModal}
      </PageTransition>
    )
  }

  if (view === "library" && tv) {
    const groups = [
      { id: "all", label: t("library.everything"), items: allMovies },
      ...(movies.length ? [{ id: "movies", label: t("common.movies"), items: movies }] : []),
      ...(series.length ? [{ id: "series", label: t("common.series"), items: series }] : []),
      ...(anime.length ? [{ id: "anime", label: t("common.anime"), items: anime }] : []),
    ]
    return overHome(
      <PageTransition key="library">
        <Suspense fallback={<PageFallback />}>
          <TvBrowse title={t("nav.library")} groups={groups} {...tvShell} />
        </Suspense>
        {tvDetailsModal}
      </PageTransition>
    )
  }

  if (view === "category") {
    return (
      <PageTransition key="category">
        <Suspense fallback={<PageFallback />}>
          <CategoryPage
            type={categoryType}
            title={categoryTitles[categoryType]}
            items={categoryItems}
            onClose={() => goHome()}
            onPlay={handlePlay}
            onDetails={handleDetails}
            initialGenre={categoryGenre}
          />
        </Suspense>
        {detailsOpen && (
          <Suspense fallback={null}>
            <MovieDetailsModal movie={selectedMovie} open={detailsOpen} onOpenChange={setDetailsOpen} onPlay={handlePlay} />
          </Suspense>
        )}
      </PageTransition>
    )
  }

  if (view === "search") {
    return overHome(
      <PageTransition key="search">
        <Suspense fallback={<PageFallback />}>
          <SearchPage
            query={searchQuery}
            onQueryChange={setSearchQuery}
            results={searchResults}
            isLoading={searchLoading}
            onClose={() => {
              searchScreenRef.current = false
              setSearchQuery("")
              setSearchResults([])
              goHome()
            }}
            onPlay={handlePlay}
            onDetails={handleDetails}
            selectedGenres={selectedGenres}
            onGenreToggle={handleGenreToggle}
            selectedQualities={selectedQualities}
            onQualityToggle={handleQualityToggle}
            selectedTypes={selectedTypes}
            onTypeToggle={handleTypeToggle}
            sortBy={sortBy}
            onSortChange={setSortBy}
            onReset={handleFilterReset}
            filterOpen={filterOpen}
            onFilterOpenChange={setFilterOpen}
            suggestedRows={tv ? searchSuggestedRows : undefined}
          />
        </Suspense>
        {detailsOpen && (
          <Suspense fallback={null}>
            <MovieDetailsModal movie={selectedMovie} open={detailsOpen} onOpenChange={setDetailsOpen} onPlay={handlePlay} />
          </Suspense>
        )}
      </PageTransition>
    )
  }

  if (view === "library") {
    return (
      <PageTransition key="library">
        <Suspense fallback={<PageFallback />}>
          <LibraryPage
            onClose={() => {
              goHome()
            }}
            movies={moviesByType.movies}
            series={moviesByType.series}
            anime={moviesByType.anime}
            allItems={allMovies}
            onPlay={handlePlay}
            onDetails={handleDetails}
          />
        </Suspense>
        {detailsOpen && (
          <Suspense fallback={null}>
            <MovieDetailsModal movie={selectedMovie} open={detailsOpen} onOpenChange={setDetailsOpen} onPlay={handlePlay} />
          </Suspense>
        )}
      </PageTransition>
    )
  }

  if (loading || (!imagesReady && !error)) return <LoadingScreen />
  if (error) return <ErrorScreen message={error} />

  if (tv) return overHome(tvDetailsModal)

  return (
    <PageTransition key="home">
      <div className="min-h-screen bg-black">
        <Header
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onOpenSearch={openSearchScreen}
          onNavigate={handleNavigate}
          currentPage={currentPage}
          hasSeries={series.length > 0}
          hasAnime={anime.length > 0}
        />

        <main className="pb-12 sm:pb-16">
          {visibleHero && (
            <div className="full-bleed relative min-h-[85svh] overflow-hidden bg-black sm:min-h-svh">
              {exitingHero && (
                <HeroSection
                  key={`exit-${exitingHero.id}`}
                  movie={exitingHero}
                  onPlay={handlePlay}
                  onDetails={handleDetails}
                  phase="exit"
                />
              )}
              <HeroSection
                key={`enter-${visibleHero.id}`}
                movie={visibleHero}
                onPlay={handlePlay}
                onDetails={handleDetails}
                phase="enter"
              />
            </div>
          )}

          <div className="relative z-20 space-y-5 pt-6 sm:space-y-10 sm:pt-10">
            {homeCategories.map((category, index) => {
              const onViewAll = buildViewAll(
                category,
                { t, movies, series, anime, categoryTitles, setCategoryType, setCategoryGenre, setCurrentPage, setPath, setView }
              )
              return (
                <Fragment key={category.title}>
                  <MovieCarousel
                    title={category.title}
                    items={category.items}
                    onPlay={handlePlay}
                    onDetails={handleDetails}
                    onViewAll={onViewAll}
                  />
                  {/* "Continue watching" sits right after the first row (Películas) rather
                      than above everything, so it doesn't compete with the hero for attention. */}
                  {index === 0 && continueWatchingItems.length > 0 && (
                    <MovieCarousel
                      title={t("home.continue")}
                      items={continueWatchingItems.map(({ movie }) => movie)}
                      onPlay={handlePlay}
                      onDetails={handleDetails}
                      getProgressRatio={(movie) => continueWatchingProgressById.get(movie.id)}
                    />
                  )}
                </Fragment>
              )
            })}
            {/* "Continue watching" normally follows the first row; with no rows at all
                it would never render, so it stands on its own. */}
            {homeCategories.length === 0 && continueWatchingItems.length > 0 && (
              <MovieCarousel
                title={t("home.continue")}
                items={continueWatchingItems.map(({ movie }) => movie)}
                onPlay={handlePlay}
                onDetails={handleDetails}
                getProgressRatio={(movie) => continueWatchingProgressById.get(movie.id)}
              />
            )}
          </div>
        </main>

        {detailsOpen && (
          <Suspense fallback={null}>
            <MovieDetailsModal movie={selectedMovie} open={detailsOpen} onOpenChange={setDetailsOpen} onPlay={handlePlay} />
          </Suspense>
        )}
      </div>
    </PageTransition>
  )
}

function PageTransition({ children }: { children: React.ReactNode }) {
  return <div className="animate-page-fade">{children}</div>
}

function PageFallback() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-black">
      <Spinner className="size-6 text-neutral-500" />
    </div>
  )
}

function LoadingScreen() {
  const scrollViewport = useScrollViewport()

  // Block scrolling while loading. This used to toggle overflow on
  // html/body, which drops the native scrollbar and shifts all content
  // sideways by its width for as long as loading takes — the ScrollArea
  // viewport has its own custom (non-native, layout-neutral) scrollbar, so
  // locking overflow here never moves anything.
  useEffect(() => {
    if (!scrollViewport) return
    const previousOverflow = scrollViewport.style.overflow
    const previousOverscroll = scrollViewport.style.overscrollBehavior
    scrollViewport.style.overflow = "hidden"
    scrollViewport.style.overscrollBehavior = "none"
    return () => {
      scrollViewport.style.overflow = previousOverflow
      scrollViewport.style.overscrollBehavior = previousOverscroll
    }
  }, [scrollViewport])

  return (
    <div className="fixed inset-0 z-50 h-[100dvh] max-h-[100dvh] w-full overflow-hidden bg-black text-center overscroll-none touch-none">
      <div className="absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center">
        <VicioTextLoader />
      </div>
    </div>
  )
}

function ErrorScreen({ message }: { message: string }) {
  const { t } = useI18n()
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-black px-4">
      <div className="flex size-16 items-center justify-center rounded-full bg-neutral-900 transition-transform hover:scale-110">
        <span className="text-2xl text-neutral-600">!</span>
      </div>
      <p className="text-sm text-neutral-400">{message}</p>
      <button
        onClick={() => window.location.reload()}
        className="cursor-pointer rounded-lg border border-neutral-800 px-4 py-2 text-sm text-neutral-300 transition-all hover:scale-105 hover:bg-neutral-900 hover:text-white active:scale-95"
      >
        {t("common.retry")}
      </button>
    </div>
  )
}

