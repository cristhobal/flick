// Shown instead of the app when the local library can't be reached: the disk with
// the movies isn't connected to the PC, or the PC's server doesn't answer. It
// checks again on its own (use-local-catalog) and gives way to the app as soon as
// the library is back. Sized in rem, so it follows the TV's 10-foot scale.
import { useEffect, useRef } from "react"
import { RotateCw } from "lucide-react"
import { VicioWordmark } from "@/components/VicioLogo"
import { useI18n } from "@/i18n/I18nProvider"
import { signalVicioReady } from "@/lib/tv"
import type { LibraryUnavailable } from "@/lib/use-tmdb"

const CODES: Record<LibraryUnavailable["reason"], string> = {
  disk: "VIC-1001",
  server: "VIC-1002",
}

export default function LibraryUnavailableScreen({
  reason,
  checking,
  onRetry,
}: {
  reason: LibraryUnavailable["reason"]
  checking: boolean
  onRetry: () => void
}) {
  const { t } = useI18n()
  const buttonRef = useRef<HTMLButtonElement>(null)

  // The opening (vicio-intro.js) waits for the app: this is the app's screen now.
  // The remote lands on the only thing it can do here.
  useEffect(() => {
    signalVicioReady()
    // (focusVisible: drawn as focused straight away, before any key is pressed.)
    buttonRef.current?.focus({ preventScroll: true, focusVisible: true } as FocusOptions)
  }, [])

  return (
    <main
      role="alert"
      aria-live="polite"
      className="fixed inset-0 z-50 overflow-hidden bg-[#000] text-foreground"
    >
      {/* The whole screen is the box it centres in. */}
      <section className="absolute inset-0 flex flex-col items-center justify-center px-[3.5rem] text-center animate-in fade-in slide-in-from-bottom-4 duration-700 ease-(--ease-tv)">
        <VicioWordmark className="mb-[2.4rem] h-[4.6rem] w-auto text-white" />

        <h1 className="max-w-[50rem] text-[2.3rem] leading-[1.1] font-bold tracking-[-0.025em] text-balance text-white">
          {t("unavailable.title")}
        </h1>
        <p className="mt-[0.9rem] max-w-[36rem] text-[1.15rem] leading-relaxed text-balance text-neutral-300">
          {/* One message for every cause, as a streaming service would show it:
              the error code below says which one (VIC-1001 = the library's disk). */}
          {t("unavailable.message")}
        </p>

        <button
          ref={buttonRef}
          type="button"
          onClick={onRetry}
          aria-busy={checking}
          className="mt-[1.9rem] flex h-[3.4rem] items-center gap-3 rounded-xl bg-white/20 px-8 text-[1.2rem] font-semibold text-white backdrop-blur-sm focus-visible:bg-white focus-visible:text-black"
        >
          <RotateCw className={`size-[1.35rem] ${checking ? "animate-spin" : ""}`} />
          {t("common.retry")}
        </button>

        <p className="mt-[1.1rem] flex h-[1.5rem] items-center gap-2 text-[0.95rem] text-neutral-400">
          {checking ? t("unavailable.checking") : t("unavailable.auto")}
        </p>

        {/* Part of the centred group: pinned to the screen's edge it read as the
            group's end, and the whole looked low. */}
        <p className="mt-[2.6rem] text-[0.85rem] leading-none tracking-wide text-neutral-500">
          {t("unavailable.code", { code: CODES[reason] })}
        </p>
      </section>
    </main>
  )
}
