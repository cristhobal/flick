"use client"

import { useRef } from "react"
import MovieCard from "@/components/MovieCard"
import { Button } from "@/components/ui/button"
import { ChevronLeft, ChevronRight } from "lucide-react"
import type { Movie } from "@/lib/data"
import { useI18n } from "@/i18n/I18nProvider"
import { useScrollState } from "@/hooks/useScrollState"
import { reveal } from "@/lib/reveal"

interface MovieCarouselProps {
  title: string
  items: Movie[]
  onPlay?: (movie: Movie) => void
  onDetails?: (movie: Movie) => void
  onViewAll?: () => void
  // "Continue Watching" progress bar per card — undefined/omitted means no bar.
  getProgressRatio?: (movie: Movie) => number | undefined
}

export default function MovieCarousel({
  title,
  items,
  onPlay,
  onDetails,
  onViewAll,
  getProgressRatio,
}: MovieCarouselProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const { canScrollLeft, canScrollRight, ref: scrollStateRef } = useScrollState(scrollRef)
  const { t } = useI18n()

  const scroll = (direction: "left" | "right") => {
    if (!scrollRef.current) return
    const container = scrollRef.current
    const scrollAmount = Math.max(container.clientWidth * 0.75, 200)
    container.scrollBy({
      left: direction === "left" ? -scrollAmount : scrollAmount,
      behavior: "smooth",
    })
  }

  return (
    <section ref={reveal} className="reveal content-container group/row relative">
      <div className="mb-3 flex items-center justify-between sm:mb-4">
        <h2 className="truncate text-base font-semibold tracking-tight text-white sm:text-lg md:text-xl">
          {title}
        </h2>
        <Button
          variant="ghost"
          size="xs"
          disabled={!onViewAll}
          onClick={onViewAll}
          className="shrink-0 text-xs text-neutral-500 transition-all hover:text-white disabled:opacity-30"
        >
          {t("common.viewAll")}
        </Button>
      </div>

      <div className="relative">
        <div data-tv-skip className="pointer-events-none absolute top-0 bottom-0 left-0 z-10 flex w-12 items-center opacity-0 transition-all duration-500 group-hover/row:opacity-100 sm:pointer-events-auto sm:w-16" style={{ opacity: canScrollLeft ? undefined : 0, pointerEvents: canScrollLeft ? undefined : "none" }}>
          <div className="absolute inset-0 bg-gradient-to-r from-black/70 via-black/30 to-transparent" />
          <Button
            variant="ghost"
            size="icon"
            className="relative z-10 ml-1 size-8 text-neutral-400 transition-all hover:scale-110 hover:bg-white/10 hover:text-white active:scale-95 sm:size-10"
            onClick={() => scroll("left")}
          >
            <ChevronLeft className="size-4 sm:size-5" />
          </Button>
        </div>

        <div
          ref={scrollStateRef}
          data-tv-row
          className="hide-scrollbar flex flex-nowrap gap-2 overflow-x-auto pb-2 scroll-smooth sm:gap-3 sm:pb-4"
        >
          {items.map((movie, i) => (
            <div
              key={`${movie.type}-${movie.tmdbId}`}
              className="w-[140px] shrink-0 snap-start sm:w-[160px] md:w-[180px] lg:w-[200px] xl:w-[210px] 2xl:w-[220px]"
            >
              <MovieCard
                movie={movie}
                onPlay={onPlay}
                onDetails={onDetails}
                index={i}
                progressRatio={getProgressRatio?.(movie)}
              />
            </div>
          ))}
        </div>

        <div data-tv-skip className="pointer-events-none absolute top-0 right-0 bottom-0 z-10 flex w-12 items-center justify-end opacity-0 transition-all duration-500 group-hover/row:opacity-100 sm:pointer-events-auto sm:w-16" style={{ opacity: canScrollRight ? undefined : 0, pointerEvents: canScrollRight ? undefined : "none" }}>
          <div className="absolute inset-0 bg-gradient-to-l from-black/70 via-black/30 to-transparent" />
          <Button
            variant="ghost"
            size="icon"
            className="relative z-10 mr-1 size-8 text-neutral-400 transition-all hover:scale-110 hover:bg-white/10 hover:text-white active:scale-95 sm:size-10"
            onClick={() => scroll("right")}
          >
            <ChevronRight className="size-4 sm:size-5" />
          </Button>
        </div>
      </div>
    </section>
  )
}