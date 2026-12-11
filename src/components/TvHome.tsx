"use client"

// The TV app's home, laid out like the big streaming apps on a TV:
// - a navigation rail on the left (icons; it opens with labels when the remote
//   enters it). The logo sits on it and is never focused.
// - a hero that fills the first screen: the featured title's backdrop, big title,
//   facts, synopsis and Play / Details. It's part of the page: going down to the
//   rows scrolls it away like everything else, it doesn't stay pinned on top.
// - rows of posters below; the row under the remote scrolls to the top.
import { useEffect, useRef } from "react"
import { Clapperboard, Film, Home, Info, Library, Play, Search, Star, Tv } from "lucide-react"
import MovieCard from "@/components/MovieCard"
import { VicioWordmark } from "@/components/VicioLogo"
import type { Movie } from "@/lib/data"
import { backdropUrl, isPlayableMovie, tmdbMediaType } from "@/lib/data"
import { useI18n } from "@/i18n/I18nProvider"
import { focusElement, signalVicioReady } from "@/lib/tv"
import { translateGenres } from "@/i18n/translations"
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
}

export function TvRail({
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
      {/* Dims the page while the rail is open (global.css). */}
      <div aria-hidden className="tv-rail-scrim" />
      <nav className="tv-rail" aria-label={t("nav.main")}>
        {/* The logo: not a control, the remote passes it by. */}
        <div aria-hidden className="tv-rail-logo">
          <VicioWordmark className="tv-rail-wordmark" restClassName="tv-rail-label" />
        </div>
        <div className="tv-rail-items">
          {entry("search", t("common.search"), Search, onOpenSearch)}
          <div className="tv-rail-divider" />
          {items.map((item) => entry(item.id, item.label, item.icon, () => onNavigate(item.id), currentPage === item.id))}
        </div>
      </nav>
    </>
  )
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
  // One image for the whole first screen: the full-size backdrop, so it's sharp at 1080p.
  const backdrop = backdropUrl(movie.backdropPath, "original")
  const button =
    "flex h-[3.4rem] items-center gap-3 rounded-xl bg-white/20 px-8 text-[1.2rem] font-semibold text-white backdrop-blur-sm focus-visible:bg-white focus-visible:text-black"

  return (
    <div className="tv-hero relative">
      {backdrop && <img src={backdrop} alt="" decoding="async" fetchPriority="high" className="tv-hero-backdrop absolute inset-0 size-full object-cover" />}
      <div className="absolute inset-0 bg-[linear-gradient(90deg,color-mix(in_oklab,var(--background)_92%,transparent)_0%,color-mix(in_oklab,var(--background)_70%,transparent)_28%,color-mix(in_oklab,var(--background)_15%,transparent)_58%,color-mix(in_oklab,var(--background)_0%,transparent)_75%)]" />
      <div className="absolute inset-0 bg-[linear-gradient(0deg,var(--background)_0%,var(--background)_6%,color-mix(in_oklab,var(--background)_75%,transparent)_18%,color-mix(in_oklab,var(--background)_30%,transparent)_34%,color-mix(in_oklab,var(--background)_0%,transparent)_52%)]" />
      <div className="tv-hero-content tv-billboard-in relative flex h-full max-w-[52rem] flex-col items-start justify-end">
        {genres.length > 0 && (
          <p className="mb-3 text-[0.95rem] font-semibold tracking-[0.16em] text-white/70 uppercase drop-shadow">{genres.join(" · ")}</p>
        )}
        <h1 className="line-clamp-2 text-[4rem] leading-[1.02] font-extrabold tracking-[-0.03em] text-balance text-white drop-shadow-[0_4px_24px_rgba(0,0,0,0.6)]">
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
}: TvHomeProps) {
  const heroRef = useRef<HTMLElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  // The page scrolls itself (tv.ts leaves data-tv-snap to us): the hero brings the
  // page back to the top; a row lines up near the top with the next one peeking.
  const scrollPage = (top: number) => {
    const page = pageRef.current
    if (page && Math.abs(page.scrollTop - top) > 1) page.scrollTo({ top, behavior: "smooth" })
  }
  const rowTop = (section: HTMLElement) => {
    const page = pageRef.current
    if (!page) return 0
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
    return page.scrollTop + section.getBoundingClientRect().top - page.getBoundingClientRect().top - rem * 2.4
  }

  // The opening (vicio-intro.js) ends once this screen is painted, its hero
  // image decoded (it was preloaded, so this is quick).
  useEffect(() => {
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
  }, [])

  // The remote starts on the hero's first button, not on the rail.
  useEffect(() => {
    const first = heroRef.current?.querySelector("button")
    if (first && document.activeElement === document.body) focusElement(first)
  }, [])

  return (
    <div className="tv-home fixed inset-0 overflow-hidden bg-black">
      <TvRail currentPage={currentPage} hasSeries={hasSeries} hasAnime={hasAnime} onNavigate={onNavigate} onOpenSearch={onOpenSearch} />

      <div ref={pageRef} data-tv-snap className="hide-scrollbar absolute inset-0 overflow-x-hidden overflow-y-auto">
        <section ref={heroRef} onFocus={() => scrollPage(0)}>
          {featured && <Hero movie={featured} onPlay={onPlay} onDetails={onDetails} />}
        </section>
        <div className="tv-home-rows relative bg-black pb-4">
          {rows.map((row) => (
            <section key={row.title} className="pb-10" onFocus={(event) => scrollPage(rowTop(event.currentTarget))}>
              <h2 className="mb-4 text-[1.4rem] font-bold tracking-tight text-white">{row.title}</h2>
              <div data-tv-row className="hide-scrollbar -mx-4 -my-3 flex gap-5 overflow-x-auto px-4 py-3 pr-10">
                {row.items.map((movie, i) => (
                  <div key={`${movie.type}-${movie.tmdbId}-${movie.id}`} className="w-[11.4rem] shrink-0">
                    <MovieCard movie={movie} onPlay={onPlay} onDetails={onDetails} index={i} progressRatio={row.progress?.(movie)} />
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
