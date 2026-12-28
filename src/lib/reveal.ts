// The web and the phone: rows, cards and section titles come in as they are scrolled to —
// up a little and out of the dark (.reveal, global.css) — once each. Those that come into
// sight together follow one another, left to right.
import { useEffect, type RefObject } from "react"

const STEP_MS = 45
const ROW_MS = 70
/** However many there are, the last one doesn't make anybody wait. */
const MOST_MS = 360

function show(element: HTMLElement, delay = 0) {
  element.style.animationDelay = `${delay}ms`
  element.dataset.seen = ""
  const done = (event: AnimationEvent) => {
    if (event.target !== element) return
    element.removeEventListener("animationend", done)
    element.style.animationDelay = ""
    // Nothing is left behind: no layer, no animation.
    element.dataset.seen = "done"
  }
  element.addEventListener("animationend", done)
}

let observer: IntersectionObserver | null = null

function watch(): IntersectionObserver {
  observer ??= new IntersectionObserver(
    (entries) => {
      const rows = new Map<number, number>()
      for (const { isIntersecting, target, boundingClientRect } of entries) {
        if (!isIntersecting) continue
        observer?.unobserve(target)
        const top = Math.round(boundingClientRect.top)
        const before = rows.get(top) ?? 0
        rows.set(top, before + 1)
        show(target as HTMLElement, Math.min(MOST_MS, before * STEP_MS + (rows.size - 1) * ROW_MS))
      }
    },
    // A little inside the screen: at its very edge nobody would see it happen.
    { rootMargin: "0px 0px -40px 0px" }
  )
  return observer
}

/** `ref={reveal}` on anything with the `reveal` class. */
export function reveal(element: HTMLElement | null) {
  // (On the TV a card stands for one that is already there: no class, nothing to do.)
  if (!element?.classList.contains("reveal") || element.dataset.seen !== undefined) return
  if (typeof IntersectionObserver === "undefined") return show(element)
  watch().observe(element)
  return () => observer?.unobserve(element)
}

/** The same, for an element that already has a ref. */
export function useReveal(ref: RefObject<HTMLElement | null>) {
  useEffect(() => reveal(ref.current), [ref])
}
