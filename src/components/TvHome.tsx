"use client"

// The TV app's home, laid out like the big streaming apps on a TV:
// - a navigation rail on the left (icons; it opens with labels when the remote
//   enters it). The logo sits on it and is never focused.
// - a hero that fills the first screen: the featured title's backdrop, big title,
//   facts, synopsis and Play / Details. It's part of the page: going down to the
//   rows scrolls it away like everything else, it doesn't stay pinned on top.
// - rows of posters below; the row under the remote scrolls to the top.
import { memo, useEffect, useRef, useState } from "react"
import { Clapperboard, Film, Home, Info, Library, Play, Search, Star, Tv } from "lucide-react"
import TvHalo from "@/components/TvHalo"
import TvPoster from "@/components/TvPoster"
import { VicioWordmark } from "@/components/VicioLogo"
import type { Movie } from "@/lib/data"
import { backdropUrl, isPlayableMovie, tmdbMediaType, TV_BACKDROP } from "@/lib/data"
import { useI18n } from "@/i18n/I18nProvider"
import { focusElement, signalVicioReady } from "@/lib/tv"
import { translateGenres } from "@/i18n/translations"
import { useGrowing } from "@/lib/use-growing"
import { useWatchState } from "@/lib/use-watch-state"

export interface TvRow {
  title: string
  items: Movie[]
  progress?: (movie: Movie) => number | undefined
}

interface TvNavItem {
  id: string
  label: string
  icon: typeof Home
}

interface TvHomeProps {
  featured: Movie | null
  rows: TvRow[]
  currentPage: string
  hasSeries: boolean
  hasAnime: boolean
  onNavigate: (page: string) => void
  onOpenSearch: () => void
  onPlay: (movie: Movie) => void
  onDetails: (movie: Movie) => void
  /** Everything the app preloads is in (tv-preload.ts): the opening can end. */
  loaded: boolean
  /** On screen. Behind another one it stays as it was, not drawn. */
  active: boolean
}

export const TvRail = memo(function TvRail({
  currentPage,
  hasSeries,
  hasAnime,
  onNavigate,
  onOpenSearch,
}: Pick<TvHomeProps, "currentPage" | "hasSeries" | "hasAnime" | "onNavigate" | "onOpenSearch">) {
  const { t } = useI18n()
  const items: TvNavItem[] = [
    { id: "home", label: t("nav.home"), icon: Home },
    { id: "movies", label: t("nav.movies"), icon: Film },
    ...(hasSeries ? [{ id: "series", label: t("nav.series"), icon: Tv }] : []),
    ...(hasAnime ? [{ id: "anime", label: t("nav.anime"), icon: Clapperboard }] : []),
    { id: "library", label: t("nav.library"), icon: Library },
  ]
  const entry = (id: string, label: string, Icon: typeof Home, onClick: () => void, active = false) => (
    <button
      key={id}
      onClick={onClick}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      className="tv-rail-item"
    >
      <Icon className="tv-rail-icon" />
      <span className="tv-rail-label">{label}</span>
    </button>
  )
  return (
    <>
      {/* It opens by sliding (global.css): the panel comes in, and a window over the
          entries moves with it while they stay put. */}
      <nav className="tv-rail" aria-label={t("nav.main")}>
        <div aria-hidden className="tv-rail-panel" />
        <div className="tv-rail-window">
          <div className="tv-rail-content">
            {/* The logo: not a control, the remote passes it by. */}
            <div aria-hidden className="tv-rail-logo">
              <VicioWordmark className="tv-rail-wordmark" restClassName="tv-rail-label" />
            </div>
            <div className="tv-rail-items">
              {entry("search", t("common.search"), Search, onOpenSearch)}
              <div className="tv-rail-divider" />
              {items.map((item) => entry(item.id, item.label, item.icon, () => onNavigate(item.id), currentPage === item.id))}
            </div>
          </div>
        </div>
      </nav>
      {/* Dims the page while the rail is open (global.css). */}
      <div aria-hidden className="tv-rail-scrim" />
    </>
  )
})

/** The featured title, changed once its artwork is ready to paint: the one before stays
 *  meanwhile, instead of an empty screen. */
function useReadyHero(featured: Movie | null): Movie | null {
  const [shown, setShown] = useState(featured)
  useEffect(() => {
    let cancelled = false
    const show = () => {
      if (!cancelled) setShown(featured)
    }
    const url = featured && backdropUrl(featured.backdropPath, TV_BACKDROP)
    if (!url) show()
    else {
      const image = new Image()
      image.src = url
      image.decode().then(show, show)
    }
    return () => {
      cancelled = true
    }
  }, [featured])
  return shown?.id === featured?.id ? featured : shown
}

function Hero({ movie, onPlay, onDetails }: { movie: Movie; onPlay: (movie: Movie) => void; onDetails: (movie: Movie) => void }) {
  const { lang, t } = useI18n()
  const watch = useWatchState(movie.id)
  const canPlay = isPlayableMovie(movie)
  const genres = translateGenres(movie.genre, lang).slice(0, 3)
  const tv = tmdbMediaType(movie) === "tv"
  const seasons = Math.max(movie.seasons || 0, movie.totalSeasons || 0, movie.seasonList?.length || 0)
  const length = tv
    ? seasons > 0 ? `${seasons} ${seasons === 1 ? t("common.season") : t("common.seasons")}` : null
    : movie.duration && movie.duration !== "-" ? movie.duration : null
  const facts = [movie.year ? String(movie.year) : null, length, movie.contentRating || null].filter(Boolean) as string[]
  // One image for the whole first screen, at the screen's own size.
  const backdrop = backdropUrl(movie.backdropPath, TV_BACKDROP)
  const button =
    "flex h-[3.4rem] items-center gap-3 rounded-xl bg-white/20 px-8 text-[1.2rem] font-semibold text-white focus-visible:bg-white focus-visible:text-black"

  return (
    <div className="tv-hero relative">
      {backdrop && (
        <img
          src={backdrop}
          alt=""
          decoding="async"
          fetchPriority="high"
          onError={(event) => {
            // TMDB makes that size for every title; its original, should one lack it.
            const original = backdropUrl(movie.backdropPath, "original")
            if (original && event.currentTarget.src !== original) event.currentTarget.src = original
          }}
          className="tv-hero-backdrop absolute inset-0 size-full object-cover"
        />
      )}
      <div className="absolute inset-0 bg-[linear-gradient(90deg,color-mix(in_oklab,var(--background)_92%,transparent)_0%,color-mix(in_oklab,var(--background)_70%,transparent)_28%,color-mix(in_oklab,var(--background)_15%,transparent)_58%,color-mix(in_oklab,var(--background)_0%,transparent)_75%)]" />
      <div className="absolute inset-0 bg-[linear-gradient(0deg,var(--background)_0%,var(--background)_6%,color-mix(in_oklab,var(--background)_75%,transparent)_18%,color-mix(in_oklab,var(--background)_30%,transparent)_34%,color-mix(in_oklab,var(--background)_0%,transparent)_52%)]" />
      <div className="tv-hero-content tv-billboard-in relative flex h-full max-w-[52rem] flex-col items-start justify-end">
        {genres.length > 0 && (
          <p className="mb-3 text-[0.95rem] font-semibold tracking-[0.16em] text-white/70 uppercase drop-shadow">{genres.join(" · ")}</p>
        )}
        {/* The clamp clips at the lines, tighter than the letters: room for the g and the É,
            but not enough to show the top of a third line. */}
        <h1 className="-mt-[0.1em] -mb-[0.07em] line-clamp-2 pt-[0.1em] pb-[0.07em] text-[4rem] leading-[1.06] font-extrabold tracking-[-0.03em] text-balance text-white drop-shadow-[0_4px_24px_rgba(0,0,0,0.6)]">
          {movie.title}
        </h1>
        <div className="mt-5 flex items-center gap-x-3.5 overflow-hidden text-[1.15rem] font-medium whitespace-nowrap text-neutral-100 drop-shadow">
          {movie.rating > 0 && (
            <span className="flex items-center gap-1.5 text-white">
              <Star className="size-[1.15rem] fill-amber-400 text-amber-400" />
              {movie.rating}
            </span>
          )}
          {facts.map((fact, index) => (
            <span key={fact} className="flex items-center gap-3.5">
              {(index > 0 || movie.rating > 0) && <span className="size-1 rounded-full bg-neutral-400" />}
              {fact}
            </span>
          ))}
          {movie.quality && (
            <span className="rounded border border-white/40 px-1.5 text-[0.9rem] leading-[1.4] font-semibold text-white">{movie.quality}</span>
          )}
        </div>
        <p className="mt-5 line-clamp-3 max-w-[40rem] text-[1.2rem] leading-relaxed text-neutral-100 drop-shadow">{movie.description}</p>
        <div className="mt-8 flex items-center gap-4">
          {canPlay && (
            <button onClick={() => onPlay(movie)} className={button}>
              <Play className="size-[1.35rem] fill-current" />
              {watch.inProgress ? t("common.resume") : t("common.play")}
            </button>
          )}
          <button onClick={() => onDetails(movie)} className={button}>
            <Info className="size-[1.35rem]" />
            {t("common.details")}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * One row of posters. It only draws again when its own titles change, and only builds the
 * posters in sight and the next ones: a library's rows add up to well over a hundred.
 */
const Shelf = memo(function Shelf({ row, onPlay, onDetails }: { row: TvRow; onPlay: (movie: Movie) => void; onDetails: (movie: Movie) => void }) {
  const [cards, reach] = useGrowing(row.items.length, { first: 9, step: 3, ahead: 9, limit: 9 })
  return (
    <section data-tv-stop="2.4" className="pb-10">
      <h2 className="mb-4 text-[1.4rem] font-bold tracking-tight text-white">{row.title}</h2>
      <div data-tv-row data-tv-halo-host className="hide-scrollbar relative -mx-4 -my-3 flex gap-5 overflow-x-auto px-4 py-3 pr-10">
        <TvHalo />
        {row.items.slice(0, cards).map((movie, i) => (
          <div key={`${movie.type}-${movie.tmdbId}-${movie.id}`} className="w-[11.4rem] shrink-0" onFocus={() => reach(i)}>
            <TvPoster movie={movie} onPlay={onPlay} onDetails={onDetails} index={i} progressRatio={row.progress?.(movie)} />
          </div>
        ))}
      </div>
    </section>
  )
})

export default function TvHome({
  featured,
  rows,
  currentPage,
  hasSeries,
  hasAnime,
  onNavigate,
  onOpenSearch,
  onPlay,
  onDetails,
  loaded,
  active,
}: TvHomeProps) {
  const heroRef = useRef<HTMLElement>(null)
  const hero = useReadyHero(featured)
  // The rows in sight first; the others while the remote rests, always two ahead —
  // or, under the opening, all together: quicker, and there is no remote to wait for.
  const [opening] = useState(() => Boolean(document.getElementById("vicio-intro")))
  const [shelves, reach] = useGrowing(rows.length, { first: 2, step: opening ? rows.length : 1, ahead: 3 })

  // The opening (vicio-intro.js) ends once everything is loaded and this screen is
  // built and painted, its hero image decoded (it was preloaded, so this is quick).
  const complete = loaded && shelves >= rows.length
  useEffect(() => {
    if (!complete) return
    let done = false
    const ready = () => {
      if (done) return
      done = true
      requestAnimationFrame(() => requestAnimationFrame(signalVicioReady))
    }
    const image = heroRef.current?.querySelector("img")
    if (!image) return ready()
    image.decode().then(ready, ready)
    const fallback = window.setTimeout(ready, 4000)
    return () => window.clearTimeout(fallback)
  }, [complete])

  // The remote starts on the hero's first button, not on the rail.
  useEffect(() => {
    const first = heroRef.current?.querySelector("button")
    if (first && document.activeElement === document.body) focusElement(first)
  }, [])

  // Back on it from another screen: from the top, on the hero, like the first time.
  const pageRef = useRef<HTMLDivElement>(null)
  const wasActiveRef = useRef(active)
  useEffect(() => {
    const back = active && !wasActiveRef.current
    wasActiveRef.current = active
    if (!back) return
    pageRef.current?.scrollTo({ top: 0, behavior: "instant" })
    for (const row of pageRef.current?.querySelectorAll("[data-tv-row]") ?? []) row.scrollLeft = 0
    const first = heroRef.current?.querySelector("button")
    if (first) focusElement(first)
  }, [active])

  return (
    <div className="tv-home fixed inset-0 overflow-hidden bg-black">
      <TvRail currentPage={currentPage} hasSeries={hasSeries} hasAnime={hasAnime} onNavigate={onNavigate} onOpenSearch={onOpenSearch} />

      {/* The page stops at its data-tv-stop blocks (tv.ts): the hero brings it back to
          the top; a row lines up near the top with the next one peeking. */}
      <div ref={pageRef} data-tv-snap className="hide-scrollbar absolute inset-0 overflow-x-hidden overflow-y-auto">
        <section ref={heroRef} data-tv-stop="">
          {hero && <Hero movie={hero} onPlay={onPlay} onDetails={onDetails} />}
        </section>
        <div
          className="tv-home-rows relative bg-black pb-4"
          onFocus={(event) => {
            const shelf = (event.target as HTMLElement).closest("[data-tv-stop]")
            if (shelf) reach(Array.prototype.indexOf.call(event.currentTarget.children, shelf))
          }}
        >
          {rows.slice(0, shelves).map((row) => (
            <Shelf key={row.title} row={row} onPlay={onPlay} onDetails={onDetails} />
          ))}
        </div>
      </div>
    </div>
  )
}
