import { TMDB_LOCALES, translateGenre, type Lang } from "@/i18n/translations"
import { pickTrailer, videoLanguages as videoLanguagesOf, type TMDbVideo } from "@/lib/trailers"
import { seasonGroups } from "@/lib/season-groups.mjs"

const ACCESS_TOKEN = import.meta.env.PUBLIC_TMDB_TOKEN as string | undefined

declare global {
  interface Window {
    /** The home page's answers, asked for by the page's head before any of this loads (layouts/main.astro). */
    __vicioHome?: { language: string; response: Promise<Response> }
  }
}

const BASE_URL = "https://api.themoviedb.org/3"
export const IMG_URL = "https://image.tmdb.org/t/p"

interface TMDbPageResponse<T> { page: number; results: T[]; total_pages: number; total_results: number }
export interface TMDbMovie {
  id: number; title?: string; name?: string; original_title?: string; original_name?: string
  poster_path: string | null; backdrop_path: string | null
  overview?: string; vote_average?: number; release_date?: string; first_air_date?: string; genre_ids?: number[]
  media_type?: string; original_language: string; popularity: number
}
export interface TMDbMovieDetail {
  id: number; title?: string; name?: string; original_title?: string; original_name?: string
  poster_path: string | null; backdrop_path: string | null
  overview: string; vote_average: number; release_date?: string; first_air_date?: string; runtime?: number | null
  episode_run_time?: number[]; last_episode_to_air?: { runtime?: number | null } | null
  genres?: { id: number; name: string }[]; spoken_languages?: { iso_639_1: string; english_name: string }[]
  created_by?: { id: number; name: string }[]
  production_companies?: { id: number; name: string; origin_country?: string }[]
  networks?: { id: number; name: string; origin_country?: string }[]
  seasons?: { id: number; name: string; season_number: number; episode_count: number; air_date?: string | null }[]
  production_countries: { iso_3166_1: string; name: string }[]; number_of_seasons?: number
  number_of_episodes?: number; status: string; popularity: number; tagline: string; vote_count: number
}
interface Genre { id: number; name: string }
interface TMDbGenreResponse { genres: Genre[] }
const GENRE_CACHE = new Map<Lang, Genre[]>()

// ---- Global throttle for every TMDB API call ----
// TMDB rate-limits per IP (~40-50 requests/s, ~20 connections). Callers each run their
// own concurrency (catalog load, detail enrichment, the dev image warm-up crawling
// every cast member...), and together they used to burst far past that: TMDB answered
// 429, sometimes on the CORS preflight itself, which the browser then reports as a
// CORS error and fetch() rejects with a bare TypeError. Every request goes through
// here, so the total stays under the limit whoever is asking.
const MAX_IN_FLIGHT = 8
const MIN_START_GAP_MS = 30 // ≈33 requests/s at most
let inFlight = 0
let nextStartAt = 0
let pausedUntil = 0
const slotQueue: (() => void)[] = []

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function acquireSlot(): Promise<void> {
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight++
  } else {
    // released slots are handed straight to the next waiter (inFlight unchanged)
    await new Promise<void>((resolve) => slotQueue.push(resolve))
  }
  // Space out request starts: each caller reserves its own start time synchronously,
  // so waiters never wake together. If a 429 paused everyone meanwhile, reserve again.
  for (;;) {
    const now = Date.now()
    const startAt = Math.max(now, nextStartAt, pausedUntil)
    nextStartAt = startAt + MIN_START_GAP_MS
    if (startAt > now) await sleep(startAt - now)
    if (Date.now() >= pausedUntil) return
  }
}

function releaseSlot(): void {
  const next = slotQueue.shift()
  if (next) next()
  else inFlight--
}

// The token carries TMDB's API key, which can go in the address. As a header, the browser
// asks TMDB's permission before each request (a CORS preflight): two round trips for one.
function signed(endpoint: string, token: string): [string, RequestInit?] {
  try {
    const { aud } = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { aud?: unknown }
    if (typeof aud === "string" && /^[0-9a-f]{32}$/.test(aud)) return [`${BASE_URL}${endpoint}${endpoint.includes("?") ? "&" : "?"}api_key=${aud}`]
  } catch {
    // Not that kind of token.
  }
  return [`${BASE_URL}${endpoint}`, { headers: { Authorization: `Bearer ${token}` } }]
}

// ---- What the home page asks before it appears, all in one answer (api/home.js) ----
const HOME_PATIENCE_MS = 5000
let homeAnswers: Record<string, unknown> = {}

/** VICIO WEB: gets them. Without them (another host, an error) each one is asked to TMDB. */
export async function loadHomeAnswers(lang: Lang): Promise<void> {
  const language = locale(lang)
  const early = window.__vicioHome
  window.__vicioHome = undefined
  try {
    const request = early?.language === language ? early.response : fetch(`/api/home?language=${language}`)
    const response = await Promise.race([request, sleep(HOME_PATIENCE_MS)])
    if (!response?.ok) return
    const home = (await response.json()) as { answers?: Record<string, unknown> }
    if (home.answers) homeAnswers = home.answers
  } catch {
    // As without them.
  }
}

async function apiFetch<T>(endpoint: string, retries = 4): Promise<T> {
  if (Object.hasOwn(homeAnswers, endpoint)) return homeAnswers[endpoint] as T
  const token = ACCESS_TOKEN?.trim()
  if (!token || token === "undefined" || token === "null") {
    throw new Error("TMDB token missing: PUBLIC_TMDB_TOKEN is not available in this build.")
  }
  for (let attempt = 0; attempt <= retries; attempt++) {
    await acquireSlot()
    let res: Response
    try {
      res = await fetch(...signed(endpoint, token))
    } catch (error) {
      // Network failure — including a 429 on the CORS preflight, which surfaces as
      // a TypeError rather than a response. Back off and retry like a 429.
      releaseSlot()
      if (attempt === retries) throw error
      const wait = Math.pow(2, attempt) * 500 + Math.random() * 250
      pausedUntil = Math.max(pausedUntil, Date.now() + wait)
      await sleep(wait)
      continue
    }
    releaseSlot()
    if (res.status === 429) {
      // Rate limited: pause every caller, not just this one, then retry.
      const retryAfterS = Number(res.headers.get("Retry-After"))
      const wait = Number.isFinite(retryAfterS) && retryAfterS > 0
        ? retryAfterS * 1000
        : Math.pow(2, attempt) * 500 + Math.random() * 250
      pausedUntil = Math.max(pausedUntil, Date.now() + wait)
      await sleep(wait)
      continue
    }
    if (!res.ok) {
      const detail = res.status === 401
        ? "Check that PUBLIC_TMDB_TOKEN is a TMDB v4 Read Access Token and redeploy."
        : res.statusText
      throw new Error(`TMDB error ${res.status}: ${detail}`)
    }
    return res.json()
  }
  throw new Error(`TMDB rate limit exceeded after ${retries} retries: ${endpoint}`)
}

// ---- What TMDB already answered, in memory while the page is open ----
const memory = new Map<string, { answer: Promise<unknown>; value?: unknown }>()

/** Asks once: the same question again gets the same answer. Failed ones are forgotten. */
function remember<T>(key: string, ask: () => Promise<T>, good: (value: T) => boolean): Promise<T> {
  const known = memory.get(key)
  if (known) return known.answer as Promise<T>
  const entry: { answer: Promise<T>; value?: unknown } = { answer: ask() }
  memory.set(key, entry)
  entry.answer.then(
    (value) => {
      if (good(value)) entry.value = value
      else memory.delete(key)
    },
    () => memory.delete(key)
  )
  return entry.answer
}

/** The same request again gets the same answer: what a title's page asks was asked on aiming at it. */
function askOnce<T>(endpoint: string): Promise<T> {
  return remember(`GET ${endpoint}`, () => apiFetch<T>(endpoint), () => true)
}

function locale(lang: Lang) { return TMDB_LOCALES[lang] }
function videoLanguages(lang: Lang) {
  return encodeURIComponent(videoLanguagesOf(locale(lang)))
}
function normalizeGenreName(name: string, lang: Lang) {
  return translateGenre(name, lang)
}
function normalizeGenreList(genres: Genre[], lang: Lang): Genre[] {
  return genres.map((genre) => ({
    ...genre,
    name: normalizeGenreName(genre.name, lang),
  }))
}

export async function fetchGenres(lang: Lang = "en"): Promise<Genre[]> {
  const cached = GENRE_CACHE.get(lang)
  if (cached) return cached
  const language = locale(lang)
  const [movieRes, tvRes] = await Promise.all([
    apiFetch<TMDbGenreResponse>(`/genre/movie/list?language=${language}`),
    apiFetch<TMDbGenreResponse>(`/genre/tv/list?language=${language}`),
  ])
  const movieGenres = normalizeGenreList(movieRes.genres || [], lang)
  const tvGenres = normalizeGenreList(tvRes.genres || [], lang)
  const merged = [...movieGenres, ...tvGenres.filter((g) => !movieGenres.some((m) => m.id === g.id))]
  GENRE_CACHE.set(lang, merged)
  return merged
}

type PagedResult = { items: TMDbMovie[]; totalPages: number }
function toPagedResult(data: TMDbPageResponse<TMDbMovie>): PagedResult {
  return { items: Array.isArray(data.results) ? data.results : [], totalPages: data.total_pages || 1 }
}

export async function fetchTrending(type: "movie" | "tv" = "movie", page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/trending/${type}/week?language=${locale(lang)}&page=${page}`)
  return toPagedResult(data)
}
export async function fetchTrendingAll(page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/trending/all/week?language=${locale(lang)}&page=${page}`)
  return toPagedResult(data)
}
export async function fetchPopular(type: "movie" | "tv" = "movie", page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/${type}/popular?language=${locale(lang)}&page=${page}`)
  return toPagedResult(data)
}
export async function fetchNowPlaying(page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/movie/now_playing?language=${locale(lang)}&page=${page}`)
  return toPagedResult(data)
}
export async function fetchTopRated(type: "movie" | "tv" = "movie", page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/${type}/top_rated?language=${locale(lang)}&page=${page}`)
  return toPagedResult(data)
}
export async function discoverByGenre(genreId: number, type: "movie" | "tv" = "movie", page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/discover/${type}?language=${locale(lang)}&page=${page}&with_genres=${genreId}&sort_by=popularity.desc`)
  return toPagedResult(data)
}
export async function searchMulti(query: string, page = 1, lang: Lang = "en") {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/search/multi?query=${encodeURIComponent(query)}&language=${locale(lang)}&page=${page}`)
  return Array.isArray(data.results) ? data.results : []
}
export async function fetchDetail(id: number, type: "movie" | "tv" = "movie", lang: Lang = "en") {
  return apiFetch<TMDbMovieDetail>(`/${type}/${id}?language=${locale(lang)}`)
}

interface TMDbVideosResponse { results?: TMDbVideo[] }
export async function fetchDetailWithVideos(id: number, type: "movie" | "tv" = "movie", lang: Lang = "en") {
  const known = recallCreativeCredits(id, type, lang)
  if (known?.detail) return { detail: known.detail, trailerUrl: known.trailerUrl }
  const [detail, videos] = await Promise.all([
    fetchDetail(id, type, lang),
    apiFetch<TMDbVideosResponse>(`/${type}/${id}/videos?language=${locale(lang)}&include_video_language=${videoLanguages(lang)}`),
  ])
  return { detail, trailerUrl: trailerOf(videos, lang) }
}

function trailerOf(videos: TMDbVideosResponse | undefined, lang: Lang): string | null {
  const trailer = pickTrailer(videos?.results, locale(lang))
  return trailer ? `https://www.youtube.com/embed/${trailer.key}?autoplay=1&mute=0&controls=1` : null
}

export async function mapGenres(ids: number[] = [], lang: Lang = "en") {
  const genres = await fetchGenres(lang)
  const map: Record<number, string> = {}
  for (const genre of genres) map[genre.id] = normalizeGenreName(genre.name, lang)
  return (Array.isArray(ids) ? ids : []).map((id) => map[id]).filter(Boolean).join(", ")
}

export interface TMDbCast { id: number; name: string; character: string; profile_path: string | null; order: number }
export interface TMDbCrew { id: number; name: string; job: string; department: string; profile_path: string | null }
interface TMDbCreditsResponse { cast: TMDbCast[]; crew?: TMDbCrew[] }
export interface TMDbCreativeCredits {
  cast: TMDbCast[]
  crew: TMDbCrew[]
  detail: TMDbMovieDetail | null
  trailerUrl: string | null
}
export async function fetchCredits(id: number, type: "movie" | "tv" = "movie", lang: Lang = "en") {
  try {
    const data = await apiFetch<TMDbCreditsResponse>(`/${type}/${id}/credits?language=${locale(lang)}`)
    return (data.cast || []).slice(0, 12)
  } catch {
    return []
  }
}

// The crew a title's page names (MovieDetailPage). TMDB lists everybody, hundreds.
const CREATIVE_JOBS = new Set([
  "Director", "Series Director", "Episode Director", "Co-Director",
  "Creator", "Original Creator", "Story", "Screenplay", "Writer",
])

type TMDbTitle = TMDbMovieDetail & { credits?: TMDbCreditsResponse; videos?: TMDbVideosResponse }

function creativeCreditsOf({ credits, videos, ...detail }: TMDbTitle, lang: Lang): TMDbCreativeCredits {
  return {
    cast: (credits?.cast || []).slice(0, 12),
    crew: (credits?.crew || []).filter((person) => CREATIVE_JOBS.has(person.job)),
    detail,
    trailerUrl: trailerOf(videos, lang),
  }
}

async function askCreativeCredits(id: number, type: "movie" | "tv", lang: Lang): Promise<TMDbCreativeCredits> {
  try {
    // One request: TMDB adds the credits and the videos to the title's details.
    return creativeCreditsOf(
      await apiFetch<TMDbTitle>(
        `/${type}/${id}?language=${locale(lang)}&append_to_response=credits,videos&include_video_language=${videoLanguages(lang)}`
      ),
      lang
    )
  } catch {
    return { cast: [], crew: [], detail: null, trailerUrl: null }
  }
}

const creditsKey = (id: number, type: string, lang: Lang) => `credits ${type} ${id} ${lang}`

export function fetchCreativeCredits(id: number, type: "movie" | "tv" = "movie", lang: Lang = "en"): Promise<TMDbCreativeCredits> {
  return remember(creditsKey(id, type, lang), () => askCreativeCredits(id, type, lang), (credits) => credits.detail !== null)
}

/**
 * TV app: many titles at once from the PC, which asks TMDB (scripts/title-details.mjs).
 * fetchCreativeCredits answers with them from then on, and asks for any missing.
 */
export async function primeCreativeCredits(titles: { id: number; type: "movie" | "tv" }[], lang: Lang): Promise<void> {
  try {
    const response = await fetch(`/api/titles?language=${locale(lang)}&videos=${videoLanguages(lang)}`, {
      method: "POST",
      body: JSON.stringify(titles.map(({ id, type }) => [type, id])),
    })
    if (!response.ok) return
    const answers: (TMDbTitle | null)[] = await response.json()
    answers.forEach((title, index) => {
      if (!title) return
      const value = creativeCreditsOf(title, lang)
      memory.set(creditsKey(titles[index].id, titles[index].type, lang), { answer: Promise.resolve(value), value })
    })
  } catch {
    // No PC, or an older one: each title asks for its own.
  }
}

/** By language: what Vercel's network keeps of the titles the home page shows. */
const titleAnswers = new Map<Lang, Promise<void>>()

/** VICIO WEB: the same for the titles of its home page, already put together (api/home.js). */
export function loadTitleAnswers(lang: Lang): Promise<void> {
  let loading = titleAnswers.get(lang)
  if (loading) return loading
  loading = (async () => {
    const response = await fetch(`/api/home?language=${locale(lang)}&part=titles`)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const { titles } = (await response.json()) as { titles?: Record<string, TMDbTitle> }
    for (const [title, answer] of Object.entries(titles ?? {})) {
      const [type, id] = title.split("/")
      const key = creditsKey(Number(id), type, lang)
      if (memory.has(key)) continue
      const value = creativeCreditsOf(answer, lang)
      memory.set(key, { answer: Promise.resolve(value), value })
    }
  })().catch(() => {
    // Another host, or an error: each title asks for its own, and this is tried again.
    titleAnswers.delete(lang)
  })
  titleAnswers.set(lang, loading)
  return loading
}

/** The same, if it's already here (preloaded, or seen before). */
export function recallCreativeCredits(id: number, type: "movie" | "tv", lang: Lang): TMDbCreativeCredits | null {
  return (memory.get(creditsKey(id, type, lang))?.value as TMDbCreativeCredits | undefined) ?? null
}

export interface TMDbPerson {
  id: number
  name: string
  biography: string
  birthday: string | null
  deathday: string | null
  place_of_birth: string | null
  gender: number
  profile_path: string | null
  known_for_department: string
  also_known_as: string[]
  homepage: string | null
}
const personKey = (id: number, lang: Lang) => `person ${id} ${lang}`
const personCreditsKey = (id: number, lang: Lang) => `person credits ${id} ${lang}`

/** An actor's details and titles, if they're already here (preloaded, or seen before). */
export function recallPerson(id: number, lang: Lang): { person: TMDbPerson; credits: TMDbPersonCredit[] } | null {
  const person = memory.get(personKey(id, lang))?.value as TMDbPerson | undefined
  const credits = memory.get(personCreditsKey(id, lang))?.value as TMDbPersonCredit[] | undefined
  return person && credits ? { person, credits } : null
}

export function fetchPersonDetails(id: number, lang: Lang = "en"): Promise<TMDbPerson | null> {
  return remember(
    personKey(id, lang),
    () => apiFetch<TMDbPerson>(`/person/${id}?language=${locale(lang)}`).catch(() => null),
    (person) => person !== null
  )
}

export interface TMDbPersonCredit {
  id: number
  mediaType: "movie" | "tv"
  title: string
  character: string
  posterPath: string | null
  year: number
  voteAverage: number
}
interface TMDbCombinedCreditsResponse {
  cast?: {
    id: number
    media_type: "movie" | "tv"
    title?: string
    name?: string
    character?: string
    poster_path: string | null
    release_date?: string
    first_air_date?: string
    vote_average?: number
  }[]
}
export function fetchPersonCombinedCredits(id: number, lang: Lang = "en"): Promise<TMDbPersonCredit[]> {
  return remember(personCreditsKey(id, lang), () => askPersonCombinedCredits(id, lang), (credits) => credits.length > 0)
}

async function askPersonCombinedCredits(id: number, lang: Lang): Promise<TMDbPersonCredit[]> {
  try {
    const data = await apiFetch<TMDbCombinedCreditsResponse>(`/person/${id}/combined_credits?language=${locale(lang)}`)
    const seen = new Set<string>()
    const credits: TMDbPersonCredit[] = []
    for (const item of data.cast || []) {
      if (item.media_type !== "movie" && item.media_type !== "tv") continue
      const key = `${item.media_type}-${item.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const date = item.release_date || item.first_air_date || ""
      credits.push({
        id: item.id,
        mediaType: item.media_type,
        title: item.title || item.name || "",
        character: item.character || "",
        posterPath: item.poster_path,
        year: date ? Number(date.slice(0, 4)) || 0 : 0,
        voteAverage: item.vote_average || 0,
      })
    }
    return credits.sort((a, b) => b.year - a.year)
  } catch {
    return []
  }
}

export interface TMDbEpisode {
  id: number
  name: string
  overview: string
  episode_number: number
  season_number: number
  runtime?: number | null
  still_path: string | null
  vote_average?: number
  air_date?: string
}

interface TMDbSeasonResponse {
  id: number
  name: string
  season_number: number
  episodes?: TMDbEpisode[]
}

export async function fetchTvSeasonEpisodes(id: number, seasonNumber: number, lang: Lang = "en"): Promise<TMDbEpisode[]> {
  try {
    const data = await askOnce<TMDbSeasonResponse>(`/tv/${id}/season/${seasonNumber}?language=${locale(lang)}`)
    return Array.isArray(data.episodes) ? data.episodes : []
  } catch {
    return []
  }
}

interface TMDbEpisodeGroupSummary {
  id: string
  name: string
  type: number
  group_count: number
  episode_count: number
}

interface TMDbEpisodeGroupsResponse {
  results?: TMDbEpisodeGroupSummary[]
}

interface TMDbEpisodeGroupDetail {
  id: string
  name: string
  type: number
  group_count: number
  episode_count: number
  groups?: {
    id: string
    name: string
    order: number
    episodes?: TMDbEpisode[]
  }[]
}

export interface TMDbEpisodeGroupSeason {
  season: number
  title: string
  episodes: TMDbEpisode[]
}

/** `namesOnly`: how many seasons there are and their titles, without their episodes. */
export async function fetchTvEpisodeGroupSeasons(
  id: number,
  expectedEpisodes = 0,
  currentSeasonCount = 0,
  lang: Lang = "en",
  localizedSeasonNames: Record<number, string> = {},
  namesOnly = false
): Promise<TMDbEpisodeGroupSeason[]> {
  try {
    const list = await askOnce<TMDbEpisodeGroupsResponse>(`/tv/${id}/episode_groups`)
    for (const summary of seasonGroups(list.results, expectedEpisodes, currentSeasonCount)) {
      try {
        const endpoint = `/tv/episode_group/${summary.id}?language=${locale(lang)}`
        const outline = namesOnly ? (homeAnswers[`outline ${endpoint}`] as TMDbEpisodeGroupDetail | undefined) : undefined
        const detail = outline ?? (await askOnce<TMDbEpisodeGroupDetail>(endpoint))
        const seasons = (detail.groups || [])
          .filter((group) => (group.episodes || []).length > 0)
          .sort((a, b) => a.order - b.order)
          .map((group, index) => {
            const seasonNumber = index + 1
            return {
              season: seasonNumber,
              title: localizedSeasonNames[seasonNumber] || group.name || `Season ${seasonNumber}`,
              episodes: group.episodes || [],
            }
          })
        if (seasons.length > Math.max(1, currentSeasonCount)) return seasons
      } catch {
        // Try the next episode group when one group detail is unavailable.
      }
    }
  } catch {
    return []
  }

  return []
}

export async function fetchAnime(page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/discover/tv?language=${locale(lang)}&page=${page}&with_keywords=210024&sort_by=popularity.desc`)
  return toPagedResult(data)
}

export async function fetchAnimeByGenre(page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/discover/tv?language=${locale(lang)}&page=${page}&with_genres=16&with_origin_country=JP&sort_by=popularity.desc`)
  return toPagedResult(data)
}

export async function fetchAnimeTopRated(page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/discover/tv?language=${locale(lang)}&page=${page}&with_keywords=210024&sort_by=vote_average.desc&vote_count.gte=100`)
  return toPagedResult(data)
}

export async function fetchTvTopRated(page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/tv/top_rated?language=${locale(lang)}&page=${page}`)
  return toPagedResult(data)
}

export async function fetchTvTrending(page = 1, lang: Lang = "en"): Promise<PagedResult> {
  const data = await apiFetch<TMDbPageResponse<TMDbMovie>>(`/trending/tv/week?language=${locale(lang)}&page=${page}`)
  return toPagedResult(data)
}

interface TMDbBackdrop {
  file_path: string
  width: number
  height: number
  aspect_ratio: number
  vote_average: number
}
interface TMDbImagesResponse {
  backdrops: TMDbBackdrop[]
}

export async function fetchImages(id: number, type: "movie" | "tv" = "movie"): Promise<string[]> {
  try {
    const data = await askOnce<TMDbImagesResponse>(`/${type}/${id}/images`)
    const backdrops = (data.backdrops || [])
      .filter((b) => b.width >= 1280 && b.file_path)
      .sort((a, b) => b.vote_average - a.vote_average)
    return backdrops.map((b) => b.file_path)
  } catch {
    return []
  }
}
