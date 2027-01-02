"use client"

// The pieces a title's page is made of, below its name. The player's page shows the same
// ones under the film on a phone (PlayerDetails).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ChevronLeft, ChevronRight, Clock, Languages, Star, Subtitles, Tag } from "lucide-react"

import CastCard from "@/components/CastCard"
import MovieCard from "@/components/MovieCard"
import ScreenshotLightbox from "@/components/ScreenshotLightbox"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { useScrollState } from "@/hooks/useScrollState"
import { useI18n } from "@/i18n/I18nProvider"
import { displayLanguage, translateGenre } from "@/i18n/translations"
import { tmdbMediaType, type Movie } from "@/lib/data"
import { reveal } from "@/lib/reveal"
import type { CreditCard } from "@/lib/title-facts"
import { fetchImages, IMG_URL, type TMDbCast } from "@/lib/tmdb"
import { cn } from "@/lib/utils"

/** Who made it: cards side by side, all as wide as the widest. */
export function CreditCards({ cards }: { cards: CreditCard[] }) {
  const [cardWidth, setCardWidth] = useState<number | null>(null)
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({})

  useLayoutEffect(() => {
    let widest = 0
    for (const card of cards) {
      const element = cardRefs.current[card.key]
      if (!element) continue
      const previousWidth = element.style.width
      element.style.width = "max-content"
      widest = Math.max(widest, Math.ceil(element.getBoundingClientRect().width))
      element.style.width = previousWidth
    }

    setCardWidth(widest || null)
  }, [cards])

  return (
    <div
      className={`hide-scrollbar flex w-full items-start gap-2 overflow-x-auto pb-1 transition-all duration-300 ease-out sm:gap-3 ${
        cards.length > 0
          ? "translate-y-0 opacity-100"
          : "pointer-events-none translate-y-1 opacity-0"
      }`}
    >
      {cards.map((card) => {
        const Icon = card.icon
        return (
          <div
            ref={(element) => {
              cardRefs.current[card.key] = element
            }}
            key={card.key}
            className="h-fit w-[min(18rem,calc(100vw-1.5rem))] min-w-0 shrink-0 rounded-md border border-white/10 bg-black/35 p-3 backdrop-blur-md sm:w-max sm:min-w-fit sm:p-4"
            style={cardWidth ? { width: cardWidth } : undefined}
          >
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider text-neutral-400 sm:gap-2 sm:text-xs">
              <Icon className="size-3 text-neutral-300 sm:size-3.5" />
              {card.title}
            </div>
            <div className="flex flex-wrap gap-1.5 sm:gap-2">
              {card.items.map((item) => (
                <Badge
                  key={item}
                  variant="secondary"
                  className={`h-auto max-w-full justify-start overflow-visible whitespace-normal rounded-sm px-2 py-1 text-left text-[10px] leading-snug sm:w-max sm:max-w-none sm:px-2.5 sm:py-1.5 sm:text-[11px] ${card.badgeClassName}`}
                >
                  {item}
                </Badge>
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Its rating and the languages it comes in, and — given `duration`, which may be unknown —
 * how long it is and what it's about, where the page doesn't say so already.
 */
export function TitleBadges({ movie, duration }: { movie: Movie; duration?: string | null }) {
  const { lang, t } = useI18n()
  const named = (languages: string[]) => languages.map((language) => displayLanguage(language, lang)).join(", ")
  const badges = [
    { Icon: Star, text: movie.rating > 0 ? movie.rating : null },
    ...(duration !== undefined
      ? [
          { Icon: Clock, text: duration ?? t("common.noAvailable") },
          { Icon: Tag, text: translateGenre(movie.genre, lang), wide: true },
        ]
      : []),
    { Icon: Languages, text: named(movie.language), wide: true },
    { Icon: Subtitles, text: named(movie.subtitles) || t("common.noAvailable"), wide: true },
  ]
  return (
    <div className="metadata-grid">
      {badges.map(({ Icon, text, wide }, index) => text !== null && (
        <Badge
          key={index}
          variant="secondary"
          className={cn("metadata-badge bg-neutral-800 text-xs text-neutral-300", wide && "metadata-badge-wide")}
        >
          <Icon className="size-3" />
          <span className="metadata-badge-text">{text}</span>
        </Badge>
      ))}
    </div>
  )
}

/** A row that scrolls sideways, with arrows where there is a mouse. */
function Row({ title, small = false, gap = "gap-4", children }: { title: string; small?: boolean; gap?: string; children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const { canScrollLeft, canScrollRight, ref } = useScrollState(scrollRef)
  const arrows = [
    { way: -1, can: canScrollLeft, side: "left-0", shade: "bg-gradient-to-r", margin: "ml-1", Icon: ChevronLeft },
    { way: 1, can: canScrollRight, side: "right-0 justify-end", shade: "bg-gradient-to-l", margin: "mr-1", Icon: ChevronRight },
  ]
  return (
    <section ref={reveal} className="reveal content-container group/row pb-8 sm:pb-10">
      <h2 className={cn("mb-4 font-semibold text-white", small ? "text-base sm:text-lg" : "text-lg")}>{title}</h2>
      <div className="relative">
        <div ref={ref} className={cn("hide-scrollbar flex flex-nowrap overflow-x-auto pb-2 scroll-smooth", gap)}>
          {children}
        </div>
        {arrows.map(({ way, can, side, shade, margin, Icon }) => (
          <div
            key={way}
            className={cn("pointer-events-none absolute top-0 bottom-0 z-10 flex w-12 items-center opacity-0 transition-all duration-500 group-hover/row:opacity-100 sm:pointer-events-auto", side)}
            style={{ opacity: can ? undefined : 0, pointerEvents: can ? undefined : "none" }}
          >
            <div className={cn("absolute inset-0 from-black/70 via-black/30 to-transparent", shade)} />
            <button
              onClick={() => scrollRef.current?.scrollBy({ left: way * scrollRef.current.clientWidth, behavior: "smooth" })}
              className={cn("relative z-10 flex size-8 cursor-pointer items-center justify-center rounded-full text-neutral-400 transition-all hover:scale-110 hover:bg-white/10 hover:text-white active:scale-95", margin)}
            >
              <Icon className="size-5" />
            </button>
          </div>
        ))}
      </div>
    </section>
  )
}

export function ScreenshotsRow({ movie }: { movie: Movie }) {
  const { t } = useI18n()
  const [screenshots, setScreenshots] = useState<string[]>([])
  const type = tmdbMediaType(movie)

  useEffect(() => {
    if (!movie.tmdbId) return
    let cancelled = false
    fetchImages(movie.tmdbId, type).then((paths) => {
      if (!cancelled) setScreenshots(paths)
    })
    return () => { cancelled = true }
  }, [movie.tmdbId, type])

  return (
    <Row title={t("details.screenshots")}>
      {screenshots.length === 0
        ? Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="w-[260px] shrink-0 snap-start sm:w-[320px] lg:w-[400px]">
              <Skeleton className="aspect-video w-full rounded-lg bg-neutral-800" />
            </div>
          ))
        : screenshots.map((path, index) => (
            <ScreenshotLightbox key={`${path}-${index}`} screenshots={screenshots} initialIndex={index}>
              <div className="w-[260px] shrink-0 snap-start sm:w-[320px] lg:w-[400px]">
                <div className="aspect-video overflow-hidden rounded-lg bg-neutral-800">
                  <img
                    src={`${IMG_URL}/w1280${path}`}
                    alt={`Screenshot ${index + 1}`}
                    className="h-full w-full object-cover transition-opacity hover:opacity-90"
                    loading="lazy"
                    decoding="async"
                  />
                </div>
              </div>
            </ScreenshotLightbox>
          ))}
    </Row>
  )
}

/**
 * `cast` only ever holds actors with a photo (castOf), so once they are here with none,
 * there is no row at all instead of an empty "Reparto".
 */
export function CastRow({ cast, ready, onActorClick }: { cast: TMDbCast[]; ready: boolean; onActorClick?: (id: number, name: string) => void }) {
  const { t } = useI18n()
  if (ready && cast.length === 0) return null
  return (
    <Row title={t("details.cast")}>
      {ready
        ? cast.map((actor) => <CastCard key={actor.id} actor={actor} index={actor.order} onActorClick={onActorClick} />)
        : Array.from({ length: 8 }, (_, index) => (
            <div key={index} className="w-28 shrink-0 snap-start sm:w-32">
              <Skeleton className="mb-2 aspect-[2/3] w-full rounded-lg bg-neutral-800" />
              <Skeleton className="mb-1 h-3 w-3/4 bg-neutral-800" />
              <Skeleton className="h-2.5 w-1/2 bg-neutral-800" />
            </div>
          ))}
    </Row>
  )
}

export function RelatedRow({ type, related, onPlay, onMovieClick }: {
  type: Movie["type"]
  related: Movie[]
  onPlay: (movie: Movie) => void
  onMovieClick: (movie: Movie) => void
}) {
  const { t } = useI18n()
  if (related.length === 0) return null
  return (
    <Row small gap="gap-2 sm:gap-3" title={type === "movie" ? t("details.related") : type === "anime" ? t("details.similarAnime") : t("details.similarSeries")}>
      {related.map((item, index) => (
        <div key={item.id} className="w-[130px] shrink-0 sm:w-[150px] md:w-[160px]">
          <MovieCard movie={item} onPlay={onPlay} onDetails={onMovieClick} index={index} />
        </div>
      ))}
    </Row>
  )
}
