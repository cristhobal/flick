// The TV app loads everything while its opening (the VICIO name filling up) is on
// screen: what TMDB knows about every title — cast, credits, seasons — and all the
// artwork their pages show. From then on any page opens with everything in place.
//
// It is all kept in memory only, for as long as the app is open: nothing is written to
// the box. The images stay as downloaded (compressed): the browser decodes the ones on
// screen, so a whole library takes some 25 MB.
import { backdropUrl, posterUrl, tmdbMediaType, TV_BACKDROP, type Movie } from "@/lib/data"
import { fetchCreativeCredits, fetchPersonCombinedCredits, fetchPersonDetails, IMG_URL, primeCreativeCredits, type TMDbCast } from "@/lib/tmdb"
import { whenResting } from "@/lib/tv"
import type { Lang } from "@/i18n/translations"

/** The local library is well under this; TMDB's whole catalogue isn't. */
const MAX_TITLES = 150
/** A slow or broken connection doesn't hold the opening for ever: the rest follows. */
const PATIENCE_MS = 25_000
const CAST_PER_TITLE = 12

// ---- Artwork: from the PC into the app's memory, all at once ----

const artworkPaths = (urls: string[]) => urls.filter((url) => url.startsWith(IMG_URL)).map((url) => url.slice(IMG_URL.length))

const waiting = new Map<number, { settled: (count: number) => void; ended: () => void }>()
let lastId = 0

/**
 * Gets these images ready. In the TV app the PC sends them all together and the app keeps
 * them (Artwork.kt), for as long as it's open or, without `keep`, until others need the
 * room. Elsewhere — an older app, no PC — it resolves to false: nothing was done.
 */
export function loadArtwork(urls: string[], onSettled?: (count: number) => void, keep = true): Promise<boolean> {
  return new Promise((resolve) => {
    if (!window.VicioTV?.loadArtwork) return resolve(false)
    window.__vicioArtwork ??= (id, count, ended) => {
      const load = waiting.get(id)
      load?.settled(count)
      if (ended) load?.ended()
    }
    const id = ++lastId
    waiting.set(id, {
      settled: (count) => onSettled?.(count),
      ended: () => {
        waiting.delete(id)
        resolve(true)
      },
    })
    if (window.VicioTV.loadArtwork(id, JSON.stringify(artworkPaths(urls)), keep)) return
    waiting.delete(id)
    resolve(false)
  })
}

// ---- Artwork, when the page has to load it itself ----

const IMAGES_AT_ONCE = 8
/** Held so the browser keeps them too. */
const kept = new Map<string, HTMLImageElement>()

function loadImage(url: string, into: Map<string, HTMLImageElement>): Promise<void> {
  return new Promise((resolve) => {
    const image = new Image()
    into.set(url, image)
    image.decoding = "async"
    image.onload = () => resolve()
    image.onerror = () => {
      into.delete(url)
      resolve()
    }
    image.src = url
  })
}

async function loadImages(urls: string[], onSettled: (count: number) => void): Promise<void> {
  if (await loadArtwork(urls, onSettled)) return
  let next = 0
  let settled = 0
  const worker = async () => {
    while (next < urls.length) {
      await loadImage(urls[next++], kept)
      onSettled(++settled)
    }
  }
  await Promise.all(Array.from({ length: IMAGES_AT_ONCE }, worker))
}

// ---- The library ----

/**
 * Leaves the PC the list: the next time, the app asks for "the same as last time" the
 * moment it starts, seconds before this page exists (Artwork.kt).
 */
function rememberArtwork(urls: string[]) {
  if (!window.VicioTV?.loadArtwork) return
  fetch("/api/artwork?remember", { method: "POST", body: JSON.stringify(artworkPaths(urls)) }).catch(() => {})
}

/** The artwork of a title's own page, but for its cast (TvDetail). */
function pageImages(movie: Movie): (string | null)[] {
  return [
    backdropUrl(movie.backdropPath, "w1280") ?? posterUrl(movie.posterPath, "w500"),
    ...(movie.seriesEpisodes ?? []).map((episode) => backdropUrl(episode.stillPath ?? episode.backdropPath, "w500")),
  ]
}

export const castPhoto = (path: string) => `${IMG_URL}/w185${path}`

const some = (urls: (string | null)[]) => [...new Set(urls.filter((url): url is string => Boolean(url)))]

/** Loads the library, telling how far it is (0–1). Resolves when it is all there. */
export async function preloadTvLibrary(
  { movies, heroes, lang }: { movies: Movie[]; heroes: Movie[]; lang: Lang },
  onProgress: (done: number) => void
): Promise<void> {
  const titles = [...new Map(movies.map((movie) => [`${movie.type}-${movie.tmdbId}`, movie])).values()].slice(0, MAX_TITLES)
  // The home's first: it is being built meanwhile.
  const artwork = some([
    ...titles.map((movie) => posterUrl(movie.posterPath, "w342")),
    ...heroes.map((hero) => backdropUrl(hero.backdropPath, TV_BACKDROP)),
    ...titles.flatMap(pageImages),
  ])
  const known = titles.filter((movie) => movie.tmdbId > 0)
  let photoCount = known.length * CAST_PER_TITLE // until TMDB says
  let photosIn = 0
  let artworkIn = 0
  let titlesIn = 0
  const step = () => onProgress((artworkIn + photosIn + titlesIn) / Math.max(1, artwork.length + photoCount + known.length))

  const details = primeCreativeCredits(known.map((movie) => ({ id: movie.tmdbId, type: tmdbMediaType(movie) })), lang).then(() =>
    Promise.all(
      known.map(async (movie) => {
        const { cast } = await fetchCreativeCredits(movie.tmdbId, tmdbMediaType(movie), lang)
        titlesIn++
        step()
        return cast
      })
    )
  )
  const loading = Promise.all([
    loadImages(artwork, (count) => {
      artworkIn = count
      step()
    }),
    details.then((casts) => {
      const photos = some(casts.flat().map((actor) => actor.profile_path && castPhoto(actor.profile_path)))
      photoCount = photos.length
      rememberArtwork([...artwork, ...photos])
      return loadImages(photos, (count) => {
        photosIn = count
        step()
      })
    }),
  ])
  await Promise.race([loading, new Promise((resolve) => window.setTimeout(resolve, PATIENCE_MS))])
}

/**
 * On a title's page: its actors' own pages, one by one while the remote rests. Every
 * actor of the library would be a thousand requests more to wait for in the opening.
 * Returns how to stop.
 */
export function preloadActors(cast: TMDbCast[], lang: Lang): () => void {
  const images = new Map<string, HTMLImageElement>()
  let stopped = false
  let cancel = () => {}
  const next = (index: number) => {
    if (stopped || index >= cast.length) return
    cancel = whenResting(async () => {
      const actor = cast[index]
      const [person, credits] = await Promise.all([fetchPersonDetails(actor.id, lang), fetchPersonCombinedCredits(actor.id, lang)])
      if (stopped) return
      // What its page shows without scrolling (ActorPage).
      const posters = credits.filter((credit) => credit.posterPath).slice(0, 16)
      const urls = some([person?.profile_path ?? null, ...posters.map((credit) => credit.posterPath)].map((path) => path && `${IMG_URL}/w342${path}`))
      if (!(await loadArtwork(urls, undefined, false))) {
        for (const url of urls) if (!kept.has(url)) void loadImage(url, images)
      }
      next(index + 1)
    })
  }
  next(0)
  return () => {
    stopped = true
    cancel()
  }
}
