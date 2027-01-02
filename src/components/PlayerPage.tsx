import { useMemo, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import LocalVideoPlayer from "@/components/LocalVideoPlayer"
import { PlayerFacts, PlayerRows } from "@/components/PlayerDetails"
import PlayerEpisodeList from "@/components/PlayerEpisodeList"
import type { Movie } from "@/lib/data"
import { backdropUrl, posterUrl } from "@/lib/data"
import { isTV } from "@/lib/tv"
import { useI18n } from "@/i18n/I18nProvider"
import { ChevronLeft, Play } from "lucide-react"

// A phone upright: on its side the player takes the whole screen.
const PHONE_QUERY = "(max-width: 639.98px) and (pointer: coarse)"
function subscribePhone(onChange: () => void) {
  const query = window.matchMedia(PHONE_QUERY)
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}
const onPhone = () => !isTV() && window.matchMedia(PHONE_QUERY).matches

export default function PlayerPage({
  movie,
  episodes,
  seriesId,
  related,
  onBack,
  onPlayMovie,
  onMovieClick,
  onActorClick,
}: PlayerPageProps) {
  const { t } = useI18n()
  const phone = useSyncExternalStore(subscribePhone, onPhone, () => false)
  const title = movie.seriesTitle || movie.title
  const image = backdropUrl(movie.backdropPath) || posterUrl(movie.posterPath)
  const trailerUrl = movie.trailerUrl || ""
  const isLocalVideo = trailerUrl.startsWith("/api/local-video/")

  // Ordered episode list for this playthrough — drives both the "up next" side
  // panel (any series/anime) and the local player's autoplay-on-end card (local
  // playback only, see nextEpisode below).
  const sortedEpisodes = useMemo(() => {
    if (movie.type !== "series" && movie.type !== "anime") return []
    if (!episodes || episodes.length === 0) return []
    return [...episodes].sort((a, b) => {
      const seasonDiff = (a.seasonNumber || 0) - (b.seasonNumber || 0)
      if (seasonDiff !== 0) return seasonDiff
      return (a.episodeNumber || 0) - (b.episodeNumber || 0)
    })
  }, [movie.type, episodes])

  const currentEpisodeIndex = useMemo(
    () => sortedEpisodes.findIndex((episode) => episode.id === movie.id),
    [sortedEpisodes, movie.id]
  )
  const previousEpisode = currentEpisodeIndex > 0 ? sortedEpisodes[currentEpisodeIndex - 1] : null
  const upcomingEpisodes = useMemo(
    () => (currentEpisodeIndex !== -1 ? sortedEpisodes.slice(currentEpisodeIndex + 1) : []),
    [sortedEpisodes, currentEpisodeIndex]
  )
  const featuredNextEpisode = upcomingEpisodes[0] || null

  // Next episode in the closing seconds / on end — only meaningful for a real local
  // playthrough of a series/anime, never for the TMDB trailer iframe path.
  const nextEpisode = isLocalVideo && featuredNextEpisode?.trailerUrl ? featuredNextEpisode : null
  // Same rule for the one before — the player's fullscreen previous button.
  const playablePreviousEpisode = isLocalVideo && previousEpisode?.trailerUrl ? previousEpisode : null

  return (
    <div className="relative min-h-screen bg-black text-white">
      {/* Section backdrop — the title's artwork, blurred and dimmed, behind the
          player and the info below it, fading to black (like the detail hero)
          instead of a flat black page. */}
      {image && (
        <div data-player-backdrop className="pointer-events-none absolute inset-x-0 top-0 z-0 h-[min(95svh,960px)] overflow-hidden">
          <img src={image} alt="" aria-hidden className="h-full w-full scale-110 object-cover opacity-70 blur-xl" />
          <div className="absolute inset-0 bg-gradient-to-b from-black/25 via-black/45 to-black" />
        </div>
      )}

      {/* Video player — 16:9 ratio with safe bounds */}
      {/* Lifted above the navbar while the player is in its viewport-filling
          "pseudo" fullscreen (phones without the Fullscreen API) — its z-10 would
          otherwise trap the fixed player under page chrome.
          data-fullscreen-host: what the player puts in fullscreen. Not the player's
          own element — that one is replaced on every episode (key={trailerUrl}), and
          removing the fullscreen element drops the browser out of fullscreen. This
          one stays mounted, so moving to the next episode stays in fullscreen.
          On a phone it stays at the top while what is under it is read. */}
      <div data-fullscreen-host className="relative top-0 z-10 pointer-coarse:max-sm:z-20 pointer-coarse:max-sm:not-has-[[data-cast-collapsed]]:sticky h-[clamp(220px,56.25vw,80svh)] w-full bg-black has-[[data-pseudo-fullscreen]]:z-[200] has-[[data-cast-collapsed]]:h-14 has-[[data-cast-collapsed]]:bg-transparent">
        <div className="absolute inset-0">
          {trailerUrl && isLocalVideo ? (
            <LocalVideoPlayer
              key={trailerUrl}
              src={trailerUrl}
              title={title}
              media={movie}
              episodes={sortedEpisodes}
              nextEpisode={nextEpisode}
              previousEpisode={playablePreviousEpisode}
              onPlayNext={onPlayMovie}
              contentId={movie.id}
              seriesId={movie.episodeNumber ? seriesId : undefined}
              prefsKey={(movie.episodeNumber && seriesId) ? seriesId : movie.id}
            />
          ) : trailerUrl ? (
            <iframe
              key={trailerUrl}
              src={trailerUrl}
              title={title}
              className="h-full w-full"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              allowFullScreen
            />
          ) : (
            <div className="relative flex h-full items-center justify-center overflow-hidden">
              {image && (
                <img
                  src={image}
                  alt={title}
                  className="absolute inset-0 h-full w-full object-cover opacity-35 blur-sm"
                />
              )}
              <div className="relative z-10 max-w-sm px-4 text-center sm:max-w-xl sm:px-6">
                <Play className="mx-auto mb-4 size-10 text-white/80 sm:size-12" />
                <h1 className="text-balance text-xl font-bold sm:text-3xl">{title}</h1>
                <p className="mt-3 text-sm text-white/70">{t("common.noAvailable")}</p>
              </div>
            </div>
          )}
        </div>

        <Button
          variant="ghost"
          size="sm"
          className="absolute left-3 top-3 z-20 bg-black/45 text-white hover:bg-black/70 hover:text-white sm:left-4 sm:top-4 in-[:fullscreen]:hidden"
          onClick={onBack}
        >
          <ChevronLeft className="size-4" />
        </Button>
      </div>

      <div className="content-container relative z-10 py-6 sm:py-8">
        <div className={sortedEpisodes.length > 0 ? "grid gap-8 lg:grid-cols-[minmax(0,1fr)_360px]" : undefined}>
          <div className="min-w-0">
            {/* Movies (no episode panel) get the full content width; series/anime
                keep this column capped so it doesn't crowd the episode panel. */}
            <div className={sortedEpisodes.length > 0 ? "max-w-3xl" : undefined}>
              {movie.episodeNumber ? (
                <p className="text-xs font-medium uppercase tracking-[0.2em] text-white/45 sm:text-sm">{title}</p>
              ) : !isLocalVideo && (
                <p className="text-xs font-medium uppercase tracking-[0.2em] text-white/45 sm:text-sm">{t("player.trailer")}</p>
              )}
              <h1 className="mt-2 text-2xl font-bold sm:text-3xl md:text-4xl">
                {movie.episodeNumber
                  ? `E ${movie.episodeNumber} - ${movie.episodeTitle || movie.title}`
                  : title}
              </h1>
              {phone ? <PlayerFacts movie={movie} title={title} /> : (movie.episodeSynopsis || movie.description) && (
                <p className="mt-3 text-sm leading-6 text-white/70 sm:mt-4 md:text-base">
                  {movie.episodeSynopsis || movie.description}
                </p>
              )}
            </div>
          </div>

          {sortedEpisodes.length > 0 && (
            <aside className="min-w-0 self-start">
              <PlayerEpisodeList movie={movie} episodes={sortedEpisodes} onPlayMovie={onPlayMovie} />
            </aside>
          )}
        </div>
      </div>

      {phone && (
        <div className="relative z-10">
          <PlayerRows movie={movie} related={related} onPlay={onPlayMovie} onMovieClick={onMovieClick} onActorClick={onActorClick} />
        </div>
      )}
    </div>
  )
}

interface PlayerPageProps {
  movie: Movie
  episodes: Movie[]
  seriesId?: string
  related: Movie[]
  onBack: () => void
  onPlayMovie: (movie: Movie) => void
  onMovieClick: (movie: Movie) => void
  onActorClick?: (id: number, name: string) => void
}
