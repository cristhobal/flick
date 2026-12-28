"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Play, Info, Star } from "lucide-react"
import type { Movie } from "@/lib/data"
import { backdropUrl, getGenreGradient, isPlayableMovie, tmdbMediaType } from "@/lib/data"
import { fetchDetailWithVideos } from "@/lib/tmdb"
import { useI18n } from "@/i18n/I18nProvider"
import { displayLanguage } from "@/i18n/translations"
import { useWatchState } from "@/lib/use-watch-state"
import { aimedAt } from "@/lib/video-ahead"

interface HeroSectionProps {
  movie: Movie
  onPlay?: (movie: Movie) => void
  onDetails?: (movie: Movie) => void
  phase?: "enter" | "exit"
}

function runtimeStr(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return "-"
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h <= 0) return `${m}m`
  if (m <= 0) return `${h}h`
  return `${h}h ${m}m`
}

export default function HeroSection({
  movie,
  onPlay,
  onDetails,
  phase = "enter",
}: HeroSectionProps) {
  const [imgLoaded, setImgLoaded] = useState(false)
  const [resolvedTrailerUrl, setResolvedTrailerUrl] = useState<string | null | undefined>(movie.trailerUrl)
  const [resolvedDuration, setResolvedDuration] = useState(movie.duration)
  const [resolvedSeasons, setResolvedSeasons] = useState(Math.max(movie.seasons || 0, movie.totalSeasons || 0, movie.seasonList?.length || 0))
  const { lang, t } = useI18n()
  const bgSrc = backdropUrl(movie.backdropPath, "w1280")
  const playableMovie = resolvedTrailerUrl
    ? { ...movie, trailerUrl: resolvedTrailerUrl }
    : movie
  const canPlay = isPlayableMovie(playableMovie)
  const watchState = useWatchState(movie.id)
  const contentAnimation = phase === "enter" ? "hero-content-enter" : "hero-content-exit"
  const heroRuntimeLabel =
    tmdbMediaType(movie) === "tv"
      ? resolvedSeasons > 0
        ? `${resolvedSeasons} ${resolvedSeasons === 1 ? t("common.season") : t("common.seasons")}`
        : "..."
      : resolvedDuration && resolvedDuration !== "-"
        ? resolvedDuration
        : t("common.noAvailable")

  useEffect(() => {
    setResolvedTrailerUrl(movie.trailerUrl)
    setResolvedDuration(movie.duration)
    setResolvedSeasons(Math.max(movie.seasons || 0, movie.totalSeasons || 0, movie.seasonList?.length || 0))
  }, [movie.id, movie.trailerUrl, movie.duration, movie.seasons, movie.totalSeasons, movie.seasonList])

  useEffect(() => {
    if (resolvedTrailerUrl !== undefined || movie.tmdbId <= 0) return
    let cancelled = false
    const tmdbType = tmdbMediaType(movie)
    fetchDetailWithVideos(movie.tmdbId, tmdbType, lang)
      .then((result) => {
        if (!cancelled) {
          const detailRuntime = result.detail?.runtime || result.detail?.episode_run_time?.find((minutes) => minutes > 0) || result.detail?.last_episode_to_air?.runtime
          setResolvedTrailerUrl(result.trailerUrl || null)
          setResolvedDuration(runtimeStr(detailRuntime))
          if ((movie.type === "series" || movie.type === "anime") && result.detail?.number_of_seasons) {
            setResolvedSeasons(result.detail.number_of_seasons)
          }
        }
      })
      .catch(() => {
        if (!cancelled) setResolvedTrailerUrl(null)
      })
    return () => {
      cancelled = true
    }
  }, [resolvedTrailerUrl, movie.tmdbId, movie.type, lang])

  return (
    <section
      className={`min-h-[85svh] w-full overflow-hidden bg-black sm:min-h-svh ${
        phase === "exit"
          ? "hero-cinematic-exit absolute inset-0 z-0"
          : "hero-cinematic-enter relative z-10"
      }`}
    >
      {/* Background with Ken Burns zoom */}
      {bgSrc && (
        <img
          src={bgSrc}
          alt=""
          className={`absolute inset-0 h-full w-full object-cover will-change-transform ${
            imgLoaded ? "animate-ken-burns opacity-60 sm:opacity-40" : "opacity-0"
          }`}
          style={{ transition: imgLoaded ? undefined : "opacity 1s ease" }}
          onLoad={() => setImgLoaded(true)}
          {...(phase === "enter"
            ? { fetchPriority: "high" as const, loading: "eager" as const, decoding: "async" as const }
            : { loading: "eager" as const, decoding: "async" as const })}
        />
      )}

      {/* Fallback gradient. Once the backdrop is up this is only colour grading, and on
          phones it stacks with three more dark layers over a full-width (not half-width)
          scrim — at 60% the artwork was crushed to near-black, so mobile grades lighter.
          (will-change: once faded it was drawn anew into the page, which held everything
          back 0.2 s — in the middle of the opening's flight.) */}
      <div
        className={`absolute inset-0 bg-gradient-to-b ${getGenreGradient(movie.genre)} transition-opacity duration-1000 will-change-[opacity] ${
          imgLoaded ? "opacity-30 sm:opacity-60" : "opacity-100"
        }`}
      />

      {/* Ambient light effect */}
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(255,255,255,0.04)_0%,transparent_60%)]" />
      <div className="absolute inset-0 bg-black/20 sm:bg-transparent" />
      {/* The side scrim only spans half the width from lg up; below that it covers the
          whole frame, so phones need a far gentler ramp to keep the backdrop visible. */}
      <div className="absolute inset-0 bg-gradient-to-r from-black/60 via-black/25 to-transparent sm:from-black/90 sm:via-black/50 sm:to-transparent lg:w-1/2" />
      <div className="absolute inset-0 bg-[linear-gradient(to_top,color-mix(in_oklab,var(--background)_100%,transparent)_0%,color-mix(in_oklab,var(--background)_98.6%,transparent)_5%,color-mix(in_oklab,var(--background)_94.5%,transparent)_10%,color-mix(in_oklab,var(--background)_87.9%,transparent)_15%,color-mix(in_oklab,var(--background)_78.9%,transparent)_20%,color-mix(in_oklab,var(--background)_68%,transparent)_25%,color-mix(in_oklab,var(--background)_55.7%,transparent)_30%,color-mix(in_oklab,var(--background)_42.6%,transparent)_35%,color-mix(in_oklab,var(--background)_29.4%,transparent)_40%,color-mix(in_oklab,var(--background)_16.9%,transparent)_45%,color-mix(in_oklab,var(--background)_5.8%,transparent)_50%,color-mix(in_oklab,var(--background)_0%,transparent)_58%,transparent_100%)] sm:bg-[linear-gradient(to_top,color-mix(in_oklab,var(--background)_100%,transparent)_0%,color-mix(in_oklab,var(--background)_98.6%,transparent)_4%,color-mix(in_oklab,var(--background)_94.5%,transparent)_8%,color-mix(in_oklab,var(--background)_87.9%,transparent)_12%,color-mix(in_oklab,var(--background)_78.9%,transparent)_16%,color-mix(in_oklab,var(--background)_68%,transparent)_20%,color-mix(in_oklab,var(--background)_55.7%,transparent)_24%,color-mix(in_oklab,var(--background)_42.6%,transparent)_28%,color-mix(in_oklab,var(--background)_29.4%,transparent)_32%,color-mix(in_oklab,var(--background)_16.9%,transparent)_36%,color-mix(in_oklab,var(--background)_5.8%,transparent)_40%,color-mix(in_oklab,var(--background)_0%,transparent)_46%,transparent_100%)]" />

      {/* Content — bottom-anchored on phones (a centered block leaves a dead black half
          below it on a tall viewport), vertically centered from sm up. Top padding keeps
          it clear of the fixed header if the copy ever grows past the available space. */}
      <div className="absolute inset-0 z-10 flex flex-col justify-end pt-20 pb-8 sm:justify-center sm:pb-[8vh] sm:pt-16 lg:pb-[10vh]">
        <div className="content-container">
          {/* The hero always fills the viewport, so on a big screen a small block of copy
              floats in the middle of it with dead space above and below. Rather than
              shrink the section, the copy scales with the room it has: wider gaps and
              larger type from lg up, so the block grows into the space instead of
              leaving it empty. */}
          <div className="flex max-w-full flex-col items-start gap-3 px-1 sm:max-w-2xl sm:gap-4 sm:px-0 lg:max-w-4xl lg:gap-5 xl:gap-6">
            {/* Title */}
            <h1 className={`${contentAnimation} hero-stagger-title max-w-full pb-1 text-3xl leading-[1.1] font-bold tracking-tight text-balance text-white drop-shadow-lg sm:pb-2 sm:text-5xl lg:text-6xl xl:text-7xl`}>
              {movie.title}
            </h1>

            {/* Meta info */}
            <div className={`${contentAnimation} hero-stagger-meta flex flex-wrap items-center gap-2 text-[13px] text-neutral-400 sm:gap-3 sm:text-sm lg:gap-4 lg:text-base`}>
              <span className="text-white/80">{movie.year}</span>
              <span className="h-3.5 w-px bg-neutral-700 sm:h-4 lg:h-5" />
              <span>{heroRuntimeLabel}</span>
              <span className="h-3.5 w-px bg-neutral-700 sm:h-4 lg:h-5" />
              <div className="flex items-center gap-1 lg:gap-1.5">
                <Star className="size-3.5 fill-neutral-400 text-neutral-400 sm:size-4 lg:size-[18px]" />
                <span className="text-white/80">{movie.rating}</span>
              </div>
              <span className="hidden h-4 w-px bg-neutral-700 sm:block lg:h-5" />
              <span className="hidden text-neutral-500 sm:inline">
                {movie.language.slice(0, 2).map((language) => displayLanguage(language, lang)).join(" / ")}
              </span>
            </div>

            {/* Description — clamped to two lines on phones. Its own max-width from lg up
                is narrower than the block's: 20px type across the full 4xl would run past
                a comfortable measure, and holding the line shorter also lets a one-line
                synopsis wrap into two instead of trailing off alone. */}
            <p className={`${contentAnimation} hero-stagger-description line-clamp-2 max-w-full text-sm leading-relaxed text-neutral-300 sm:line-clamp-3 md:text-base lg:max-w-3xl lg:text-lg lg:text-neutral-400 xl:text-xl`}>
              {movie.description}
            </p>

            {/* Actions */}
            <div className={`${contentAnimation} hero-stagger-actions mt-1 flex flex-wrap items-center gap-2 sm:mt-2 sm:gap-3 lg:mt-3 lg:gap-4`}>
              {canPlay && (
                <Button
                  size="default"
                  className="h-11 gap-2 border-0 bg-white px-5 text-sm text-black transition-all duration-300 hover:scale-105 hover:bg-neutral-200 active:scale-95 sm:px-6 sm:text-base lg:h-13 lg:gap-2.5 lg:px-8 lg:text-lg"
                  onPointerEnter={() => aimedAt(playableMovie.trailerUrl)}
                  onFocus={() => aimedAt(playableMovie.trailerUrl)}
                  onClick={() => onPlay?.(playableMovie)}
                >
                  <Play className="size-4 fill-black sm:size-5 lg:size-[22px]" />
                  {watchState.inProgress ? t("common.resume") : t("common.play")}
                </Button>
              )}
              <Button
                size="default"
                variant="outline"
                className="h-11 gap-2 border-white/20 bg-white/5 px-5 text-sm text-white backdrop-blur-sm transition-all duration-300 hover:scale-105 hover:bg-white/10 active:scale-95 sm:bg-transparent sm:px-6 sm:text-base sm:backdrop-blur-none lg:h-13 lg:gap-2.5 lg:px-8 lg:text-lg"
                onClick={() => onDetails?.(movie)}
              >
                <Info className="size-4 sm:size-5 lg:size-[22px]" />
                {t("common.details")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}


