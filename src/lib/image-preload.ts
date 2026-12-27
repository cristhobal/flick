// Warm up the images the home page shows on first paint (production only, see
// HomePage): the hero backdrops and the card posters of every home row, at the
// sizes those components request, so the page appears with its artwork in place.
import { backdropUrl, posterUrl, TV_BACKDROP, type Category, type Movie } from "@/lib/data"

const CONCURRENCY = 8

// What a browser's window shows of the home before scrolling, on a large screen.
const ROWS_IN_SIGHT = 2
const CARDS_IN_SIGHT = 9

/** The rows, down to the cards in sight when the page opens. */
export function rowsInSight(rows: Category[]): Category[] {
  return rows
    .filter((row) => row.items.length > 0)
    .slice(0, ROWS_IN_SIGHT)
    .map((row) => ({ ...row, items: row.items.slice(0, CARDS_IN_SIGHT) }))
}

export function collectHomeImageUrls(heroes: (Movie | null | undefined)[], rows: Category[]): string[] {
  const urls = new Set<string>()
  const add = (url: string | null) => {
    if (url) urls.add(url)
  }
  for (const hero of heroes) {
    if (hero) add(backdropUrl(hero.backdropPath, "w1280")) // HeroSection
  }
  for (const row of rows) {
    for (const movie of row.items) add(posterUrl(movie.posterPath, "w342")) // MovieCard
  }
  return [...urls]
}

// What the TV's home opens on: the hero, at the size TvHome shows it, and the posters in
// sight of its first two rows. The rest of the library loads apart (tv-preload.ts).
const TV_ROW_IN_SIGHT = 7

export function collectTvHomeImageUrls(hero: Movie | null | undefined, rows: Category[]): string[] {
  const urls = new Set<string>()
  const add = (url: string | null) => {
    if (url) urls.add(url)
  }
  if (hero) add(backdropUrl(hero.backdropPath, TV_BACKDROP)) // TvHome Hero
  for (const row of rows.filter((row) => row.items.length > 0).slice(0, 2)) {
    for (const movie of row.items.slice(0, TV_ROW_IN_SIGHT)) add(posterUrl(movie.posterPath, "w342")) // TvPoster
  }
  return [...urls]
}

// Loads one image fully (fetched and decoded). A broken URL counts as done — the
// component falls back the same way it would without the warm-up.
function loadImage(url: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new Image()
    img.decoding = "async"
    img.onload = () => {
      img.decode().catch(() => {}).finally(() => resolve())
    }
    img.onerror = () => resolve()
    img.src = url
  })
}

// Loads every URL, CONCURRENCY at a time, reporting progress as each settles.
// Resolves once all have loaded or failed; `signal` stops it early.
export async function preloadImages(
  urls: string[],
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<void> {
  let next = 0
  let loaded = 0
  onProgress?.(0, urls.length)
  const worker = async () => {
    while (next < urls.length && !signal?.aborted) {
      const url = urls[next++]
      await loadImage(url)
      loaded++
      if (!signal?.aborted) onProgress?.(loaded, urls.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker))
}
