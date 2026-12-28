import { useMemo, useState } from "react"
import { Check, ListVideo, Play, RotateCcw } from "lucide-react"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { backdropUrl, posterUrl, type Movie } from "@/lib/data"
import { useI18n } from "@/i18n/I18nProvider"
import { cn } from "@/lib/utils"
import { useWatchState } from "@/lib/use-watch-state"
import { aimedAt } from "@/lib/video-ahead"

// A single "next episode" / "previous episode" row: a wide thumbnail with a
// duration/status badge, the episode title, and a hover overlay icon.
function EpisodeFeatureRow({
  episode,
  label,
  badge,
  icon,
  onClick,
  current = false,
  currentLabel,
}: {
  episode: Movie
  label: string
  badge: string | null
  icon: "play" | "watched"
  onClick: () => void
  current?: boolean
  currentLabel?: string
}) {
  const { t } = useI18n()
  const watch = useWatchState(episode.id)
  const image =
    posterUrl(episode.posterPath, "w185") ||
    backdropUrl(episode.backdropPath, "w780")
  const synopsis = episode.episodeSynopsis || episode.description || ""
  return (
    <button
      data-player-episode={episode.id}
      aria-current={current ? "true" : undefined}
      onPointerEnter={() => current || aimedAt(episode.trailerUrl)}
      onFocus={() => current || aimedAt(episode.trailerUrl)}
      onClick={onClick}
      className={cn(
        "group flex h-24 w-full cursor-pointer items-center gap-3 rounded-lg p-1.5 text-left transition-colors hover:bg-white/[0.05]",
        current && "bg-white/[0.08]"
      )}
    >
      <div className="relative h-16 w-28 shrink-0 overflow-hidden rounded-md bg-neutral-800">
        {image && (
          <img
            src={image}
            alt=""
            loading="lazy"
            className="h-full w-full object-cover"
          />
        )}
        {!current && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/25 opacity-0 transition-opacity group-hover:opacity-100">
            {icon === "play" ? (
              <Play className="size-5 fill-white text-white" />
            ) : (
              <RotateCcw className="size-5 text-white" />
            )}
          </div>
        )}
        {watch.watched && (
          <span
            data-episode-watched
            className="absolute top-1 left-1 inline-flex items-center gap-1 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-white"
          >
            <Check className="size-3" />
            {t("player.watched")}
          </span>
        )}
        {badge && (
          <span className="absolute right-1 bottom-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
            {badge}
          </span>
        )}
      </div>
      <div className="max-h-full min-w-0 flex-1 overflow-hidden">
        <div className="flex items-start gap-2">
          <p className="line-clamp-2 min-w-0 flex-1 text-sm font-semibold text-white">
            {label}
          </p>
          {current && (
            <span
              data-current-episode-badge
              className="mt-0.5 shrink-0 rounded bg-white px-1.5 py-0.5 text-[9px] font-bold whitespace-nowrap text-black uppercase"
            >
              {currentLabel}
            </span>
          )}
        </div>
        {synopsis && (
          <p className="mt-1 line-clamp-2 text-xs leading-4 text-white/50">
            {synopsis}
          </p>
        )}
      </div>
    </button>
  )
}

interface PlayerEpisodeListProps {
  movie: Movie
  episodes: Movie[]
  onPlayMovie?: (episode: Movie) => void
  container?: HTMLElement | null
}

// One layout for the local browser sidebar and the player's episode sidebar.
export default function PlayerEpisodeList({
  movie,
  episodes: sortedEpisodes,
  onPlayMovie,
  container,
}: PlayerEpisodeListProps) {
  const { t } = useI18n()
  const currentSeasonEpisodes = sortedEpisodes.filter(
    (episode) => (episode.seasonNumber || 1) === (movie.seasonNumber || 1)
  )
  const index = currentSeasonEpisodes.findIndex(
    (episode) => episode.id === movie.id
  )
  const previousEpisode = index > 0 ? currentSeasonEpisodes[index - 1] : null
  const nextEpisode = index >= 0 ? currentSeasonEpisodes[index + 1] : null
  const featured: {
    kind: "previous" | "current" | "next"
    episode: Movie
    heading: string
  }[] = [
    ...(previousEpisode
      ? [
          {
            kind: "previous" as const,
            episode: previousEpisode,
            heading: t("player.previous"),
          },
        ]
      : []),
    { kind: "current", episode: movie, heading: t("player.currentEpisode") },
    ...(nextEpisode
      ? [
          {
            kind: "next" as const,
            episode: nextEpisode,
            heading: t("player.next"),
          },
        ]
      : []),
  ]
  const featuredIds = new Set(featured.map((item) => item.episode.id))
  const hasMoreEpisodes = sortedEpisodes.some(
    (episode) => !featuredIds.has(episode.id)
  )
  // Every season present across this playthrough's episodes — drives the season
  // picker in the expanded episode list, and whether the next/previous rows need
  // to spell out a season number (a plain "E1" is ambiguous once there's more
  // than one season).
  const seasonNumbers = useMemo(
    () =>
      [
        ...new Set(sortedEpisodes.map((episode) => episode.seasonNumber || 1)),
      ].sort((a, b) => a - b),
    [sortedEpisodes]
  )
  const hasMultipleSeasons = seasonNumbers.length > 1

  const episodeLabel = (episode: Movie) => {
    const episodePart = episode.episodeNumber ? `E${episode.episodeNumber}` : ""
    const prefix =
      hasMultipleSeasons && episode.seasonNumber
        ? `T${episode.seasonNumber} · ${episodePart}`
        : episodePart
    const name = episode.episodeTitle || episode.title
    return prefix ? `${prefix} – ${name}` : name
  }

  // The full episode list, expanded, is collapsed behind "show more episodes" and
  // grouped by season. Both reset whenever the episode being watched changes
  // (PlayerPage stays mounted across episode switches) — adjusted during render,
  // React's documented pattern for resetting state on a prop change, rather than
  // in an effect (which would cost an extra cascading render).
  const [episodesExpanded, setEpisodesExpanded] = useState(false)
  const [seasonOverride, setSeasonOverride] = useState<number | null>(null)
  const [resetForId, setResetForId] = useState(movie.id)
  if (movie.id !== resetForId) {
    setResetForId(movie.id)
    setEpisodesExpanded(false)
    setSeasonOverride(null)
  }
  const activeSeason =
    seasonOverride ?? movie.seasonNumber ?? seasonNumbers[0] ?? 1
  const activeSeasonEpisodes = sortedEpisodes.filter(
    (episode) =>
      (episode.seasonNumber || 1) === activeSeason &&
      !featuredIds.has(episode.id)
  )

  return (
    <div data-player-episode-list className="min-w-0 self-start">
      {featured.map(({ kind, episode, heading }) => (
        <section key={kind} data-player-episode-feature={kind} className="mt-3">
          {kind !== "current" && (
            <h3 className="mb-2 flex h-5 items-center text-[11px] font-semibold tracking-wide text-white/40 uppercase">
              {heading}
            </h3>
          )}
          <EpisodeFeatureRow
            episode={episode}
            label={episodeLabel(episode)}
            badge={
              episode.duration && episode.duration !== "-"
                ? episode.duration
                : null
            }
            icon={kind === "previous" ? "watched" : "play"}
            current={kind === "current"}
            currentLabel={kind === "current" ? heading : undefined}
            onClick={() => onPlayMovie?.(episode)}
          />
        </section>
      ))}

      {hasMoreEpisodes && (
        <button
          onClick={() => setEpisodesExpanded((value) => !value)}
          className="mt-4 flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-white/15 py-2.5 text-xs font-semibold tracking-wide text-white/75 uppercase transition-colors hover:bg-white/[0.05] hover:text-white"
        >
          <ListVideo className="size-4" />
          {episodesExpanded
            ? t("player.showLessEpisodes")
            : t("player.showMoreEpisodes")}
        </button>
      )}

      {hasMoreEpisodes && (
        <div
          className="collapsible-rows"
          data-open={episodesExpanded ? "true" : "false"}
          inert={!episodesExpanded}
          aria-hidden={!episodesExpanded}
        >
          <div className="collapsible-rows-inner">
            <div className="mt-4 border-t border-white/10 pt-4">
              {hasMultipleSeasons && (
                <Select
                  value={String(activeSeason)}
                  onValueChange={(value) => setSeasonOverride(Number(value))}
                >
                  <SelectTrigger
                    role="combobox"
                    aria-label={t("common.season")}
                    className="w-full border-white/15 bg-white/[0.03] text-sm text-white"
                  >
                    <SelectValue>
                      {t("common.season")} {activeSeason}
                    </SelectValue>
                  </SelectTrigger>

                  <SelectContent
                    container={container}
                    className="border-neutral-800 bg-neutral-950 text-neutral-300"
                  >
                    {seasonNumbers.map((season) => (
                      <SelectItem
                        key={season}
                        value={String(season)}
                        className="text-sm focus:bg-neutral-800 focus:text-white"
                      >
                        {t("common.season")} {season}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}

              <div className="mt-3 max-h-[420px] space-y-1 overflow-y-auto pr-1">
                {activeSeasonEpisodes.map((episode) => (
                  <EpisodeFeatureRow
                    key={episode.id}
                    episode={episode}
                    label={episodeLabel(episode)}
                    badge={
                      episode.duration && episode.duration !== "-"
                        ? episode.duration
                        : null
                    }
                    icon="play"
            onClick={() => onPlayMovie?.(episode)}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
