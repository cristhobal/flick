"use client"

// "Leave Vicio?" — Back on the TV's home screen asks before closing the app, like
// the streaming apps do. tv.ts fires `flick:tv-exit` when Back has nothing left to
// go back to; this answers it (preventDefault: the app stays open) and asks. Back
// again closes the question (it's a dialog: tv.ts sends it Escape). Nothing here
// runs in a normal browser.
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { useI18n } from "@/i18n/I18nProvider"
import { exitApp, isTV } from "@/lib/tv"

const noSubscribe = () => () => {}

export default function TvExitDialog() {
  const tv = useSyncExternalStore(noSubscribe, isTV, () => false)
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const stayRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!tv) return
    const ask = (event: Event) => {
      event.preventDefault()
      setOpen(true)
    }
    window.addEventListener("flick:tv-exit", ask)
    return () => window.removeEventListener("flick:tv-exit", ask)
  }, [tv])

  if (!tv) return null
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          // Start on "stay": a stray OK doesn't close the app.
          event.preventDefault()
          stayRef.current?.focus({ preventScroll: true })
        }}
        className="max-w-[30rem] gap-7 rounded-2xl bg-neutral-950/95 p-9 text-center text-white ring-white/10 sm:max-w-[30rem]"
      >
        <div className="flex flex-col gap-3">
          <DialogTitle className="text-2xl font-semibold">{t("exit.title")}</DialogTitle>
          <DialogDescription className="text-base text-neutral-400">{t("exit.message")}</DialogDescription>
        </div>
        <div className="flex justify-center gap-4">
          <button
            ref={stayRef}
            onClick={() => setOpen(false)}
            className="min-w-36 cursor-pointer rounded-lg bg-white/10 px-6 py-3 text-base font-semibold text-white transition-colors hover:bg-white/20 focus-visible:bg-white focus-visible:text-black"
          >
            {t("exit.cancel")}
          </button>
          <button
            onClick={() => exitApp()}
            className="min-w-36 cursor-pointer rounded-lg bg-white/10 px-6 py-3 text-base font-semibold text-white transition-colors hover:bg-white/20 focus-visible:bg-white focus-visible:text-black"
          >
            {t("exit.confirm")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
