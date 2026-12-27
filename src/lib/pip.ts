// Picture-in-picture in VICIO's phone app: leaving the app (home, an app switch)
// while a movie plays (fullscreen or not) shrinks it to a floating window, as other
// video apps do. The Android side decides and does it (MobileActivity); the page
// tells it when that applies (playing) and the picture's shape, and
// hears back when the window opens or closes, to show only the picture in it, and
// the window's play/pause button. Nothing happens outside the app.
import { useEffect, useLayoutEffect, useRef, useState } from "react"

declare global {
  interface Window {
    VicioApp?: {
      introShown?: () => void
      keepAwake?: (on: boolean) => void
      pip?: (eligible: boolean, playing: boolean, width: number, height: number) => void
    }
  }
}

function report(eligible: boolean, playing: boolean, width: number, height: number) {
  try {
    window.VicioApp?.pip?.(eligible, playing, width, height)
  } catch {
    // An older app without the bridge method.
  }
}

/**
 * Reports to the app whether leaving it should open the floating window, and returns
 * whether the page is showing in one now. `onAction` gets the window's buttons
 * ("play" / "pause"), and "pause" also when the window is closed with its ✕.
 */
export function usePictureInPicture(
  eligible: boolean,
  playing: boolean,
  width: number,
  height: number,
  onAction: (action: "play" | "pause") => void,
): boolean {
  const [inPip, setInPip] = useState(false)
  const actionRef = useRef(onAction)
  actionRef.current = onAction

  useEffect(() => {
    report(eligible, playing, width, height)
  }, [eligible, playing, width, height])

  // Unmounting the player (leaving the page): no window for a player that's gone.
  useEffect(() => () => report(false, false, 0, 0), [])

  useEffect(() => {
    const onMode = (event: Event) => setInPip(Boolean((event as CustomEvent<{ on: boolean }>).detail?.on))
    const onPipAction = (event: Event) => {
      const action = (event as CustomEvent<{ action: string }>).detail?.action
      if (action === "play" || action === "pause") actionRef.current(action)
    }
    window.addEventListener("vicio-pip", onMode)
    window.addEventListener("vicio-pip-action", onPipAction)
    return () => {
      window.removeEventListener("vicio-pip", onMode)
      window.removeEventListener("vicio-pip-action", onPipAction)
    }
  }, [])

  // For global.css, which hides the rest of the page meanwhile. It used to look for the
  // player itself (html:has([data-pip]) body *): a question asked of every element, on
  // every change of the page, with no window open.
  useLayoutEffect(() => {
    if (!inPip) return
    document.documentElement.setAttribute("data-pip-window", "")
    return () => document.documentElement.removeAttribute("data-pip-window")
  }, [inPip])

  return inPip
}
