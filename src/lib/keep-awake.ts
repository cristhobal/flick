// Keeps the screen on (and at its brightness: no dimming before the
// timeout) while something is being watched: the phone's own player
// playing, or the remote of a session the TV is playing. In VICIO's phone
// app the native side does it (window.VicioApp.keepAwake, FLAG_KEEP_SCREEN_ON);
// in a browser, the Screen Wake Lock API where there is one.
import { useEffect } from "react"

// window.VicioApp is declared in pip.ts.

// Several parts may ask at once (the player and the cast remote): on while any does.
let holders = 0

function setNative(on: boolean) {
  try {
    window.VicioApp?.keepAwake?.(on)
  } catch {
    // An older app without the bridge method: nothing to do.
  }
}

export function useKeepAwake(active: boolean) {
  useEffect(() => {
    if (!active || typeof window === "undefined") return
    holders += 1
    if (holders === 1) setNative(true)

    let lock: WakeLockSentinel | null = null
    let released = false
    const acquire = () => {
      if (released || document.visibilityState !== "visible" || !("wakeLock" in navigator)) return
      navigator.wakeLock
        .request("screen")
        .then((sentinel) => {
          if (released) void sentinel.release()
          else lock = sentinel
        })
        .catch(() => {})
    }
    acquire()
    // The browser drops the lock when the page is hidden: take it again on return.
    document.addEventListener("visibilitychange", acquire)

    return () => {
      released = true
      document.removeEventListener("visibilitychange", acquire)
      void lock?.release().catch(() => {})
      holders = Math.max(0, holders - 1)
      if (holders === 0) setNative(false)
    }
  }, [active])
}
