"use client"

// A grid of posters on the TV app (the sections, the search). It builds the first
// screen at once and the rest as the remote rests or gets near (use-growing.ts).
import { useRef } from "react"
import TvHalo from "@/components/TvHalo"
import TvPoster from "@/components/TvPoster"
import type { Movie } from "@/lib/data"
import { useGrowing, useReached } from "@/lib/use-growing"

interface TvPosterGridProps {
  items: Movie[]
  columns: number
  onPlay?: (movie: Movie) => void
  onDetails?: (movie: Movie) => void
}

export default function TvPosterGrid({ items, columns, onPlay, onDetails }: TvPosterGridProps) {
  const [visible, reach] = useGrowing(items.length, { first: columns * 2, step: columns, ahead: columns * 4, limit: columns * 10 })
  const gridRef = useRef<HTMLDivElement>(null)
  useReached(gridRef, (element) => {
    const cell = element.closest<HTMLElement>("[data-index]")
    if (cell) reach(Number(cell.dataset.index))
  })
  return (
    <div
      ref={gridRef}
      data-tv-halo-host
      className="relative grid gap-x-6 gap-y-7"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      <TvHalo />
      {items.slice(0, visible).map((movie, i) => (
        <div key={`${movie.type}-${movie.tmdbId}-${movie.id}`} data-index={i}>
          <TvPoster movie={movie} onPlay={onPlay} onDetails={onDetails} index={i} />
        </div>
      ))}
    </div>
  )
}
