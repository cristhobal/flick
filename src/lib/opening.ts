// VICIO's opening (public/vicio-intro.js), as the website and the phone app deal with it.
// The TV app draws its own; there, and once it's over, all of this answers at once.

interface Opening {
  fillUp: () => Promise<void>
  release: () => void
  mark: () => string
}

declare global {
  interface Window {
    __vicioOpening?: Opening
  }
}

const onScreen = () => (typeof document !== "undefined" && document.getElementById("vicio-intro") ? window.__vicioOpening : undefined)

/**
 * Everything is in: resolves when the name has filled up. What comes next — building the
 * home — happens under it, still: done while it filled, the fill froze and jumped.
 */
export const openingFull = (): Promise<void> => onScreen()?.fillUp() ?? Promise.resolve()

/** Resolves once it has gone. */
export function openingOver(): Promise<void> {
  if (!onScreen()) return Promise.resolve()
  return new Promise((resolve) => window.addEventListener("vicio:opened", () => resolve(), { once: true }))
}

/** This page stays: the opening, that was waiting to know, starts. */
export const releaseOpening = () => onScreen()?.release()

/** For the address of the page that takes over: its opening goes on from where this one is. */
export const openingMark = (): string => onScreen()?.mark() ?? ""
