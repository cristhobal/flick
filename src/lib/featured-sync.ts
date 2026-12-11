// Shares the titles Flick features in its hero with the TV launcher (MyOS).
//
// Only in local mode (the PC server): the page PUTs the hero pool, already
// matched to TMDB, to /api/local-featured; MyOS reads it from there, shows the
// titles in its own hero and opens them in Flick with a flick://<path> link
// (MainActivity → the page's router). The TMDB build never calls this.
import type { Movie } from "@/lib/data"
import { backdropUrl, tmdbMediaType } from "@/lib/data"
import { contentPath } from "@/lib/routes"

const API_PATH = "/api/local-featured"

export interface FeaturedEntry {
  tmdbId: number
  type: "movie" | "series" | "anime"
  path: string
  title: string
  description: string
  backdrop: string
  genre: string
  year: number | null
  rating: number | null
  length: string
}

let lastSent = ""

export function publishFeatured(movies: Movie[], genreOf: (movie: Movie) => string, seasonsLabel: (count: number) => string) {
  const items: FeaturedEntry[] = movies.flatMap((movie) => {
    const backdrop = backdropUrl(movie.backdropPath, "w1280")
    if (!backdrop || !movie.tmdbId) return []
    const seasons = Math.max(movie.seasons || 0, movie.totalSeasons || 0, movie.seasonList?.length || 0)
    const length = tmdbMediaType(movie) === "tv"
      ? seasons > 0 ? seasonsLabel(seasons) : ""
      : movie.duration && movie.duration !== "-" ? movie.duration : ""
    return [{
      tmdbId: movie.tmdbId,
      type: movie.type === "movie" ? "movie" : movie.type,
      path: contentPath(movie),
      title: movie.title,
      description: movie.description || movie.longDescription || "",
      backdrop,
      genre: genreOf(movie),
      year: movie.year || null,
      rating: movie.rating > 0 ? movie.rating : null,
      length,
    }]
  })
  if (items.length === 0) return
  const body = JSON.stringify({ items })
  if (body === lastSent) return
  lastSent = body
  fetch(API_PATH, { method: "PUT", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {
    lastSent = ""
  })
}
