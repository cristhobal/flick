"use client"

// Under the film, on a phone held upright: what is left of it, and the same its own page
// says (TitleSections), so that nobody has to leave it to see who that actor is.
import { Fragment, useMemo, useState } from "react"

import { CastRow, CreditCards, RelatedRow, ScreenshotsRow, TitleBadges } from "@/components/TitleSections"
import { useI18n } from "@/i18n/I18nProvider"
import { translateGenre } from "@/i18n/translations"
import type { Movie } from "@/lib/data"
import { castOf, creditCardsOf, durationOf, originalTitleOf, runtimeStr, useCredits } from "@/lib/title-facts"
import { useWatchState } from "@/lib/use-watch-state"
import { cn } from "@/lib/utils"

/** How far into it, how much is left and when it ends if nobody stops it. */
function Progress({ movie }: { movie: Movie }) {
  const { t } = useI18n()
  const { entry, watched } = useWatchState(movie.id)
  const [opened] = useState(() => Date.now())
  const duration = entry?.duration || movie.durationSeconds || 0
  if (!duration) return null
  const seen = entry?.currentTime ?? (watched ? duration : 0)
  const left = Math.max(0, duration - seen)
  // (As the player saves where it is, every few seconds: near enough for a clock.)
  const ends = new Date((entry ? Math.max(entry.updatedAt, opened) : opened) + left * 1000)
  return (
    <div className="animate-fade-up stagger-3">
      <div className="h-1 overflow-hidden rounded-full bg-white/15">
        <div
          className="h-full origin-left rounded-full bg-white transition-transform duration-700 ease-out"
          style={{ transform: `scaleX(${seen / duration})` }}
        />
      </div>
      <div className="mt-2 flex justify-between gap-4 text-xs text-neutral-400 tabular-nums">
        {left < 60 ? (
          <span>{t("player.watched")}</span>
        ) : (
          <>
            <span className="text-white/80">{t("player.left", { time: runtimeStr(Math.round(left / 60)) })}</span>
            <span>{t("player.endsAt", { time: ends.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })}</span>
          </>
        )}
      </div>
    </div>
  )
}

/** Right under its name. `title`: the one on the page, the series' for an episode. */
export function PlayerFacts({ movie, title }: { movie: Movie; title: string }) {
  const { lang, t } = useI18n()
  const credits = useCredits(movie)
  const cards = useMemo(() => creditCardsOf(credits, movie.type, t), [credits, movie.type, t])
  const duration = durationOf(movie, credits)
  // (An episode's page is headed by the episode: this would be the series'.)
  const original = movie.episodeNumber ? null : originalTitleOf(movie, title, credits)
  const facts = [movie.year > 0 ? String(movie.year) : null, duration].filter((fact) => fact !== null)
  const synopsis = movie.episodeSynopsis || movie.description
  return (
    <div className={cn("flex flex-col gap-4", original ? "mt-1" : "mt-3")}>
      {original && (
        <p className="animate-fade-up text-sm font-medium text-neutral-400 stagger-1">{original}</p>
      )}
      <div className="flex animate-fade-up items-center gap-2 text-xs text-neutral-400 stagger-2">
        {facts.map((fact) => (
          <Fragment key={fact}>
            <span className="shrink-0 text-white/80">{fact}</span>
            <span className="h-3.5 w-px shrink-0 bg-neutral-700" />
          </Fragment>
        ))}
        <span className="truncate">{translateGenre(movie.genre, lang)}</span>
      </div>
      <Progress movie={movie} />
      {synopsis && <p className="animate-fade-up text-sm leading-6 text-white/70 stagger-4">{synopsis}</p>}
      {cards.length > 0 && (
        <div className="animate-fade-up stagger-5"><CreditCards cards={cards} /></div>
      )}
      <div className="animate-fade-up stagger-6"><TitleBadges movie={movie} /></div>
    </div>
  )
}

/** And further down, what its page has. */
export function PlayerRows({ movie, related, onPlay, onMovieClick, onActorClick }: {
  movie: Movie
  related: Movie[]
  onPlay: (movie: Movie) => void
  onMovieClick: (movie: Movie) => void
  onActorClick?: (id: number, name: string) => void
}) {
  const credits = useCredits(movie)
  return (
    <>
      <CastRow cast={castOf(credits)} ready={credits !== null || !(movie.tmdbId > 0)} onActorClick={onActorClick} />
      {movie.tmdbId > 0 && <ScreenshotsRow movie={movie} />}
      <RelatedRow type={movie.type} related={related} onPlay={onPlay} onMovieClick={onMovieClick} />
    </>
  )
}
