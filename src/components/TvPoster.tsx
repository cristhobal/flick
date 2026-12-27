"use client"

// A title's poster on the TV app: MovieCard's card, without what only a mouse uses
// (the hover preview and everything that places it). The TV shows more than a hundred
// at once, and on the box each MovieCard took ten times longer to build than its
// artwork to appear. Holding OK opens MovieCard's own preview over it, built then.
//
// Its focus ring and shadow are the row's (TvHalo): changing them doesn't repaint it.
//
// Nothing in it clips (overflow: hidden) or is an SVG unless it must: each of those is
// one more piece the browser sorts out again, for every poster on the page, whenever
// anything starts or stops moving. The icons are background images (global.css).
import { memo, useCallback, useEffect, useRef, useState } from "react"
import MovieCard from "@/components/MovieCard"
import { useI18n } from "@/i18n/I18nProvider"
import { getGenreGradient, posterUrl, type Movie } from "@/lib/data"
import { useWatchState } from "@/lib/use-watch-state"
import { episodeRefOf } from "@/lib/watch-progress"

/** Cards past this one start off the screen: no entrance for nobody to see. */
const ENTRANCE_CARDS = 12

// Short enough to fit whatever its letters: no need to cut it (see above).
const SHORT_TITLE = 12
const SHORT_LENGTH = 8

const dot = <span className="shrink-0 text-[rgba(255,255,255,0.4)]">•</span>
const scrim = {
  backgroundImage:
    "linear-gradient(to top, rgba(0,0,0,1) 0%, rgba(0,0,0,0.97) 12%, rgba(0,0,0,0.88) 24%, rgba(0,0,0,0.74) 36%, rgba(0,0,0,0.56) 48%, rgba(0,0,0,0.38) 60%, rgba(0,0,0,0.22) 72%, rgba(0,0,0,0.1) 84%, rgba(0,0,0,0) 100%)",
}

interface TvPosterProps {
  movie: Movie
  onPlay?: (movie: Movie) => void
  onDetails?: (movie: Movie) => void
  index?: number
  /** "Continue Watching" progress, 0-1 (MovieCard's progressRatio). */
  progressRatio?: number
}

function TvPoster({ movie, onPlay, onDetails, index = 0, progressRatio: given }: TvPosterProps) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<HTMLDivElement | null>(null)
  // It steps back while its preview is open; the layer for that stays from then on.
  const [dimmed, setDimmed] = useState(false)
  const closePreview = useCallback(() => setPreview(null), [])

  useEffect(() => {
    const poster = ref.current
    if (!poster) return
    const open = () => {
      setDimmed(true)
      setPreview(poster)
    }
    poster.addEventListener("vicio:tv-longpress", open)
    return () => poster.removeEventListener("vicio:tv-longpress", open)
  }, [])

  // What the card says is worked out exactly as MovieCard does.
  const own = useWatchState(given === undefined ? movie.id : null)
  const progressRatio = given ?? (own.inProgress ? own.ratio : undefined)
  const stored = episodeRefOf(own.entry)
  const season = movie.episodeNumber != null ? movie.seasonNumber : stored?.season
  const episode = movie.episodeNumber ?? stored?.episode
  const seasonCount = Math.max(movie.seasons || 0, movie.totalSeasons || 0, movie.seasonList?.length || 0)
  const episodeCount = movie.episodes || movie.seriesEpisodes?.length || 0
  const length =
    movie.type !== "movie" && seasonCount > 0
      ? `${seasonCount} ${seasonCount === 1 ? t("common.season") : t("common.seasons")}`
      : movie.duration && movie.duration !== "-"
        ? movie.duration
        : episodeCount
          ? `${episodeCount} ${t("common.episodes")}`
          : ""
  const src = posterUrl(movie.posterPath, "w342")

  return (
    <>
      <div
        ref={ref}
        data-tv-longpress
        tabIndex={-1}
        className={`tv-poster relative aspect-[2/3] w-full cursor-pointer bg-neutral-900 shadow-md${index < ENTRANCE_CARDS ? " tv-poster-in" : ""}`}
        style={index < ENTRANCE_CARDS ? { animationDelay: `${index * 50}ms` } : undefined}
        onClick={() => onDetails?.(movie)}
      >
        {src ? (
          <img src={src} alt={movie.title} decoding="async" className="h-full w-full object-cover" />
        ) : (
          <div className={`h-full w-full bg-gradient-to-b ${getGenreGradient(movie.genre)}`} />
        )}
        {dimmed && (
          <div className={`absolute inset-0 animate-fade-in bg-[rgba(0,0,0,0.45)] transition-opacity duration-300 ${preview ? "opacity-100" : "opacity-0"}`} />
        )}
        {movie.quality && (
          <span className="absolute top-2 right-2 rounded-md bg-[rgba(0,0,0,0.6)] px-1.5 py-0.5 text-[9px] font-semibold text-[rgba(255,255,255,0.9)]">
            {movie.quality}
          </span>
        )}
        {progressRatio !== undefined && (
          <span className="absolute top-2 left-2 flex items-center gap-1 rounded-md bg-[rgba(0,0,0,0.6)] px-1.5 py-0.5 text-[9px] font-semibold text-white">
            <i className="tv-icon-play size-2.5" />
            {t("common.resume")}
          </span>
        )}
        <div className="absolute right-0 bottom-0 left-0 flex h-4/5 flex-col justify-end px-2.5 pb-2" style={scrim}>
          {episode != null && (
            <p className="text-[10px] whitespace-nowrap font-semibold tracking-wide text-[rgba(255,255,255,0.65)] uppercase">
              {season ? `T${season} · E${episode}` : `E${episode}`}
            </p>
          )}
          <p className={`${movie.title.length > SHORT_TITLE ? "line-clamp-1" : "whitespace-nowrap"} text-sm font-medium text-[#fff]`}>{movie.title}</p>
          <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-[rgba(255,255,255,0.75)]">
            <span className="shrink-0">{movie.year}</span>
            {length && dot}
            {length && <span className={length.length > SHORT_LENGTH ? "truncate" : "shrink-0"}>{length}</span>}
            <span className="ml-auto flex shrink-0 items-center gap-0.5 font-medium text-amber-400">
              <i className="tv-icon-star size-3" />
              {movie.rating}
            </span>
          </div>
          {progressRatio !== undefined && (
            <div className="mt-2.5 h-[3px] rounded-full bg-white/20">
              <div
                className="h-full rounded-full bg-white shadow-[0_0_6px_rgba(255,255,255,0.6)]"
                style={{ width: `${Math.min(100, Math.max(0, progressRatio * 100))}%` }}
              />
            </div>
          )}
        </div>
      </div>
      {preview && (
        <MovieCard
          movie={movie}
          onPlay={onPlay}
          onDetails={onDetails}
          index={index}
          progressRatio={given}
          tvAnchor={preview}
          onTvClose={closePreview}
        />
      )}
    </>
  )
}

export default memo(TvPoster)
