// What a title's page says about it (MovieDetailPage), and the player's under the film
// (PlayerDetails): worked out here, so that both say the same.
import { useEffect, useState } from "react"
import { Building2, Clapperboard, UserRound } from "lucide-react"

import { useI18n } from "@/i18n/I18nProvider"
import { tmdbMediaType, type Movie } from "@/lib/data"
import {
  fetchCreativeCredits,
  recallCreativeCredits,
  type TMDbCast,
  type TMDbCreativeCredits,
} from "@/lib/tmdb"

export function runtimeStr(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return "-"
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h <= 0) return `${m}m`
  if (m <= 0) return `${h}h`
  return `${h}h ${m}m`
}

// The cast shown: whoever has a photo. The same list for the same credits.
const castShown = new WeakMap<TMDbCreativeCredits, TMDbCast[]>()
const NO_CAST: TMDbCast[] = []
export function castOf(credits: TMDbCreativeCredits | null): TMDbCast[] {
  if (!credits) return NO_CAST
  let cast = castShown.get(credits)
  if (!cast) castShown.set(credits, (cast = credits.cast.filter((actor) => Boolean(actor.profile_path))))
  return cast
}

/** A title's credits: those already here at once, or as soon as they come. */
export function useCredits(media: Movie, wanted = true): TMDbCreativeCredits | null {
  const { lang } = useI18n()
  const type = tmdbMediaType(media)
  const [asked, setAsked] = useState<TMDbCreativeCredits | null>(null)
  const known = media.tmdbId > 0 ? recallCreativeCredits(media.tmdbId, type, lang) : null
  useEffect(() => {
    if (!wanted || known || !(media.tmdbId > 0)) return
    let gone = false
    void fetchCreativeCredits(media.tmdbId, type, lang).then((credits) => !gone && setAsked(credits))
    return () => { gone = true }
  }, [wanted, known, media.tmdbId, type, lang])
  return known ?? asked
}

/**
 * Title in the original language, when it actually differs (e.g. "Creed" under
 * "Creed. Corazón de campeón").
 */
export function originalTitleOf(movie: Movie, title: string, credits: TMDbCreativeCredits | null): string | null {
  const original = credits?.detail?.original_title || credits?.detail?.original_name || movie.originalTitle || ""
  return original && original.trim() !== title.trim() ? original : null
}

/** How long it is, or null if nobody knows. */
export function durationOf(movie: Movie, credits: TMDbCreativeCredits | null): string | null {
  if (movie.duration && movie.duration !== "-") return movie.duration
  const runtime = runtimeStr(
    credits?.detail?.runtime
      || credits?.detail?.episode_run_time?.find((minutes) => minutes > 0)
      || credits?.detail?.last_episode_to_air?.runtime
  )
  return runtime !== "-" ? runtime : null
}

export interface CreditCard {
  key: string
  title: string
  icon: typeof UserRound
  items: string[]
  badgeClassName: string
}

/** Who made it: direction, creators and studios, two of each at most. */
export function creditCardsOf(
  credits: TMDbCreativeCredits | null,
  type: Movie["type"],
  t: ReturnType<typeof useI18n>["t"]
): CreditCard[] {
  if (!credits) return []

  const uniqueNames = (items: string[]) => [...new Set(items.filter(Boolean))].slice(0, 2)
  const directors = uniqueNames(
    credits.crew
      .filter((person) =>
        ["Director", "Series Director", "Episode Director", "Co-Director"].includes(person.job)
      )
      .map((person) => person.name)
  )
  const creators = uniqueNames([
    ...(credits.detail?.created_by || []).map((person) => person.name),
    ...credits.crew
      .filter((person) =>
        ["Creator", "Original Creator", "Story", "Screenplay", "Writer"].includes(person.job)
      )
      .map((person) => person.name),
  ])
  const studios = uniqueNames([
    ...(credits.detail?.production_companies || []).map((company) => company.name),
    ...(credits.detail?.networks || []).map((network) => network.name),
  ])

  const cards: CreditCard[] = [
    {
      key: "directors",
      title: type === "movie" ? t("details.directors") : t("details.direction"),
      icon: UserRound,
      items: directors,
      badgeClassName: "bg-white/10 text-white",
    },
    {
      key: "creators",
      title: t("details.creators"),
      icon: Clapperboard,
      items: creators,
      badgeClassName: "bg-neutral-800 text-neutral-200",
    },
    {
      key: "studios",
      title: type === "anime" ? t("details.animationStudios") : t("details.studios"),
      icon: Building2,
      items: studios,
      badgeClassName: "bg-neutral-800 text-neutral-200",
    },
  ]
  return cards.filter((card) => card.items.length > 0)
}
