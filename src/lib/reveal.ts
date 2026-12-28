// The web and the phone: what is scrolled to comes in once, as one piece — a whole row with
// its title, a line of a grid — rising a little into place (.reveal, global.css).
//
// What makes it feel right is when it doesn't move:
//  - Inside something that comes in, nothing comes in on its own. Card after card, a row
//    read as a queue, and sideways the cards rose too.
//  - What is there when the page opens only fades: nobody scrolled to it.
//  - Going fast, or back up, it's simply there: no gaps to look at while it catches up.
import { useEffect, type RefObject } from "react"

/** How far into the screen a row is when it starts, so that it's seen — and, if the scroll
    stops short of that, how long it waits: a piece of it at the bottom is never empty. */
const INSIDE = 0.07
const WAIT_MS = 160
/** More than this between two frames is a fling, or a jump. */
const FAST_PX = 110

type Way = "rise" | "fade" | "done"

const waiting = new WeakMap<Element, number>()

function show(element: HTMLElement, way: Way) {
  inside?.unobserve(element)
  edge?.unobserve(element)
  window.clearTimeout(waiting.get(element))
  waiting.delete(element)
  element.dataset.seen = way
  if (way === "done") return
  const done = (event: AnimationEvent) => {
    // (The rise outlasts the fade that goes with it.)
    if (event.target !== element || event.animationName === "reveal-fade") return
    element.removeEventListener("animationend", done)
    // Nothing is left behind: no layer, no animation.
    element.dataset.seen = "done"
  }
  element.addEventListener("animationend", done)
}

let edge: IntersectionObserver | undefined
let inside: IntersectionObserver | undefined
/** Looked at once already: from then on, coming into sight means it was scrolled to. */
const known = new WeakSet<Element>()

/** Just up from the bottom, it rises. Further in already — a fling, a jump — or in from
    above, it's there. */
const wayIn = (top: number): Way => (top < 0 || top < window.innerHeight * (1 - INSIDE) - FAST_PX ? "done" : "rise")

function watch(element: HTMLElement) {
  edge ??= new IntersectionObserver((entries) => {
    for (const { isIntersecting, target, boundingClientRect: { top } } of entries) {
      const element = target as HTMLElement
      const first = !known.has(element)
      known.add(element)
      if (element.dataset.seen !== undefined) continue
      if (!isIntersecting) window.clearTimeout(waiting.get(element))
      else if (first) show(element, "fade")
      else if (wayIn(top) === "done") show(element, "done")
      else waiting.set(element, window.setTimeout(() => show(element, "rise"), WAIT_MS))
    }
  })
  inside ??= new IntersectionObserver(
    (entries) => {
      for (const { isIntersecting, target, boundingClientRect } of entries) {
        const element = target as HTMLElement
        if (isIntersecting && known.has(element) && element.dataset.seen === undefined) show(element, wayIn(boundingClientRect.top))
      }
    },
    { rootMargin: `0px 0px -${Math.round(INSIDE * 100)}% 0px` }
  )
  edge.observe(element)
  inside.observe(element)
}

/** `ref={reveal}` on anything with the `reveal` class. */
export function reveal(element: HTMLElement | null) {
  // (On the TV a card stands for one that is already there: no class, nothing to do.)
  if (!element?.classList.contains("reveal") || element.dataset.seen !== undefined) return
  if (element.parentElement?.closest(".reveal")) return
  if (typeof IntersectionObserver === "undefined") return show(element, "done")
  watch(element)
  return () => {
    window.clearTimeout(waiting.get(element))
    edge?.unobserve(element)
    inside?.unobserve(element)
  }
}

/** The same, for an element that already has a ref. */
export function useReveal(ref: RefObject<HTMLElement | null>) {
  useEffect(() => reveal(ref.current), [ref])
}
