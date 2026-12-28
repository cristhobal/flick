"use client"

// What the player shows when it has been paused for a while, over the frozen frame: what
// this is, who is on it and what comes next. It takes the whole player, whatever its size,
// but leaves the picture its place: large enough to read from afar, no larger.
// global.css (.pause-screen) has the sizes; fit() sees that everything is inside.
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Star } from "lucide-react"

import { useI18n } from "@/i18n/I18nProvider"
import { backdropUrl, stillUrl, tmdbMediaType, type Movie } from "@/lib/data"
import { pauseCast, pauseFace, pauseLayout } from "@/lib/pause-info"
import { fetchCreativeCredits, recallCreativeCredits, type TMDbCreativeCredits } from "@/lib/tmdb"

/** As long as .pause-screen takes to leave (global.css). */
const LEAVE_MS = 240

/** The title, in times the text around it: on one line, or smaller on several. */
const ONE_LINE = [2.5, 4] as const
const SEVERAL_LINES = [1.6, 3] as const

/** The largest between two sizes that passes (the smallest if none does). */
function largest([from, to]: readonly [number, number], passes: (size: number) => boolean): number {
  if (passes(to)) return to
  let low = from
  let high = to
  for (let step = 0; step < 6; step++) {
    const middle = (low + high) / 2
    if (passes(middle)) low = middle
    else high = middle
  }
  passes(low)
  return low
}

/** The title as large as it may be, and everything inside: long texts make it all smaller. */
function fit(screen: HTMLElement) {
  const body = screen.querySelector<HTMLElement>(".pause-body")!
  const title = screen.querySelector<HTMLElement>(".pause-title")!
  const parts = [...body.children] as HTMLElement[]
  const bottom = body.clientHeight - parseFloat(getComputedStyle(body).paddingBottom) + 1
  const letter = () => parseFloat(getComputedStyle(title).fontSize)
  // (What overflows a grid runs over its padding first, and scrollHeight doesn't say.)
  const fits = () =>
    parts.every((part) => part.offsetTop + part.offsetHeight <= bottom) &&
    title.scrollWidth <= title.clientWidth + 1 && title.scrollHeight <= title.clientHeight + letter() / 2
  const oneLine = () => title.clientHeight < letter() * 1.7
  const setTitle = (size: number) => screen.style.setProperty("--title", String(size))
  const setText = (scale: number) => screen.style.setProperty("--k", String(scale))

  setText(1)
  largest(ONE_LINE, (size) => { setTitle(size); return fits() && oneLine() })
  if (!oneLine() || !fits()) largest(SEVERAL_LINES, (size) => { setTitle(size); return fits() })
  if (!fits()) largest([0.6, 1], (scale) => { setText(scale); return fits() })
}

function useCredits(media: Movie, open: boolean): TMDbCreativeCredits | null {
  const { lang } = useI18n()
  const type = tmdbMediaType(media)
  const [asked, setAsked] = useState<TMDbCreativeCredits | null>(null)
  const known = media.tmdbId > 0 ? recallCreativeCredits(media.tmdbId, type, lang) : null
  useEffect(() => {
    if (!open || known || !(media.tmdbId > 0)) return
    let gone = false
    void fetchCreativeCredits(media.tmdbId, type, lang).then((credits) => !gone && setAsked(credits))
    return () => { gone = true }
  }, [open, known, media.tmdbId, type, lang])
  return known ?? asked
}

/** TMDB marks who only lends their voice, in English: "Akaza (voice)". */
const roleOf = (character: string) => character?.replace(/\s*\((voice|uncredited)\)/gi, "").trim()

export interface PauseScreenProps {
  open: boolean
  media: Movie
  title: string
  nextEpisode: Movie | null
  size: { width: number; height: number }
  /** Within the page, not on the whole screen: the page's back button is on its corner. */
  inPage: boolean
  onTap: (x: number) => void
}

export default function PauseScreen(props: PauseScreenProps) {
  const { open } = props
  const [here, setHere] = useState(open)
  if (open && !here) setHere(true)
  useEffect(() => {
    if (open) return
    const timer = window.setTimeout(() => setHere(false), LEAVE_MS)
    return () => window.clearTimeout(timer)
  }, [open])
  return here ? <Screen {...props} /> : null
}

function Screen({ open, media, title, nextEpisode, size, inPage, onTap }: PauseScreenProps) {
  const { t } = useI18n()
  const credits = useCredits(media, open)

  const layout = pauseLayout(size)
  const side = layout === "side"
  const small = layout === "small"
  const unit = layout === "tall" ? Math.min(size.width / 62, size.height / 100) : Math.min(size.height / 100, size.width / 170)

  /** The season goes without saying for the next one of the same. */
  const numberOf = ({ seasonNumber, episodeNumber = 0 }: Movie, saidSeason?: number) =>
    seasonNumber && seasonNumber !== saidSeason ? t("player.seasonEpisode", { season: seasonNumber, episode: episodeNumber }) : t("player.episode", { episode: episodeNumber })
  /** Its name, if it has one: many are only called "Episode 1", in one language or another. */
  const nameOf = ({ episodeTitle = "", episodeNumber = 0 }: Movie) =>
    !episodeTitle || new RegExp(`^\\D{0,12}0*${episodeNumber}\\D{0,2}$`).test(episodeTitle.trim()) ? null : episodeTitle
  const synopsis = media.episodeSynopsis || media.description || media.longDescription || ""
  const facts = [media.year > 0 && media.year, media.duration !== "-" && media.duration, media.quality].filter(Boolean)
  const directors = tmdbMediaType(media) === "movie"
    ? (credits?.crew ?? []).filter((person) => person.job === "Director").map((person) => person.name)
    : (credits?.detail?.created_by ?? []).map((person) => person.name)
  const madeBy = [...new Set(directors)].slice(0, 2).join(", ")
  const cast = pauseCast(credits).slice(0, nextEpisode ? 3 : undefined)
  const nextImage = nextEpisode && (stillUrl(nextEpisode.stillPath ?? null, "w300") ?? backdropUrl(nextEpisode.backdropPath, "w300"))

  const screenRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (screenRef.current) fit(screenRef.current)
  }, [unit, layout, inPage, title, synopsis, madeBy, cast.length, t])

  return (
    <div
      ref={screenRef}
      data-player-pause-card
      data-player-surface
      aria-label={t("player.paused")}
      data-state={open ? "open" : "leaving"}
      data-in-page={inPage || undefined}
      data-layout={layout}
      className="pause-screen"
      style={{ "--u": `${unit}px` } as React.CSSProperties}
      onClick={(event) => onTap(event.clientX)}
    >
      <div className="pause-body">
        <div className="pause-head">
          <h2 className="pause-title">{title}</h2>
          {Boolean(media.episodeNumber) && (
            <p className="pause-episode">
              <strong>{nameOf(media) ?? numberOf(media)}</strong>
              {nameOf(media) && <span>{numberOf(media)}</span>}
            </p>
          )}
          <div className="pause-facts">
            {media.rating > 0 && (
              <span className="pause-rating">
                <Star className="fill-current" />
                {media.rating.toFixed(1)}
              </span>
            )}
            {facts.map((fact) => <span key={String(fact)}>{fact}</span>)}
            {media.contentRating && <span className="pause-age">{media.contentRating}</span>}
            {media.genre && !small && <span className="pause-genre">{media.genre}</span>}
          </div>
        </div>

        {!small && (synopsis || madeBy) && (
          <div className="pause-story">
            {synopsis && <p className="pause-synopsis">{synopsis}</p>}
            {madeBy && (
              <p className="pause-made">
                {t(tmdbMediaType(media) === "movie" ? "player.directedBy" : "player.createdBy", { name: madeBy })}
              </p>
            )}
          </div>
        )}

        {side && (nextEpisode || cast.length > 0) && (
          <div className="pause-side">
            {nextEpisode && (
              <section>
                <h3>{t("player.nextEpisode")}</h3>
                <div className="pause-next">
                  {nextImage && <img src={nextImage} alt="" />}
                  <p>
                    <strong>{nameOf(nextEpisode) ?? numberOf(nextEpisode, media.seasonNumber)}</strong>
                    {nameOf(nextEpisode) && <span>{numberOf(nextEpisode, media.seasonNumber)}</span>}
                  </p>
                </div>
              </section>
            )}
            {cast.length > 0 && (
              <section>
                <h3>{t("player.cast")}</h3>
                <ul className="pause-cast">
                  {cast.map((actor) => (
                    <li key={actor.id}>
                      <img src={pauseFace(actor.profile_path!)} alt="" />
                      <p>
                        <strong>{actor.name}</strong>
                        {roleOf(actor.character) && <span>{roleOf(actor.character)}</span>}
                      </p>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}

      </div>
    </div>
  )
}
