"use client"

// Search on the TV app, laid out like the streaming apps' TV search: the query and
// an on-screen keyboard driven by the remote on the left, the results grid on the
// right. The system keyboard (Gboard) stays out of the way unless OK is pressed on
// the text field itself, where it still works (and voice typing with it).
import { useEffect, useRef } from "react"
import { ArrowLeft, Delete, Search, Space, X } from "lucide-react"
import MovieCard from "@/components/MovieCard"
import { Skeleton } from "@/components/ui/skeleton"
import type { Movie } from "@/lib/data"
import { useI18n } from "@/i18n/I18nProvider"
import { translateGenre } from "@/i18n/translations"
import { focusElement } from "@/lib/tv"

const KEYS = [
  "a", "b", "c", "d", "e", "f",
  "g", "h", "i", "j", "k", "l",
  "m", "n", "ñ", "o", "p", "q",
  "r", "s", "t", "u", "v", "w",
  "x", "y", "z", "1", "2", "3",
  "4", "5", "6", "7", "8", "9",
  "0", "-", "'", ":", ".", "&",
]

const SUGGESTIONS = ["Acción", "Comedia", "Terror", "Anime", "Series", "Drama", "Ciencia Ficción", "Suspenso", "Documental"]

interface TvSearchProps {
  query: string
  onQueryChange: (query: string) => void
  results: Movie[]
  isLoading: boolean
  onClose: () => void
  onPlay?: (movie: Movie) => void
  onDetails?: (movie: Movie) => void
  /** Shown under the suggestions while nothing is typed (most viewed, top rated). */
  suggestedRows?: { title: string; items: Movie[] }[]
}

const keyClass =
  "flex h-[2.6rem] items-center justify-center rounded-lg bg-white/[0.07] text-[1.05rem] font-medium text-neutral-200 transition-colors focus-visible:bg-white focus-visible:text-black"

export default function TvSearch({ query, onQueryChange, results, isLoading, onClose, onPlay, onDetails, suggestedRows = [] }: TvSearchProps) {
  const { lang, t } = useI18n()
  const firstKeyRef = useRef<HTMLButtonElement>(null)
  const queryRef = useRef(query)
  useEffect(() => {
    queryRef.current = query
  }, [query])

  // The remote starts on the keyboard.
  useEffect(() => {
    if (firstKeyRef.current) focusElement(firstKeyRef.current)
  }, [])

  // Back leaves the search (tv.ts asks the page before going back a page).
  useEffect(() => {
    const onBack = (event: Event) => {
      event.preventDefault()
      onClose()
    }
    window.addEventListener("flick:tv-back", onBack)
    return () => window.removeEventListener("flick:tv-back", onBack)
  }, [onClose])

  const type = (text: string) => onQueryChange(queryRef.current + text)
  const erase = () => onQueryChange(queryRef.current.slice(0, -1))

  return (
    <div className="flex h-dvh overflow-hidden bg-black">
      {/* Query + keyboard */}
      <aside className="flex w-[19rem] shrink-0 flex-col gap-4 border-r border-white/5 bg-neutral-950 px-6 pt-8 pb-6">
        <div className="flex items-center gap-3">
          <button
            onClick={onClose}
            aria-label="Volver"
            className="flex size-[2.6rem] shrink-0 items-center justify-center rounded-full text-neutral-400 focus-visible:bg-white focus-visible:text-black"
          >
            <ArrowLeft className="size-5" />
          </button>
          <span className="text-[1.35rem] font-semibold text-white">{t("common.search")}</span>
        </div>

        <label className="flex h-[3rem] items-center gap-2.5 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 focus-within:border-white/60">
          <Search className="size-5 shrink-0 text-neutral-500" />
          <input
            type="text"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder={t("common.searchShort")}
            className="min-w-0 flex-1 bg-transparent text-[1.15rem] text-white outline-none placeholder:text-neutral-500"
            style={{ outline: "none", boxShadow: "none" }}
          />
        </label>

        <div className="grid grid-cols-6 gap-1.5">
          {KEYS.map((key, index) => (
            <button key={key} ref={index === 0 ? firstKeyRef : undefined} onClick={() => type(key)} className={keyClass}>
              {key.toUpperCase()}
            </button>
          ))}
          <button onClick={() => type(" ")} aria-label="Espacio" className={`${keyClass} col-span-2`}>
            <Space className="size-5" />
          </button>
          <button onClick={erase} aria-label="Borrar" className={`${keyClass} col-span-2`}>
            <Delete className="size-5" />
          </button>
          <button onClick={() => onQueryChange("")} aria-label="Limpiar" className={`${keyClass} col-span-2`}>
            <X className="size-5" />
          </button>
        </div>
      </aside>

      {/* Results */}
      <main className="min-w-0 flex-1 overflow-y-auto px-8 pt-8 pb-12">
        {isLoading ? (
          <div className="grid grid-cols-4 gap-x-6 gap-y-7">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="aspect-[2/3] w-full rounded-xl bg-neutral-900" />
            ))}
          </div>
        ) : !query.trim() ? (
          <div>
            <h2 className="mb-4 text-[1.1rem] font-medium text-neutral-400">{t("search.suggestions")}</h2>
            <div className="flex flex-wrap gap-3">
              {SUGGESTIONS.map((tag) => (
                <button
                  key={tag}
                  onClick={() => onQueryChange(translateGenre(tag, lang))}
                  className="rounded-full border border-white/10 bg-white/[0.05] px-5 py-2 text-[1rem] text-neutral-300 focus-visible:border-white focus-visible:bg-white focus-visible:text-black"
                >
                  {translateGenre(tag, lang)}
                </button>
              ))}
            </div>
            {suggestedRows.map((row) => (
              <section key={row.title} className="mt-9">
                <h2 className="mb-4 text-[1.3rem] font-bold tracking-tight text-white">{row.title}</h2>
                <div className="grid grid-cols-4 gap-x-6 gap-y-7">
                  {row.items.map((movie, i) => (
                    <MovieCard key={movie.id} movie={movie} onPlay={onPlay} onDetails={onDetails} index={i} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        ) : results.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <Search className="mb-4 size-10 text-neutral-700" />
            <h3 className="mb-1 text-[1.25rem] font-medium text-white">{t("search.noTitle")}</h3>
            <p className="max-w-[24rem] text-[1rem] text-neutral-500">{t("search.noDescription", { query })}</p>
          </div>
        ) : (
          <>
            <p className="mb-4 text-[1rem] text-neutral-500">
              {t("search.resultsFor", {
                count: results.length,
                suffix: results.length !== 1 && lang !== "hi" && lang !== "zh" ? "s" : "",
                query,
              })}
            </p>
            <div className="grid grid-cols-4 gap-x-6 gap-y-7">
              {results.map((movie, i) => (
                <MovieCard key={movie.id} movie={movie} onPlay={onPlay} onDetails={onDetails} index={i} />
              ))}
            </div>
          </>
        )}
      </main>
    </div>
  )
}
