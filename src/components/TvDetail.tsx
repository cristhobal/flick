"use client"

// A title's page on the TV app, laid out like the streaming apps' TV detail pages:
// a full-screen first view (artwork, title, facts, synopsis, credits, Play) and,
// below it, the season tabs with a row of episodes, the cast and similar titles.
// MovieDetailPage computes everything (TMDB credits, seasons, episodes…) and hands
// it over: this is only the TV layout.
import { memo, startTransition, useEffect, useRef, useState } from "react"
import { Check, ListVideo, Play, Star, User } from "lucide-react"
import TvHalo from "@/components/TvHalo"
import TvPoster from "@/components/TvPoster"
import { Skeleton } from "@/components/ui/skeleton"
import type { Movie } from "@/lib/data"
import { backdropUrl, isPlayableMovie, posterUrl, tmdbMediaType } from "@/lib/data"
import { castPhoto } from "@/lib/tv-preload"
import type { TMDbCast } from "@/lib/tmdb"
import { useI18n } from "@/i18n/I18nProvider"
import { displayLanguage, translateGenres } from "@/i18n/translations"
import { focusElement } from "@/lib/tv"
import { useWatchState } from "@/lib/use-watch-state"

export interface TvDetailProps {
  movie: Movie
  playMovie: Movie
  canPlay: boolean
  originalTitle: string | null
  duration: string | null
  credits: { title: string; items: string[] }[]
  seasons: { season: number; label: string }[]
  selectedSeason: number
  onSeasonChange: (season: number) => void
  episodes: Movie[]
  episodesLoading: boolean
  cast: TMDbCast[]
  related: Movie[]
  relatedTitle: string
  onPlay: (movie: Movie) => void
  onMovieClick: (movie: Movie) => void
  onActorClick?: (id: number, name: string) => void
}

const EpisodeTile = memo(function EpisodeTile({ episode, onPlay, onOpen }: { episode: Movie; onPlay: (movie: Movie) => void; onOpen: (movie: Movie) => void }) {
  const { t } = useI18n()
  const watch = useWatchState(episode.id)
  // Some 400 pixels wide on the screen.
  const still = backdropUrl(episode.stillPath ?? episode.backdropPath, "w500")
  const playable = isPlayableMovie(episode)
  return (
    <button
      data-tv-fill
      onClick={() => (playable ? onPlay(episode) : onOpen(episode))}
      className="tv-episode group flex w-[14.5rem] shrink-0 flex-col gap-2 rounded-xl p-1.5 text-left"
    >
      <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-neutral-900">
        {still && <img src={still} alt="" loading="lazy" decoding="async" className="size-full object-cover" />}
        {watch.watched && (
          <span data-episode-watched className="absolute top-2 left-2 inline-flex items-center gap-1 rounded bg-black/80 px-2 py-1 text-xs font-semibold text-white">
            <Check className="size-3" />{t("player.watched")}
          </span>
        )}
        {playable && (
          <span className="tv-episode-play absolute inset-0 flex items-center justify-center bg-black/35 opacity-0">
            <span className="flex size-[2.4rem] items-center justify-center rounded-full bg-white text-black">
              <Play className="size-[1.1rem] translate-x-px fill-current" />
            </span>
          </span>
        )}
        {watch.ratio > 0 && (
          <span className="absolute inset-x-0 bottom-0 h-[0.2rem] bg-white/25">
            <span className="block h-full bg-white" style={{ width: `${Math.min(100, watch.ratio * 100)}%` }} />
          </span>
        )}
      </div>
      <div className="px-1">
        <p className="line-clamp-1 text-[0.95rem] font-semibold text-white">
          <span className="text-neutral-400">{episode.episodeNumber ? `${episode.episodeNumber}. ` : ""}</span>
          {episode.episodeTitle || episode.title}
        </p>
        <p className="mt-0.5 line-clamp-2 text-[0.8rem] leading-snug text-neutral-400">
          {episode.episodeSynopsis || episode.description || (episode.duration !== "-" ? episode.duration : t("common.noInfo"))}
        </p>
      </div>
    </button>
  )
})

export default function TvDetail({
  movie,
  playMovie,
  canPlay,
  originalTitle,
  duration,
  credits,
  seasons,
  selectedSeason,
  onSeasonChange,
  episodes,
  episodesLoading,
  cast,
  related,
  relatedTitle,
  onPlay,
  onMovieClick,
  onActorClick,
}: TvDetailProps) {
  const { lang, t } = useI18n()
  const watch = useWatchState(playMovie.id)
  const firstRef = useRef<HTMLButtonElement>(null)
  const episodesRef = useRef<HTMLElement>(null)
  const isShow = tmdbMediaType(movie) === "tv" || movie.type === "series" || movie.type === "anime"
  const backdrop = backdropUrl(movie.backdropPath, "w1280") ?? posterUrl(movie.posterPath, "w500")
  const genres = translateGenres(movie.genre, lang).slice(0, 3)
  const seasonCount = seasons.length
  const length = isShow
    ? seasonCount > 0 ? `${seasonCount} ${seasonCount === 1 ? t("common.season") : t("common.seasons")}` : null
    : duration
  const facts = [movie.year ? String(movie.year) : null, length, movie.contentRating || null].filter(Boolean) as string[]
  const hasEpisodes = isShow && (episodes.length > 0 || episodesLoading || seasonCount > 0)

  // The remote starts on Play (or the episodes when there's nothing to play).
  useEffect(() => {
    if (firstRef.current) focusElement(firstRef.current)
  }, [movie.id])

  // What's below the first view is built right after it: opening a title shows the
  // title at once instead of waiting for its episodes, cast and related ones too.
  const [below, setBelow] = useState(false)
  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => startTransition(() => setBelow(true)))
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  const toEpisodes = () => {
    const first = episodesRef.current?.querySelector<HTMLElement>(".tv-episode, [data-tv-season]")
    if (first) focusElement(first)
  }

  return (
    <div className="tv-detail min-h-screen bg-black">
      {/* ── First view: everything about the title, anchored low ── */}
      <section data-tv-section className="relative h-svh overflow-hidden">
        {backdrop && (
          <img src={backdrop} alt="" decoding="async" className="tv-backdrop-in absolute top-0 right-0 h-full w-[78%] object-cover" />
        )}
        {/* Its left edge melts into the page: the page's colour over it, not a mask on it
            (the same picture; a mask is one more full-screen pass on every frame). */}
        <div className="absolute top-0 right-0 h-full w-[78%] bg-[linear-gradient(90deg,var(--color-black)_0%,transparent_30%)]" />
        <div className="absolute inset-0 bg-[linear-gradient(90deg,var(--background)_0%,var(--background)_20%,color-mix(in_oklab,var(--background)_88%,transparent)_36%,color-mix(in_oklab,var(--background)_30%,transparent)_62%,color-mix(in_oklab,var(--background)_0%,transparent)_85%)]" />
        <div className="absolute inset-0 bg-[linear-gradient(0deg,var(--background)_0%,color-mix(in_oklab,var(--background)_70%,transparent)_22%,color-mix(in_oklab,var(--background)_0%,transparent)_50%)]" />

        {/* Nothing shrinks: a two-line title takes the free space above instead of being cut. */}
        <div className="tv-billboard-in absolute inset-y-0 left-0 flex w-[42rem] flex-col justify-end *:shrink-0 pt-[3rem] pb-[3.4rem] pl-[3.4rem]">
          {genres.length > 0 && (
            <p className="mb-3 text-[0.92rem] font-semibold tracking-[0.14em] text-white/60 uppercase">{genres.join(" · ")}</p>
          )}
          {/* The clamp clips at the lines, tighter than the letters: room for the g and the É,
              but not enough to show the top of a third line. */}
          <h1 className="-mt-[0.1em] -mb-[0.07em] line-clamp-2 pt-[0.1em] pb-[0.07em] text-[3.3rem] leading-[1.06] font-extrabold tracking-[-0.025em] text-balance text-white drop-shadow-lg">
            {movie.title}
          </h1>
          {originalTitle && <p className="mt-2 line-clamp-1 text-[1.05rem] text-neutral-400">{originalTitle}</p>}
          <div className="mt-5 flex items-center gap-x-3.5 overflow-hidden text-[1.08rem] font-medium whitespace-nowrap text-neutral-200">
            {movie.rating > 0 && (
              <span className="flex items-center gap-1 text-white">
                <Star className="size-[1.1rem] fill-amber-400 text-amber-400" />
                {movie.rating}
              </span>
            )}
            {facts.map((fact) => (
              <span key={fact} className="flex items-center gap-3">
                <span className="size-1 rounded-full bg-neutral-500" />
                {fact}
              </span>
            ))}
            {movie.quality && (
              <span className="rounded border border-white/30 px-1.5 text-[0.85rem] leading-[1.4] font-semibold text-white/85">
                {movie.quality}
              </span>
            )}
          </div>
          {movie.language.length > 0 && (
            <p className="mt-2.5 text-[0.95rem] text-neutral-400">
              {t("player.audio")}: {movie.language.slice(0, 4).map((code) => displayLanguage(code, lang)).join(", ")}
            </p>
          )}
          <p className="mt-5 line-clamp-3 text-[1.12rem] leading-relaxed text-neutral-200">{movie.longDescription || movie.description}</p>
          {credits.length > 0 && (
            <p className="mt-4 line-clamp-2 text-[0.95rem] leading-relaxed">
              {credits.map((credit, index) => (
                <span key={credit.title}>
                  {index > 0 && <span className="mx-2 text-neutral-600">·</span>}
                  <span className="text-neutral-500">{credit.title}: </span>
                  <span className="text-neutral-200">{credit.items.join(", ")}</span>
                </span>
              ))}
            </p>
          )}
          <div className="mt-7 flex items-center gap-4">
            {canPlay && (
              <button
                ref={firstRef}
                data-tv-fill
                onClick={() => onPlay(playMovie)}
                className="flex h-[3.1rem] items-center gap-3 rounded-xl bg-white/15 px-7 text-[1.12rem] font-semibold text-white focus-visible:bg-white focus-visible:text-black"
              >
                <Play className="size-[1.25rem] fill-current" />
                {watch.inProgress ? t("common.resume") : t("common.play")}
              </button>
            )}
            {hasEpisodes && (
              <button
                ref={canPlay ? undefined : firstRef}
                data-tv-fill
                onClick={toEpisodes}
                className="flex h-[3.1rem] items-center gap-3 rounded-xl bg-white/15 px-7 text-[1.12rem] font-semibold text-white focus-visible:bg-white focus-visible:text-black"
              >
                <ListVideo className="size-[1.25rem]" />
                {t("details.episodes")}
              </button>
            )}
          </div>
        </div>
      </section>

      {/* ── Below, one section per screen stop (tv.ts lines each one up at the top) ── */}
      <div className="flex flex-col pb-[45vh] pl-[3.4rem]">
        {below && hasEpisodes && (
          <section ref={episodesRef} data-tv-section className="tv-detail-section">
            <h2 className="tv-section-title">{t("details.episodes")}</h2>
            {seasons.length > 1 && (
              <div data-tv-row className="hide-scrollbar mb-3 flex gap-3 overflow-x-auto pr-10">
                {seasons.map((season) => (
                  <button
                    key={season.season}
                    data-tv-season
                    data-tv-fill
                    onClick={() => onSeasonChange(season.season)}
                    onFocus={() => onSeasonChange(season.season)}
                    className={`shrink-0 rounded-full px-5 py-2 text-[0.9rem] font-medium whitespace-nowrap focus-visible:bg-white focus-visible:text-black ${
                      season.season === selectedSeason ? "bg-white/20 text-white" : "bg-white/[0.06] text-neutral-400"
                    }`}
                  >
                    {season.label}
                  </button>
                ))}
              </div>
            )}
            <div data-tv-row className="hide-scrollbar flex gap-5 overflow-x-auto pr-10">
              {episodesLoading && episodes.length === 0
                ? Array.from({ length: 5 }).map((_, i) => (
                    <div key={i} className="w-[14.5rem] shrink-0 p-1.5">
                      <Skeleton className="aspect-video w-full rounded-lg bg-neutral-900" />
                      <Skeleton className="mt-2 h-4 w-3/4 bg-neutral-900" />
                    </div>
                  ))
                : episodes.map((episode) => (
                    <EpisodeTile key={episode.id} episode={episode} onPlay={onPlay} onOpen={onMovieClick} />
                  ))}
            </div>
          </section>
        )}

        {below && cast.length > 0 && (
          <section data-tv-section className="tv-detail-section">
            <h2 className="tv-section-title">{t("details.cast")}</h2>
            <div data-tv-row className="hide-scrollbar -mx-3 -my-3 flex gap-7 overflow-x-auto px-3 py-3 pr-10">
              {cast.slice(0, 20).map((actor) => (
                <CastTile key={actor.id} actor={actor} onActorClick={onActorClick} />
              ))}
            </div>
          </section>
        )}

        {below && related.length > 0 && (
          <section data-tv-section className="tv-detail-section">
            <h2 className="tv-section-title">{relatedTitle}</h2>
            <div data-tv-row data-tv-halo-host className="hide-scrollbar relative flex gap-5 overflow-x-auto pr-10">
              <TvHalo />
              {related.map((item, i) => (
                <div key={`${item.type}-${item.tmdbId}-${item.id}`} className="w-[11rem] shrink-0">
                  <TvPoster movie={item} onPlay={onPlay} onDetails={onMovieClick} index={i} />
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}

/** An actor: round photo, name and role, with room around it. */
const CastTile = memo(function CastTile({ actor, onActorClick }: { actor: TMDbCast; onActorClick?: (id: number, name: string) => void }) {
  const photo = actor.profile_path ? castPhoto(actor.profile_path) : null
  return (
    <button
      data-tv-fill
      onClick={() => onActorClick?.(actor.id, actor.name)}
      className="tv-cast flex w-[8.6rem] shrink-0 flex-col gap-4 rounded-xl text-left"
    >
      <span className="tv-cast-photo flex aspect-[2/3] w-full items-center justify-center overflow-hidden rounded-xl bg-neutral-900 text-neutral-600">
        {photo ? <img src={photo} alt="" loading="lazy" decoding="async" className="size-full object-cover" /> : <User className="size-[2.2rem]" />}
      </span>
      <span className="w-full px-0.5">
        <span className="line-clamp-1 text-[0.9rem] leading-snug font-semibold text-white">{actor.name}</span>
        {actor.character && <span className="mt-0.5 line-clamp-1 text-[0.8rem] text-neutral-500">{actor.character}</span>}
      </span>
    </button>
  )
})
