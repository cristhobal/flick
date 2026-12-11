"use client"

// A section of the TV app (Movies, Series, Anime, the whole catalogue): the
// navigation rail, the section's title, filter tabs (genres, or kinds of title),
// the sort order and a poster grid. Long lists render in pages as the remote moves
// down, so the box never lays out hundreds of cards at once.
import { useEffect, useMemo, useRef, useState } from "react"
import MovieCard from "@/components/MovieCard"
import { TvRail } from "@/components/TvHome"
import type { Movie } from "@/lib/data"
import { useI18n } from "@/i18n/I18nProvider"
import { focusElement } from "@/lib/tv"

export interface TvBrowseGroup {
  id: string
  label: string
  items: Movie[]
}

interface TvBrowseProps {
  title: string
  groups: TvBrowseGroup[]
  initialGroup?: string | null
  currentPage: string
  hasSeries: boolean
  hasAnime: boolean
  onNavigate: (page: string) => void
  onOpenSearch: () => void
  onPlay: (movie: Movie) => void
  onDetails: (movie: Movie) => void
}

type Sort = "recent" | "rating" | "alpha"

const PAGE = 48
const COLUMNS = 5

export default function TvBrowse({
  title,
  groups,
  initialGroup,
  currentPage,
  hasSeries,
  hasAnime,
  onNavigate,
  onOpenSearch,
  onPlay,
  onDetails,
}: TvBrowseProps) {
  const { t } = useI18n()
  const [groupId, setGroupId] = useState(() => (groups.some((g) => g.id === initialGroup) ? initialGroup! : groups[0]?.id ?? ""))
  const [sort, setSort] = useState<Sort>("recent")
  const [visible, setVisible] = useState(PAGE)
  const firstTabRef = useRef<HTMLButtonElement>(null)
  const group = groups.find((g) => g.id === groupId) ?? groups[0]

  const items = useMemo(() => {
    const list = [...(group?.items ?? [])]
    if (sort === "rating") list.sort((a, b) => b.rating - a.rating)
    else if (sort === "alpha") list.sort((a, b) => a.title.localeCompare(b.title))
    else list.sort((a, b) => b.year - a.year)
    return list
  }, [group, sort])

  // The remote starts on the filter tabs.
  useEffect(() => {
    const active = document.querySelector<HTMLElement>("[data-tv-group][aria-pressed=true]") ?? firstTabRef.current
    if (active) focusElement(active)
  }, [])

  const choose = (id: string) => {
    setGroupId(id)
    setVisible(PAGE)
  }

  const sorts: { id: Sort; label: string }[] = [
    { id: "recent", label: t("category.recent") },
    { id: "rating", label: t("category.rating") },
    { id: "alpha", label: t("category.alpha") },
  ]

  const tab = (active: boolean) =>
    `shrink-0 rounded-full px-4 py-1.5 text-[0.9rem] font-medium whitespace-nowrap focus-visible:bg-white focus-visible:text-black ${
      active ? "bg-white/20 text-white" : "bg-white/[0.06] text-neutral-400"
    }`

  return (
    <div className="fixed inset-0 overflow-hidden bg-black">
      <TvRail currentPage={currentPage} hasSeries={hasSeries} hasAnime={hasAnime} onNavigate={onNavigate} onOpenSearch={onOpenSearch} />
      <div className="hide-scrollbar tv-home-body absolute inset-y-0 right-0 -ml-4 overflow-y-auto pt-8 pr-10 pb-16 pl-4">
        <div className="mb-6 flex items-baseline gap-3">
          <h1 className="text-[1.9rem] font-bold tracking-tight text-white">{title}</h1>
          <span className="text-[1rem] text-neutral-500">{items.length}</span>
          <div className="ml-auto flex gap-3">
            {sorts.map((option) => (
              <button key={option.id} data-tv-fill aria-pressed={sort === option.id} onClick={() => setSort(option.id)} className={tab(sort === option.id)}>
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {groups.length > 1 && (
          <div data-tv-row className="hide-scrollbar mb-5 flex gap-3 overflow-x-auto">
            {groups.map((option, index) => (
              <button
                key={option.id}
                ref={index === 0 ? firstTabRef : undefined}
                data-tv-group
                data-tv-fill
                aria-pressed={option.id === group?.id}
                onClick={() => choose(option.id)}
                className={tab(option.id === group?.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}

        <div className="grid gap-x-6 gap-y-7" style={{ gridTemplateColumns: `repeat(${COLUMNS}, minmax(0, 1fr))` }}>
          {items.slice(0, visible).map((movie, i) => (
            <div
              key={`${movie.type}-${movie.tmdbId}-${movie.id}`}
              onFocus={() => {
                if (i >= visible - COLUMNS * 2 && visible < items.length) setVisible((count) => count + PAGE)
              }}
            >
              <MovieCard movie={movie} onPlay={onPlay} onDetails={onDetails} index={i} />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
