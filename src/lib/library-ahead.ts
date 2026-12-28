// VICIO WEB and the phone app: what a title's page needs — TMDB's texts, its artwork, the
// faces of its cast — comes before anyone opens it, as on the TV (tv-preload.ts). What the
// home shows first, while the opening is on screen; the rest goes on behind once inside,
// in the order the home lays it out, and it stops while something plays.
//
// Nothing is kept but what the browser caches by itself. How much artwork comes depends on
// who pays for it: on phone data, only what is in sight.
import { backdropUrl, posterUrl, stillUrl, tmdbMediaType, type Movie } from "@/lib/data"
import { dataCap } from "@/lib/network"
import {
  fetchCreativeCredits, fetchImages, fetchPersonCombinedCredits, fetchPersonDetails, fetchTvEpisodeGroupSeasons, fetchTvSeasonEpisodes,
  IMG_URL, loadTitleAnswers, primeCreativeCredits, recallCreativeCredits, type TMDbCast,
} from "@/lib/tmdb"
import type { Lang } from "@/i18n/translations"

/** "all": the whole library's. "some": what is in sight, and a small one of the rest. "texts": none. */
export type Budget = "all" | "some" | "texts"

/** The library on the PC is well under this; TMDB's whole catalogue isn't. */
const MAX_TITLES = 150
const FACES = 8
/** Episodes of a series whose picture its page shows without going far down. */
const EPISODES = 12

/** The page comes from the PC through the house's own network, not through Tailscale. */
const atHome = () => /^(localhost|127\.0\.0\.1|10\.[\d.]+|192\.168\.[\d.]+|172\.(1[6-9]|2\d|3[01])\.[\d.]+)$/.test(location.hostname)

export function artworkBudget(): Budget {
  const net = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string; effectiveType?: string } }).connection
  if (net?.saveData || /2g/.test(net?.effectiveType ?? "")) return "texts"
  if (atHome() && net?.type !== "cellular") return "all"
  if (dataCap() !== null || net?.effectiveType === "3g") return "some"
  // An iPhone (or Brave) doesn't say what it's connected through.
  const phone = window.matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) <= 500
  return phone && net?.type !== "wifi" ? "some" : "all"
}

/** The page shows its poster apart from here up (MovieDetailPage: `sm:block`). */
const wide = () => window.innerWidth >= 640
const some = (urls: (string | null | false | undefined)[]) => [...new Set(urls.filter((url): url is string => Boolean(url)))]

/** What a title's page opens on. */
const cover = (movie: Movie, withPoster: boolean) => [
  backdropUrl(movie.backdropPath, "w1280") ?? posterUrl(movie.posterPath, "w500"),
  withPoster && posterUrl(movie.posterPath, "w500"),
]
/** Some 15 KB: what the page shows while its backdrop comes, on phone data. */
const glimpse = (movie: Movie) => backdropUrl(movie.backdropPath, "w300")
const faces = (cast: TMDbCast[]) => cast.filter((actor) => actor.profile_path).slice(0, FACES).map((actor) => `${IMG_URL}/w185${actor.profile_path}`)
const stills = (movie: Movie) => (movie.seriesEpisodes ?? []).slice(0, EPISODES).map((episode) => stillUrl(episode.stillPath ?? null, "w300"))

const keyOf = (movie: Movie) => `${tmdbMediaType(movie)}-${movie.tmdbId}`

/**
 * The titles, once each, those in sight first. An episode ("Continue watching") stands for
 * its series: that's the page it opens.
 */
export function orderTitles(inSight: Movie[], all: Movie[], max = MAX_TITLES): { first: Movie[]; rest: Movie[] } {
  const pages = new Map<string, Movie>()
  for (const movie of all) if (!movie.seriesTitle && !pages.has(keyOf(movie))) pages.set(keyOf(movie), movie)
  const seen = new Set<string>()
  const once = (movies: Movie[]) =>
    movies
      .filter((movie) => movie.tmdbId > 0 && !seen.has(keyOf(movie)) && seen.add(keyOf(movie)))
      .map((movie) => pages.get(keyOf(movie)) ?? movie)
  const first = once(inSight)
  return { first, rest: once(all).slice(0, Math.max(0, max - first.length)) }
}

// ---- Images, a few at a time, behind whatever the page itself is asking for ----

interface Entry {
  url: string
  waiting: boolean
  urgent: boolean
  settled: Promise<void>
  settle: () => void
}
/** How many at once: as many as this connection brings quickly. */
const LANES = { min: 2, start: 4, max: 8 }
const QUICK_MS = 250
const SLOW_MS = 700
let lanes = LANES.start
/** One that never answers doesn't keep its place. */
const IMAGE_MS = 15_000
const entries = new Map<string, Entry>()
const here = new Set<string>()
/** Whether that image is already loaded. */
export const isHere = (url: string) => here.has(url)
let queue: Entry[] = []
let running = 0
/** On their way: how to leave each for later. */
const leaving = new Map<Entry, () => void>()
/** Those of the page being opened: nothing else starts until they are in. */
let urgent = 0
let playing = false

const held = () => playing || document.hidden || urgent > 0

function start(entry: Entry) {
  entry.waiting = false
  if (entry.urgent) urgent++
  else running++
  const began = performance.now()
  const image = new Image()
  const stop = () => {
    image.onload = image.onerror = null
    window.clearTimeout(timer)
    leaving.delete(entry)
  }
  const done = (ok: boolean) => {
    if (!image.onload) return
    stop()
    if (ok) here.add(entry.url)
    else entries.delete(entry.url)
    if (entry.urgent) urgent--
    else {
      running--
      const took = performance.now() - began
      if (took > SLOW_MS) lanes = Math.max(LANES.min, lanes - 1)
      else if (ok && took < QUICK_MS) lanes = Math.min(LANES.max, lanes + 1)
    }
    entry.settle()
    pump()
  }
  const timer = window.setTimeout(() => done(false), IMAGE_MS)
  image.decoding = "async"
  image.fetchPriority = entry.urgent ? "high" : "low"
  image.onload = () => done(true)
  image.onerror = () => done(false)
  image.src = entry.url
  leaving.set(entry, () => {
    stop()
    image.src = ""
    if (entry.urgent) urgent--
    else running--
    entry.urgent = false
    entry.waiting = true
    queue.unshift(entry)
  })
}

function pump() {
  while (running < lanes && queue.length > 0 && !held()) start(queue.shift()!)
}
if (typeof document !== "undefined") document.addEventListener("visibilitychange", pump)

/** Resolves when they are all in (or can't be). `now`: at once, the others wait. */
function load(urls: string[], { now = false, onSettled }: { now?: boolean; onSettled?: () => void } = {}): Promise<void> {
  const wanted = urls.map((url) => {
    let entry = entries.get(url)
    if (!entry) {
      let settle = () => {}
      const settled = new Promise<void>((resolve) => (settle = resolve))
      entry = { url, waiting: true, urgent: now, settled, settle }
      entries.set(url, entry)
      if (!now) queue.push(entry)
    }
    return entry
  })
  if (now) {
    const ahead = new Set(wanted.filter((entry) => entry.waiting))
    queue = queue.filter((entry) => !ahead.has(entry))
    for (const entry of ahead) {
      entry.urgent = true
      start(entry)
    }
  }
  pump()
  return Promise.all(wanted.map((entry) => entry.settled.then(onSettled))).then(() => {})
}

/** While a film plays the connection is all for it, from the moment it's asked for. */
export function holdLibraryAhead(hold: boolean) {
  playing = hold
  if (hold) for (const leave of [...leaving.values()]) leave()
  pump()
}

// ---- TMDB's texts ----

const recall = (movie: Movie, lang: Lang) => recallCreativeCredits(movie.tmdbId, tmdbMediaType(movie), lang)

/** Many titles in one answer: from the PC, or from Vercel's network. */
async function loadTexts(movies: Movie[], lang: Lang): Promise<void> {
  const missing = movies.filter((movie) => !recall(movie, lang))
  if (missing.length === 0) return
  if (import.meta.env.DEV || __VICIO_LOCAL__) await primeCreativeCredits(missing.map((movie) => ({ id: movie.tmdbId, type: tmdbMediaType(movie) })), lang)
  else await loadTitleAnswers(lang)
}

// ---- The library ----

let turn = 0

/**
 * Gets the library ready, telling how far what is in sight is (0–1). Resolves when that is
 * in; the rest follows by itself, the artwork of `soon` (the featured ones) before the
 * others'. Called again whenever the titles change (a film added to
 * the disk, another language): what is already here isn't asked for twice.
 */
export function libraryAhead({ inSight, soon = [], all, lang }: { inSight: Movie[]; soon?: Movie[]; all: Movie[]; lang: Lang }, onProgress?: (done: number) => void): Promise<void> {
  const mine = ++turn
  const budget = artworkBudget()
  const { first, rest } = orderTitles(inSight, all)
  const covers = budget === "texts" ? [] : some(first.flatMap((movie) => cover(movie, wide())))
  // The texts count as much as a third of the images.
  const textShare = Math.max(1, Math.round(covers.length / 3))
  let done = 0
  const step = (by = 1) => onProgress?.((done += by) / (covers.length + textShare))
  const opening = Promise.all([
    loadTexts(first, lang).then(() => step(textShare)),
    load(covers, { onSettled: () => step() }),
  ]).then(() => {})
  void opening.then(async () => {
    const facesOf = (movies: Movie[]) => some(movies.flatMap((movie) => faces(recall(movie, lang)?.cast ?? [])))
    if (budget !== "texts") void load([...facesOf(first), ...some(soon.map((movie) => backdropUrl(movie.backdropPath))), ...some(all.map((movie) => posterUrl(movie.posterPath, "w342")))])
    if (budget === "some") void load(some(rest.map(glimpse)))
    await loadTexts(rest, lang)
    if (mine !== turn) return
    if (budget === "all") for (const movie of rest) void load(some([...cover(movie, wide()), ...facesOf([movie])]))
    if (budget === "all") void load(some([...first, ...rest].flatMap(stills)))
    // The ones no list had, one by one.
    for (const movie of [...first, ...rest]) {
      if (mine !== turn) return
      if (!recall(movie, lang)) {
        const { cast } = await fetchCreativeCredits(movie.tmdbId, tmdbMediaType(movie), lang)
        if (budget === "all") void load(some(faces(cast)))
      }
    }
  })
  return opening
}

/** The pointer is on a title, or a finger down on it: its page is next. */
export function aimAtTitle(movie: Movie, lang: Lang) {
  if (movie.tmdbId <= 0) return
  const type = tmdbMediaType(movie)
  const images = artworkBudget() !== "texts"
  if (images && !movie.seriesTitle) void load(some([glimpse(movie), ...cover(movie, wide())]), { now: true })
  void fetchImages(movie.tmdbId, type)
  void fetchCreativeCredits(movie.tmdbId, type, lang).then(async ({ cast, detail }) => {
    if (images) void load(some(faces(cast)), { now: true })
    // A series that isn't on the disk: its page lists TMDB's episodes.
    if (type !== "tv" || !detail || movie.seriesEpisodes?.length || movie.seriesTitle) return
    const seasons = (detail.seasons ?? []).filter((season) => season.season_number > 0 && season.episode_count > 0)
    const groups = await fetchTvEpisodeGroupSeasons(movie.tmdbId, detail.number_of_episodes || movie.episodes || 0, seasons.length, lang)
    const episodes = groups[0]?.episodes ?? (await fetchTvSeasonEpisodes(movie.tmdbId, seasons[0]?.season_number ?? 1, lang))
    if (images) void load(some(episodes.slice(0, EPISODES).map((episode) => stillUrl(episode.still_path, "w300"))), { now: true })
  })
}

/** The same with an actor: what their page shows without scrolling. */
export async function aimAtActor(id: number, lang: Lang) {
  const [person, credits] = await Promise.all([fetchPersonDetails(id, lang), fetchPersonCombinedCredits(id, lang)])
  if (artworkBudget() === "texts") return
  const posters = credits.filter((credit) => credit.posterPath).slice(0, wide() ? 14 : 6).map((credit) => credit.posterPath)
  void load(some([person?.profile_path, ...posters].map((path) => path && `${IMG_URL}/w342${path}`)), { now: true })
}

const ACTORS_AFTER_MS = 1200

/** On a title's page: what TMDB says of its actors, one by one. Returns how to stop. */
export function actorsAhead(cast: TMDbCast[], lang: Lang): () => void {
  let stopped = false
  const timer = window.setTimeout(async () => {
    for (const actor of cast) {
      if (stopped) return
      await Promise.all([fetchPersonDetails(actor.id, lang), fetchPersonCombinedCredits(actor.id, lang)])
    }
  }, ACTORS_AFTER_MS)
  return () => {
    stopped = true
    window.clearTimeout(timer)
  }
}
