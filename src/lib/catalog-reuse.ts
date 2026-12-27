// The library changes a file at a time — one renamed, one added — and matching all of it
// against TMDB again takes seconds. Whatever is the same as in the previous catalog, file
// and title, is taken from it: only what changed is asked for.
import type { Movie } from "@/lib/data"

interface FileEntry { relPath: string }
interface ShowEntry { episodes: FileEntry[] }
interface Library { movies: FileEntry[]; series: ShowEntry[]; animeMovies: FileEntry[]; animeSeries: ShowEntry[] }
export interface PreviousCatalog {
  /** The /api/local-library answer it was built from. */
  library: string
  movies: Movie[]
  series: Movie[]
  anime: Movie[]
}

/** `videoUrl`: where a file is played from, which every built title carries. */
export function catalogReuse(previous: PreviousCatalog | null, videoUrl: (relPath: string) => string): (entry: FileEntry | ShowEntry) => Movie | undefined {
  const known = new Map<string, Movie>()
  if (previous) {
    try {
      const library = JSON.parse(previous.library) as Library
      const byVideo = new Map<string, Movie>()
      for (const title of [...previous.movies, ...previous.series, ...previous.anime]) {
        const url = title.seriesEpisodes?.[0]?.trailerUrl ?? title.trailerUrl
        // The ones TMDB didn't know are asked for again.
        if (url && title.tmdbId > 0) byVideo.set(url, title)
      }
      const keep = (entry: FileEntry | ShowEntry, file: FileEntry | undefined) => {
        const title = file && byVideo.get(videoUrl(file.relPath))
        if (title) known.set(JSON.stringify(entry), title)
      }
      for (const entry of [...library.movies, ...library.animeMovies]) keep(entry, entry)
      for (const show of [...library.series, ...library.animeSeries]) keep(show, show.episodes[0])
    } catch {
      // An older copy, written otherwise: everything is asked for.
    }
  }
  return (entry) => known.get(JSON.stringify(entry))
}
