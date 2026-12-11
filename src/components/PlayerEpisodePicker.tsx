import { useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { ListVideo, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import PlayerEpisodeList from "@/components/PlayerEpisodeList"
import { useI18n } from "@/i18n/I18nProvider"
import type { Movie } from "@/lib/data"
import { focusElement } from "@/lib/tv"

interface PlayerEpisodePickerProps {
  episodes: Movie[]
  current: Movie
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (episode: Movie) => void
  container?: HTMLElement | null
}

export default function PlayerEpisodePicker({
  episodes,
  current,
  open,
  onOpenChange,
  onSelect,
  container,
}: PlayerEpisodePickerProps) {
  const { t } = useI18n()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!open) return
    const trigger = triggerRef.current
    const panel = panelRef.current
    const focusCurrent = () => {
      // Let the panel paint its entrance before focus scrolling forces layout.
      if (panel?.contains(document.activeElement)) return
      const current =
        panelRef.current?.querySelector<HTMLElement>('[aria-current="true"]') ??
        panelRef.current?.querySelector<HTMLElement>(
          "[data-player-episode-list] button"
        )
      if (current) focusElement(current)
    }
    const onEntered = (event: TransitionEvent) => {
      if (event.target === panel && event.propertyName === "transform") focusCurrent()
    }
    panel?.addEventListener("transitionend", onEntered)
    const focusTimer = window.setTimeout(focusCurrent, 320)
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      onOpenChange(false)
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.clearTimeout(focusTimer)
      panel?.removeEventListener("transitionend", onEntered)
      window.removeEventListener("keydown", onKey)
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [open, onOpenChange])

  return (
    <>
      <Button
        ref={triggerRef}
        variant="ghost"
        size="icon"
        aria-label={t("details.episodes")}
        title={t("details.episodes")}
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="rounded-md text-white hover:bg-white/10 hover:text-white aria-expanded:bg-white/10"
      >
        <ListVideo className="size-4" />
      </Button>
      {container &&
        createPortal(
          <aside
            ref={panelRef}
            data-player-episode-sidebar
            data-state={open ? "open" : "closed"}
            data-tv-layer={open ? "" : undefined}
            aria-label={t("details.episodes")}
            aria-hidden={!open}
            inert={!open}
            className="player-episode-sidebar absolute inset-y-0 right-0 z-40 w-[min(24rem,90%)] border-l border-white/15 bg-neutral-950 text-white shadow-2xl"
          >
            <Card className="h-full gap-0 rounded-none bg-neutral-950 py-0 text-white ring-0">
              <CardHeader className="relative shrink-0 gap-2 border-b border-white/10 p-5 pr-16">
                <h2 className="text-base font-semibold">
                  {t("details.episodes")}
                </h2>
                <p className="truncate text-xs text-white/50">
                  {current.seriesTitle || current.title}
                </p>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("player.closeCard")}
                  onClick={() => onOpenChange(false)}
                  className="absolute top-4 right-4 text-white hover:bg-white/10 hover:text-white"
                >
                  <X className="size-4" />
                </Button>
              </CardHeader>
              <CardContent className="min-h-0 flex-1 p-0">
                <ScrollArea className="h-full" viewportClassName="p-4">
                  <PlayerEpisodeList
                    movie={current}
                    episodes={episodes}
                    container={container}
                    onPlayMovie={(episode) => {
                      onOpenChange(false)
                      if (episode.id !== current.id) onSelect(episode)
                    }}
                  />
                </ScrollArea>
              </CardContent>
            </Card>
          </aside>,
          container
        )}
    </>
  )
}
