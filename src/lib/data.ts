export interface Movie {
  id: string
  tmdbId: number
  title: string
  year: number
  duration: string
  durationSeconds?: number
  quality: string
  rating: number
  genre: string
  language: string[]
  subtitles: string[]
  description: string
  longDescription: string
  type: "movie" | "series" | "anime"
  // The TMDB shape backing this item — independent of `type`, since "anime" covers
  // both TV shows *and* standalone films (e.g. a local anime movie file matched
  // against TMDB's /movie endpoint). Falls back to the old type-based guess where
  // unset, for any construction path that predates this field.
  mediaType?: "movie" | "tv"
  director?: string
  contentRating: string
  seasons?: number
  episodes?: number
  posterPath: string | null
  backdropPath: string | null
  seriesTitle?: string
  // The title in the work's original language (TMDB original_title / original_name),
  // shown under the localized title on the detail page when the two differ.
  originalTitle?: string
  episodeNumber?: number
  seasonNumber?: number
  totalEpisodes?: number
  seasonTitle?: string
  // TMDB still (a frame from the episode itself). Only the episode list uses it —
  // posterPath stays the show's, so "Continue Watching" (which draws the episode
  // object) still matches the show's card in every other row.
  stillPath?: string | null
  episodeTitle?: string
  episodeSynopsis?: string
  seriesEpisodes?: Movie[]
  seasonList?: { season: number; title?: string; episodes: Movie[] }[]
  totalSeasons?: number
  trailerUrl?: string
  popularity?: number
  trendingScore?: number
}

export interface Category {
  title: string
  items: Movie[]
}

// The TMDB endpoint shape ("movie" vs "tv") backing an item — use this instead of
// guessing from `type` alone, since "anime" covers both TV shows and standalone
// films. Falls back to the old type-based guess for items built before `mediaType`
// existed.
export function tmdbMediaType(movie: Movie): "movie" | "tv" {
  return movie.mediaType || (movie.type === "series" || movie.type === "anime" ? "tv" : "movie")
}

export function getPlayableMovie(movie: Movie): Movie | null {
  if (movie.trailerUrl) return movie
  return movie.seriesEpisodes?.find((episode) => Boolean(episode.trailerUrl)) || null
}

export function isPlayableMovie(movie: Movie): boolean {
  return getPlayableMovie(movie) !== null
}

export function posterUrl(path: string | null, size: "w185" | "w342" | "w500" = "w342"): string | null {
  if (!path) return null
  return `https://image.tmdb.org/t/p/${size}${path}`
}

export function stillUrl(path: string | null, size: "w185" | "w300" | "original" = "w300"): string | null {
  if (!path) return null
  return `https://image.tmdb.org/t/p/${size}${path}`
}

/** A full-screen backdrop on the TV: exactly the screen's 1920×1080 (TMDB's originals
 *  are mostly 4K, four times the memory and the decoding for the same picture there). */
export const TV_BACKDROP = "w1920_and_h1080_bestv2"

export function backdropUrl(path: string | null, size: "w300" | "w500" | "w780" | "w1280" | typeof TV_BACKDROP | "original" = "w1280"): string | null {
  if (!path) return null
  return `https://image.tmdb.org/t/p/${size}${path}`
}

export function getGenreGradient(genre: string): string {
  const normalized = genre.toLowerCase()
  if (normalized.includes("horror") || normalized.includes("terror")) return "from-neutral-800 to-black"
  if (normalized.includes("comedy") || normalized.includes("comedia")) return "from-neutral-600 to-neutral-900"
  if (normalized.includes("animation") || normalized.includes("anime")) return "from-neutral-700 to-neutral-950"
  if (normalized.includes("science") || normalized.includes("sci") || normalized.includes("ficci")) return "from-neutral-600 to-neutral-950"
  return "from-neutral-700 to-neutral-950"
}
