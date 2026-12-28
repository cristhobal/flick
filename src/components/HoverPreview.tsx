"use client"

// The card with the details that opens beside the one under the mouse (a title, an actor,
// an episode). It grows out of the side that touches its card, and goes back there. Its
// owner says where it is and whether it's open; it stays a moment longer to leave.
import { memo, useLayoutEffect, useState, type ComponentProps, type ReactNode, type RefObject } from "react"
import { createPortal } from "react-dom"

import { isTV } from "@/lib/tv"
import { cn } from "@/lib/utils"

/** As long as .hover-preview takes to leave (global.css). */
const LEAVE_MS = 170
const DRAWN_FRAMES = 2

/** What it says as it leaves is what it said: its owner has already reset it. */
const Still = memo(
  ({ children }: { children: ReactNode; still: boolean }) => children,
  (_, next) => next.still
)
Still.displayName = "Still"

/** It comes from its card: the side they share, at the card's own height. */
function aim(preview: HTMLElement, card: HTMLElement | null) {
  if (!card) return
  const from = card.getBoundingClientRect()
  // (offsetLeft/Top: where it will be, whatever it is scaled to now.)
  const onTheRight = preview.offsetLeft + preview.offsetWidth / 2 > from.left + from.width / 2
  const y = Math.min(Math.max(from.top + from.height / 2 - preview.offsetTop, 0), preview.offsetHeight)
  preview.style.setProperty("--from", onTheRight ? "-16px" : "16px")
  preview.style.transformOrigin = `${onTheRight ? "0%" : "100%"} ${y}px`
}

export default function HoverPreview({ open, card, ref, className, children, ...rest }: ComponentProps<"article"> & {
  open: boolean
  card: RefObject<HTMLElement | null>
  ref: RefObject<HTMLElement | null>
}) {
  const [here, setHere] = useState(open)
  if (open && !here) setHere(true)

  useLayoutEffect(() => {
    const preview = ref.current
    if (!preview) return
    if (!open) {
      preview.dataset.state = "leaving"
      const timer = window.setTimeout(() => setHere(false), LEAVE_MS)
      return () => window.clearTimeout(timer)
    }
    // Its owner measures it first, to place it. Then it's drawn, too faint to see, before it
    // moves: the first one of all takes the graphics card a moment, and cut its way in short.
    let frame = 0
    const after = (frames: number) => {
      frame = requestAnimationFrame(() => {
        if (frames === DRAWN_FRAMES) aim(preview, card.current)
        if (frames > 0) return after(frames - 1)
        preview.dataset.state = "open"
      })
    }
    // On its way out it's drawn already: it turns round at once.
    after(preview.dataset.state === "leaving" ? 0 : DRAWN_FRAMES)
    return () => cancelAnimationFrame(frame)
  }, [open, here, ref, card])

  // The TV hands the remote back to the poster at once.
  if (!here || (!open && isTV())) return null
  return createPortal(
    <article
      ref={ref}
      className={cn("hover-preview pointer-events-none fixed z-[9999] w-[min(360px,calc(100vw-24px))] overflow-hidden", className)}
      {...rest}
    >
      <Still still={!open}>{children}</Still>
    </article>,
    document.body
  )
}
