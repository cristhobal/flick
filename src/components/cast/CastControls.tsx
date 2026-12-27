// VICIO Cast in the phone's player (see src/lib/cast/sender.ts): the cast
// button, the device picker ("Conectar dispositivo") and, during a session,
// the remote-control panel that takes the place of the picture.
// Styled like the player's own menus (neutral-950 cards, white text).
import { useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeftRight,
  SkipBack,
  SkipForward,
  ChevronDown,
  ChevronUp,
  Maximize,
  Minimize,
  Bluetooth,
  Cast,
  Check,
  Headphones,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Smartphone,
  Tv,
  Usb,
  Volume2,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useI18n } from "@/i18n/I18nProvider"
import { cast, useCast, type CastAudioRoute, type CastDevice, type CastSessionView } from "@/lib/cast/sender"
import type { CastMode } from "@/lib/cast/protocol"
import { cn } from "@/lib/utils"
import { useKeepAwake } from "@/lib/keep-awake"
import { tvRemote } from "@/lib/remote/tv-remote"

const CARD = "rounded-xl border border-neutral-800 bg-neutral-950/95 text-neutral-200 shadow-2xl backdrop-blur"
const OFFSET_LIMIT_MS = 800
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]

function formatTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`
}

export function CastButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  const { t } = useI18n()
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={t("cast.button")}
      title={t("cast.button")}
      className={cn("rounded-md text-white hover:bg-white/10 hover:text-white", active && "text-sky-400 hover:text-sky-300")}
      onClick={onClick}
    >
      <Cast className="size-4" />
    </Button>
  )
}

function RouteIcon({ route, className }: { route: CastAudioRoute | null; className?: string }) {
  if (route?.type === "bluetooth") return <Bluetooth className={className} />
  if (route?.type === "wired") return <Headphones className={className} />
  if (route?.type === "usb") return <Usb className={className} />
  if (route?.type === "speaker") return <Volume2 className={className} />
  return <Smartphone className={className} />
}

/**
 * One of the remote's choices (audio, subtitles, speed) as the app's own
 * menu: a native <select> opens Android's system picker instead. The menu
 * opens inside [container] (the panel), so it also shows in fullscreen.
 */
function PanelSelect({
  label,
  value,
  options,
  onChange,
  container,
}: {
  label: string
  value: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
  container: HTMLElement | null
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        aria-label={label}
        title={label}
        className="max-w-48 border-white/15 bg-black/40 text-xs text-white backdrop-blur-md hover:bg-white/10 [&_svg:not([class*='text-'])]:text-white/70"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        container={container}
        side="top"
        className="z-[80] max-h-72 border-neutral-800 bg-neutral-950/95 text-neutral-200 backdrop-blur-xl"
      >
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} className="text-sm focus:bg-neutral-800 focus:text-white">
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** "Conectar dispositivo": the TVs on the network, pairing, and the two ways to cast. */
export function CastPicker({
  onClose,
  onStart,
  screen = false,
}: {
  onClose: () => void
  onStart: (tvId: string, mode: CastMode) => void
  /** Over the whole screen (a phone, outside fullscreen) rather than over the picture. */
  screen?: boolean
}) {
  const { t } = useI18n()
  const state = useCast()
  const [chosen, setChosen] = useState<CastDevice | null>(null)
  const [code, setCode] = useState("")
  const [moving, setMoving] = useState<"sending" | { failed: string } | null>(null)
  const moveToTv = (tvId: string) => {
    setMoving("sending")
    void tvRemote.sendToTv({ tvId }).then((result) => {
      if (result.ok) onClose()
      else setMoving({ failed: result.message || "error" })
    })
  }
  const codeRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    cast.refresh()
  }, [])

  // Paired while the code dialog was open: move on to the modes.
  const current = chosen && (state.devices.find((device) => device.id === chosen.id) ?? chosen)
  const pairing = state.pairing && current && state.pairing.tvId === current.id ? state.pairing : null
  useEffect(() => {
    if (pairing) codeRef.current?.focus()
  }, [pairing])

  const choose = (device: CastDevice) => {
    setChosen(device)
    setCode("")
    if (!device.paired) cast.pair(device.id)
  }

  return (
    // A phone in portrait: a sheet from the bottom of the screen (the picture is too
    // small to hold it); elsewhere a card over the picture.
    <div
      className={cn("inset-0 z-[60] flex items-center justify-center bg-black/60 p-3 max-sm:items-end max-sm:p-0", screen ? "fixed" : "absolute")}
      onClick={onClose}
    >
      <div
        className={cn(CARD, "w-full max-w-sm p-4 max-sm:max-w-none max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0 max-sm:px-5 max-sm:pt-5 max-sm:pb-8 animate-fade-in")}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-label={t("cast.connect")}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold text-white">{t("cast.connect")}</h2>
          <Button variant="ghost" size="icon" className="size-8 rounded-md text-white hover:bg-white/10" aria-label={t("cast.close")} onClick={onClose}>
            <X className="size-4" />
          </Button>
        </div>

        {!current && (
          <>
            <p className="mb-2 text-xs text-neutral-400">{t("cast.available")}</p>
            {!state.hubConnected && (
              <p className="flex items-center gap-2 py-6 text-sm text-neutral-400">
                <Loader2 className="size-4 animate-spin" /> {t("cast.searching")}
              </p>
            )}
            {state.hubConnected && state.devices.length === 0 && <p className="py-6 text-sm text-neutral-400">{t("cast.none")}</p>}
            <ul className="flex flex-col gap-1">
              {state.devices.map((device) => (
                <li key={device.id}>
                  <button
                    type="button"
                    disabled={device.busy}
                    onClick={() => choose(device)}
                    className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-white/10 disabled:opacity-50"
                  >
                    <Tv className="size-5 shrink-0 text-white" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-white">{device.name}</span>
                      <span className="block text-xs text-neutral-400">
                        {device.busy ? t("cast.busy") : device.paired ? t("cast.ready") : t("cast.notPaired")}
                        {device.audioOnPhone ? ` · ${t("cast.supportsPhoneAudio")}` : ""}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {current && !current.paired && (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (/^\d{4}$/.test(code)) cast.confirmPair(current.id, code)
            }}
          >
            <p className="text-sm text-neutral-300">{t("cast.enterCode", { name: current.name })}</p>
            <input
              ref={codeRef}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={4}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 4))}
              className="rounded-lg border border-neutral-700 bg-neutral-900 px-3 py-2 text-center font-mono text-2xl tracking-[0.5em] text-white outline-none focus:border-white/60"
              aria-label={t("cast.code")}
            />
            {pairing?.error && (
              <p className="text-xs text-red-400">
                {pairing.error === "code" ? t("cast.wrongCode") : pairing.error === "offline" ? t("cast.tvOffline") : t("cast.codeExpired")}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" className="text-white hover:bg-white/10" onClick={() => (cast.cancelPair(), setChosen(null))}>
                {t("cast.back")}
              </Button>
              {pairing?.error === "expired" ? (
                <Button type="button" onClick={() => cast.pair(current.id)}>{t("cast.newCode")}</Button>
              ) : (
                <Button type="submit" disabled={code.length !== 4}>{t("cast.pair")}</Button>
              )}
            </div>
          </form>
        )}

        {current && current.paired && (
          <div className="flex flex-col gap-2">
            <p className="mb-1 flex items-center gap-2 text-sm text-white">
              <Tv className="size-4" /> {current.name}
            </p>
            <button
              type="button"
              disabled={moving === "sending"}
              onClick={() => moveToTv(current.id)}
              className="rounded-lg border border-neutral-800 px-3 py-3 text-left hover:bg-white/10 disabled:opacity-60"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-white">
                {moving === "sending" && <Loader2 className="size-4 animate-spin" />}
                {moving === "sending" ? t("cast.moveToTvSending") : t("cast.moveToTv")}
              </span>
              <span className="block text-xs text-neutral-400">
                {moving && moving !== "sending" ? t("cast.moveToTvFailed", { reason: moving.failed }) : t("cast.moveToTvHint")}
              </span>
            </button>
            <button type="button" onClick={() => onStart(current.id, "tv")} className="rounded-lg border border-neutral-800 px-3 py-3 text-left hover:bg-white/10">
              <span className="block text-sm font-medium text-white">{t("cast.modeTv")}</span>
              <span className="block text-xs text-neutral-400">{t("cast.modeTvHint")}</span>
            </button>
            <button
              type="button"
              disabled={!current.audioOnPhone}
              onClick={() => onStart(current.id, "phone")}
              className="rounded-lg border border-neutral-800 px-3 py-3 text-left hover:bg-white/10 disabled:opacity-50"
            >
              <span className="block text-sm font-medium text-white">{t("cast.modePhone")}</span>
              <span className="block text-xs text-neutral-400">{t("cast.modePhoneHint")}</span>
            </button>
            <Button variant="ghost" className="mt-1 self-start text-white hover:bg-white/10" onClick={() => setChosen(null)}>
              {t("cast.back")}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

/** While casting: the phone's player becomes the remote. */
export function CastSessionPanel({
  session,
  audioOptions,
  subtitleOptions,
  screen = false,
  fullscreen = false,
  onToggleFullscreen,
  minimized = false,
  onMinimize,
  skip = null,
  onPrevious,
  onNext,
  image,
}: {
  /** This title's picture, as the phone knows it (the TV's state may not carry one). */
  image?: string | null
  session: CastSessionView
  audioOptions: { index: number; label: string }[]
  subtitleOptions: { index: number; label: string }[]
  /** The whole screen is the remote (a phone, outside fullscreen), not just the picture's place. */
  screen?: boolean
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  /** A bar at the bottom of the screen, so the page can be browsed. */
  minimized?: boolean
  onMinimize?: () => void
  /** "Skip intro" (recap, ending) for where the TV is now. */
  skip?: { label: string; to: number } | null
  onPrevious?: () => void
  onNext?: () => void
}) {
  const { t } = useI18n()
  const state = useCast()
  const [scrub, setScrub] = useState<number | null>(null)
  const [showSync, setShowSync] = useState(false)
  // The TV is playing and this is its remote (maybe its sound): keep the phone's screen on.
  useKeepAwake(session.playing)
  // Where the remote's menus open (inside the panel: it may be in fullscreen).
  const [panel, setPanel] = useState<HTMLDivElement | null>(null)
  // The position moves between snapshots: extrapolate it for a smooth bar.
  const [, tick] = useState(0)
  const receivedAt = useRef(performance.now())
  const lastPosition = useRef(session.position)
  if (lastPosition.current !== session.position) {
    lastPosition.current = session.position
    receivedAt.current = performance.now()
  }
  useEffect(() => {
    if (!session.playing) return
    const timer = window.setInterval(() => tick((n) => n + 1), 500)
    return () => window.clearInterval(timer)
  }, [session.playing])
  const elapsed = session.playing ? ((performance.now() - receivedAt.current) / 1000) * session.rate : 0
  const position = Math.min(session.duration || Infinity, session.position + elapsed)

  const statusText = useMemo(() => {
    switch (session.status) {
      case "synced":
        return session.mode === "phone" && session.syncErrorMs !== null
          ? t("cast.statusSynced", { ms: Math.round(session.syncErrorMs) })
          : t("cast.statusPlaying")
      case "syncing":
        return t("cast.statusSyncing")
      case "starting":
      case "connecting":
        return t("cast.statusStarting")
      case "buffering":
        return t("cast.statusBuffering")
      case "paused":
        return t("cast.statusPaused")
      case "tv-offline":
        return t("cast.statusTvOffline")
      case "offline":
        return t("cast.statusOffline")
    }
  }, [session.status, session.mode, session.syncErrorMs, t])

  const seek = (seconds: number) => cast.command("seek", Math.max(0, Math.min(session.duration || seconds, seconds)))

  const skipButton = skip && (
    <Button
      variant="outline"
      size="sm"
      className="rounded-md border-white/30 bg-black/40 text-white hover:bg-white hover:text-black"
      onClick={() => seek(skip.to)}
    >
      {skip.label}
      <SkipForward className="size-4" fill="currentColor" />
    </Button>
  )

  if (minimized && !fullscreen) {
    // Minimized (a phone, browsing the page): a bar at the bottom of the screen with
    // what plays and the essentials; the arrow brings the full remote back.
    const progress = session.duration ? Math.min(100, (position / session.duration) * 100) : 0
    return (
      <div className="fixed inset-x-0 bottom-0 z-[65] p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-white" data-cast-panel>
        {skip && <div className="mb-2 flex justify-end">{skipButton}</div>}
        <div className={cn(CARD, "overflow-hidden")}>
          <div className="h-0.5 bg-white/15">
            <div className="h-full bg-white" style={{ width: `${progress}%` }} />
          </div>
          <div className="flex items-center gap-1 px-3 py-2">
            <button type="button" onClick={onMinimize} className="flex min-w-0 flex-1 items-center gap-3 text-left">
              <Cast className="size-5 shrink-0 text-sky-400" />
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold">
                  {session.media?.title ?? session.tvName}
                  {session.media?.season && session.media?.episode ? (
                    <span className="ml-1.5 font-normal text-neutral-400">T{session.media.season} · E{session.media.episode}</span>
                  ) : null}
                </span>
                <span className="block truncate text-xs text-neutral-400">
                  {formatTime(position)} / {formatTime(session.duration)} · {statusText}
                </span>
              </span>
            </button>
            <Button variant="ghost" size="icon" aria-label={t("cast.back10")} className="size-10 shrink-0 rounded-full text-white hover:bg-white/10" onClick={() => seek(position - 10)}>
              <RotateCcw className="size-5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={session.playing ? t("cast.pause") : t("cast.play")}
              className="size-10 shrink-0 rounded-full text-white hover:bg-white/10"
              onClick={() => cast.command(session.playing ? "pause" : "play")}
            >
              {session.playing ? <Pause className="size-5" /> : <Play className="size-5" />}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("cast.expand")}
              title={t("cast.expand")}
              className="size-10 shrink-0 rounded-full text-white hover:bg-white/10"
              onClick={onMinimize}
            >
              <ChevronUp className="size-5" />
            </Button>
          </div>
        </div>
      </div>
    )
  }

  // The episode's (or title's) picture behind the remote, darkened so the controls read.
  const wallpaper = session.media?.image || image
  const wallpaperStyle = wallpaper
    ? {
        backgroundImage: `linear-gradient(to bottom, rgba(0,0,0,0.55), rgba(0,0,0,0.72) 50%, rgba(0,0,0,0.92)), url("${wallpaper.replace(/"/g, "%22")}")`,
        backgroundSize: "cover",
        backgroundPosition: "center",
      }
    : undefined

  return (
    // A phone in portrait: the whole screen is the remote (the picture is on the TV);
    // elsewhere it takes the picture's place.
    <div
      className={cn(
        "inset-0 flex flex-col gap-3 overflow-y-auto overscroll-contain text-white",
        screen || fullscreen
          ? // The whole height: what plays at the top, the transport in the middle, the timeline and options at the bottom.
            "fixed z-[70] justify-between bg-background px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-[max(1.25rem,env(safe-area-inset-top))] sm:px-8"
          : "absolute z-50 justify-between bg-gradient-to-b from-black/85 via-black/70 to-black/90 p-3 sm:p-5",
        fullscreen && "absolute"
      )}
      style={wallpaperStyle}
      ref={setPanel}
      data-cast-panel
    >
      <div className="flex items-start justify-between gap-2 max-sm:flex-col max-sm:gap-3">
        <div className={cn("min-w-0", (screen || fullscreen) && "w-full flex-1")}>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <Cast className="size-4 shrink-0 text-sky-400" />
            <span className="truncate">{t("cast.castingTo", { name: session.tvName })}</span>
          </p>
          {session.media?.title && (
            <p className={cn("mt-2 text-lg font-semibold leading-tight", !(screen || fullscreen) && "hidden")}>
              {session.media.title}
              {session.media.season && session.media.episode ? (
                <span className="ml-2 whitespace-nowrap text-sm font-normal text-neutral-400">T{session.media.season} · E{session.media.episode}</span>
              ) : null}
            </p>
          )}
          <p className="mt-0.5 text-xs text-neutral-300">{statusText}</p>
          {session.mode === "phone" && (
            <p className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-400">
              <RouteIcon route={state.route} className="size-3.5" />
              {state.route ? state.route.name : t("cast.routeUnknown")}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 max-sm:-ml-3">
          <Button variant="ghost" className="rounded-md text-white hover:bg-white/10" onClick={() => cast.stop()}>
            <X className="size-4" /> {t("cast.stop")}
          </Button>
          {onMinimize && !fullscreen && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={minimized ? t("cast.expand") : t("cast.minimize")}
              title={minimized ? t("cast.expand") : t("cast.minimize")}
              className="rounded-md text-white hover:bg-white/10"
              onClick={onMinimize}
            >
              {minimized ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
            </Button>
          )}
          {onToggleFullscreen && (
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("cast.fullscreen")}
              title={t("cast.fullscreen")}
              className="rounded-md text-white hover:bg-white/10"
              onClick={onToggleFullscreen}
            >
              {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
            </Button>
          )}
        </div>
      </div>

      <div className={cn("flex items-center justify-center gap-4", (screen || fullscreen) && "min-h-24 flex-1 sm:gap-8")}>
        {onPrevious && (
          <Button variant="ghost" size="icon" aria-label={t("player.previous")} title={t("player.previous")} className="size-11 rounded-full text-white hover:bg-white/10" onClick={onPrevious}>
            <SkipBack className="size-5" fill="currentColor" />
          </Button>
        )}
        <Button variant="ghost" size="icon" aria-label={t("cast.back10")} className="size-11 rounded-full text-white hover:bg-white/10" onClick={() => seek(position - 10)}>
          <RotateCcw className="size-5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={session.playing ? t("cast.pause") : t("cast.play")}
          className="size-14 rounded-full bg-white/10 text-white hover:bg-white/20"
          onClick={() => cast.command(session.playing ? "pause" : "play")}
        >
          {session.playing ? <Pause className="size-7" /> : <Play className="size-7" />}
        </Button>
        <Button variant="ghost" size="icon" aria-label={t("cast.forward10")} className="size-11 rounded-full text-white hover:bg-white/10" onClick={() => seek(position + 10)}>
          <RotateCw className="size-5" />
        </Button>
        {onNext && (
          <Button variant="ghost" size="icon" aria-label={t("player.next")} title={t("player.next")} className="size-11 rounded-full text-white hover:bg-white/10" onClick={onNext}>
            <SkipForward className="size-5" fill="currentColor" />
          </Button>
        )}
      </div>
      {skip && <div className="flex justify-center">{skipButton}</div>}

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-xs tabular-nums text-neutral-300">
          <span>{formatTime(scrub ?? position)}</span>
          <input
            type="range"
            min={0}
            max={Math.max(1, session.duration)}
            step={1}
            value={scrub ?? position}
            aria-label={t("player.seek")}
            onChange={(event) => setScrub(Number(event.target.value))}
            onPointerUp={() => {
              if (scrub !== null) seek(scrub)
              setScrub(null)
            }}
            onKeyUp={() => {
              if (scrub !== null) seek(scrub)
              setScrub(null)
            }}
            className="h-1 flex-1 cursor-pointer accent-white"
          />
          <span>{formatTime(session.duration)}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="rounded-md text-white hover:bg-white/10"
            onClick={() => cast.command("mode", session.mode === "phone" ? "tv" : "phone")}
          >
            <ArrowLeftRight className="size-4" />
            {session.mode === "phone" ? t("cast.toTvAudio") : t("cast.toPhoneAudio")}
          </Button>
          {session.mode === "phone" && (
            <Button variant="ghost" size="sm" className={cn("rounded-md text-white hover:bg-white/10", showSync && "bg-white/10")} onClick={() => setShowSync((v) => !v)}>
              {t("cast.audioSync")}
            </Button>
          )}
          {audioOptions.length > 1 && (
            <PanelSelect
              label={t("player.audio")}
              value={String(session.audioIndex)}
              options={audioOptions.map((option) => ({ value: String(option.index), label: option.label }))}
              onChange={(value) => cast.command("audio", Number(value))}
              container={panel}
            />
          )}
          {subtitleOptions.length > 0 && (
            <PanelSelect
              label={t("player.subtitles")}
              value={session.subtitle === null ? "off" : String(session.subtitle)}
              options={[
                { value: "off", label: t("player.off") },
                ...subtitleOptions.map((option) => ({ value: String(option.index), label: option.label })),
              ]}
              onChange={(value) => cast.command("subtitle", value === "off" ? null : Number(value))}
              container={panel}
            />
          )}
          <PanelSelect
            label={t("player.speed")}
            value={String(session.rate)}
            options={(RATES.includes(session.rate) ? RATES : [...RATES, session.rate].sort((a, b) => a - b)).map((rate) => ({
              value: String(rate),
              label: `${rate}x`,
            }))}
            onChange={(value) => cast.command("rate", Number(value))}
            container={panel}
          />
        </div>

        {showSync && session.mode === "phone" && (
          <div className={cn(CARD, "flex flex-col gap-2 p-3")}>
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-white">{t("cast.audioSync")}</span>
              <span className="tabular-nums text-neutral-300">
                {state.offsetMs > 0 ? "+" : ""}
                {state.offsetMs} ms
              </span>
            </div>
            <input
              type="range"
              min={-OFFSET_LIMIT_MS}
              max={OFFSET_LIMIT_MS}
              step={10}
              value={state.offsetMs}
              aria-label={t("cast.audioSync")}
              onChange={(event) => cast.setOffset(Number(event.target.value))}
              className="h-1 w-full cursor-pointer accent-white"
            />
            <div className="flex items-center justify-between text-[11px] text-neutral-400">
              <span>{t("cast.audioEarlier")}</span>
              <span>{t("cast.audioLater")}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" className="h-7 rounded-md px-2 text-xs text-white hover:bg-white/10" onClick={() => cast.setOffset(state.offsetMs - 10)}>−10 ms</Button>
              <Button variant="ghost" size="sm" className="h-7 rounded-md px-2 text-xs text-white hover:bg-white/10" onClick={() => cast.setOffset(state.offsetMs + 10)}>+10 ms</Button>
              <Button variant="ghost" size="sm" className="h-7 rounded-md px-2 text-xs text-white hover:bg-white/10" onClick={() => cast.setOffset(0)}>{t("cast.reset")}</Button>
            </div>
            <p className="text-[11px] leading-snug text-neutral-400">{t("cast.audioSyncHint")}</p>
            <label className="flex items-center gap-2 text-xs text-neutral-300">
              <input
                type="checkbox"
                checked={state.routePolicy === "pause"}
                onChange={(event) => cast.setRoutePolicy(event.target.checked ? "pause" : "speaker")}
                className="accent-white"
              />
              {t("cast.pauseOnDisconnect")}
              {state.routePolicy === "pause" && <Check className="size-3 text-neutral-500" />}
            </label>
          </div>
        )}
      </div>
    </div>
  )
}


/**
 * Casting, away from the title's page (browsing the catalogue): a bar at the
 * bottom of the app with what the TV plays; a tap goes back to the remote.
 */
export function CastMiniBar() {
  const { t } = useI18n()
  const state = useCast()
  const session = state.session
  const [path, setPath] = useState(() => (typeof window === "undefined" ? "" : window.location.pathname))
  useEffect(() => {
    // The app routes with history.pushState, which fires no event: check now and then.
    const timer = window.setInterval(() => setPath(window.location.pathname), 500)
    return () => window.clearInterval(timer)
  }, [])
  const watchPath = session?.media?.watchPath
  if (!session || !watchPath || path.startsWith("/watch/")) return null
  const open = () => {
    window.history.pushState(null, "", watchPath)
    window.dispatchEvent(new PopStateEvent("popstate"))
  }
  return (
    <div className="fixed inset-x-0 bottom-0 z-[65] p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      <div className={cn(CARD, "flex items-center gap-3 px-3 py-2")}>
        <button type="button" onClick={open} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <Cast className="size-5 shrink-0 text-sky-400" />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-white">
              {session.media?.title ?? session.tvName}
              {session.media?.season && session.media?.episode ? (
                <span className="ml-1.5 font-normal text-neutral-400">T{session.media.season} · E{session.media.episode}</span>
              ) : null}
            </span>
            <span className="block truncate text-xs text-neutral-400">{t("cast.castingTo", { name: session.tvName })}</span>
          </span>
        </button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={session.playing ? t("cast.pause") : t("cast.play")}
          className="size-10 shrink-0 rounded-full text-white hover:bg-white/10"
          onClick={() => cast.command(session.playing ? "pause" : "play")}
        >
          {session.playing ? <Pause className="size-5" /> : <Play className="size-5" />}
        </Button>
      </div>
    </div>
  )
}
