// What the pause screen (PauseScreen) says about a title beyond what the player already has:
// who is in it and who made it. Usually here since the page opened; asked for on pausing if
// not, so that it's all there by the time the screen comes in.
import { stillUrl, tmdbMediaType, type Movie } from "@/lib/data"
import { fetchCreativeCredits, IMG_URL, type TMDbCreativeCredits } from "@/lib/tmdb"
import type { Lang } from "@/i18n/translations"

export const PAUSE_FACES = 5

export const pauseFace = (path: string) => `${IMG_URL}/w185${path}`

/** The faces first: a list of names helps nobody wondering who that is. */
export const pauseCast = (credits: TMDbCreativeCredits | null) =>
  (credits?.cast ?? []).filter((actor) => actor.profile_path).slice(0, PAUSE_FACES)

/** Narrower than this the cast has no room beside the title. */
const SIDE_MIN_WIDTH = 600
/** Lower than this (the player inside a phone's page) only the essentials fit. */
const SMALL_MAX_HEIGHT = 300

/** "side": the cast and the next episode beside it. "small": the essentials. "tall": one column. */
export function pauseLayout({ width, height }: { width: number; height: number }): "side" | "small" | "tall" {
  if (width <= height * 1.15) return "tall"
  return width >= SIDE_MIN_WIDTH && height >= SMALL_MAX_HEIGHT ? "side" : "small"
}

/** `pictures`: only where they'll be shown (a phone upright, on its own data, has no room). */
export async function preparePause(media: Movie, next: Movie | null, lang: Lang, pictures: boolean): Promise<void> {
  const still = pictures && stillUrl(next?.stillPath ?? null, "w300")
  if (still) new Image().src = still
  if (!(media.tmdbId > 0)) return
  const credits = await fetchCreativeCredits(media.tmdbId, tmdbMediaType(media), lang)
  if (pictures) for (const actor of pauseCast(credits)) new Image().src = pauseFace(actor.profile_path!)
}
