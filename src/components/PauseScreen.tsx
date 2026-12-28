"use client"

// What the player shows when it has been paused for a while: the whole screen, over the
// frozen frame — what this is, where one is in it, who is on it and what comes next.
// Everything is measured in hundredths of the player (--u), and what is read grows until it
// has filled it (fill): a television, a phone or the player within its page alike.
// global.css (.pause-screen) has the sizes.
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Pause, Star } from "lucide-react"

import { useI18n } from "@/i18n/I18nProvider"
import { backdropUrl, stillUrl, tmdbMediaType, type Movie } from "@/lib/data"
import { pauseCast, pauseFace, pauseLayout } from "@/lib/pause-info"
import { fetchCreativeCredits, recallCreativeCredits, type TMDbCreativeCredits } from "@/lib/tmdb"

/** As long as .pause-screen takes to leave (global.css). */
const LEAVE_MS = 240

/** The title, in hundredths of the player: what it has at least, and at most. */
const TITLE = { side: [12.5, 30], small: [12, 34], tall: [8, 17] } as const
/** How much the rest may grow over its size in global.css. */
const TEXT_MAX = 1.35

/** The largest between two sizes that passes (the smallest if none does). */
function largest(from: number, to: number, passes: (size: number) => boolean): number {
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

/** Text as large as the room there is: first what is read, then the title takes the rest. */
function fill(screen: HTMLElement, unit: number, layout: ReturnType<typeof pauseLayout>) {
  const body = screen.querySelector<HTMLElement>(".pause-body")!
  const title = screen.querySelector<HTMLElement>(".pause-title")!
  const synopsis = screen.querySelector<HTMLElement>(".pause-synopsis")
  const cutOff = (text: HTMLElement) => text.scrollHeight > text.clientHeight + parseFloat(getComputedStyle(text).fontSize) / 2
  // (What overflows a grid runs over its padding first, and scrollHeight doesn't say.)
  const last = body.lastElementChild as HTMLElement
  const bottom = body.clientHeight - parseFloat(getComputedStyle(body).paddingBottom) + 1
  const fits = () => last.offsetTop + last.offsetHeight <= bottom && title.scrollWidth <= title.clientWidth + 1 && !cutOff(title)
  const setTitle = (size: number) => screen.style.setProperty("--title", `${size * unit}px`)
  const setText = (scale: number) => screen.style.setProperty("--k", String(scale))
  const [least, most] = TITLE[layout]

  setText(1)
  setTitle(least)
  // A very long title, or a very long word.
  const base = fits() ? least : largest(least / 2, least, (size) => { setTitle(size); return fits() })
  // Whole, the synopsis is worth more than large; if it can't be, at least it's large.
  const whole = () => fits() && !(synopsis && cutOff(synopsis))
  largest(1, TEXT_MAX, (scale) => { setText(scale); return whole() })
  if (!whole()) largest(0.7, 1.15, (scale) => { setText(scale); return fits() })
  largest(base, most, (size) => { setTitle(size); return fits() })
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

/** When it would end if it went on now: it moves as long as it's paused. */
function EndsAt({ seconds }: { seconds: number }) {
  const { lang, t } = useI18n()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000)
    return () => window.clearInterval(timer)
  }, [])
  const time = new Date(now + seconds * 1000).toLocaleTimeString(lang, { hour: "numeric", minute: "2-digit" })
  return <span>{t("player.endsAt", { time })}</span>
}

export interface PauseScreenProps {
  open: boolean
  media: Movie
  title: string
  nextEpisode: Movie | null
  time: number
  duration: number
  rate: number
  formatTime: (seconds: number) => string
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

function Screen({ open, media, title, nextEpisode, time, duration, rate, formatTime, size, inPage, onTap }: PauseScreenProps) {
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

  const timed = duration > 0
  const screenRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (screenRef.current) fill(screenRef.current, unit, layout)
  }, [unit, layout, inPage, title, synopsis, madeBy, cast.length, timed, t])

  const left = Math.max(0, duration - time)
  const minutes = Math.max(1, Math.ceil(left / 60))
  const leftLabel = minutes < 60 ? String(minutes) : `${Math.floor(minutes / 60)} h ${minutes % 60}`

  return (
    <div
      ref={screenRef}
      data-player-pause-card
      data-player-surface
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

        {timed && (
          <div className="pause-time">
            <div className="pause-clock">
              <p>
                <Pause className="fill-current" aria-label={t("player.paused")} />
                <strong>{formatTime(time)}</strong>
                <span>/ {formatTime(duration)}</span>
              </p>
              <p>
                <strong>{t("player.timeLeft", { minutes: leftLabel })}</strong>
                <EndsAt seconds={left / (rate || 1)} />
              </p>
            </div>
            <div className="pause-line">
              <div style={{ width: `${Math.min(100, (time / duration) * 100)}%` }} />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
