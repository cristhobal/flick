import { startTransition, useCallback, useEffect, useRef, useState, type RefObject } from "react"
import { TV_REACHED, whenResting } from "@/lib/tv"

/**
 * TV: how many of `total` things to build now. The first screenful comes at once and
 * the rest follows `step` by `step` while the remote rests, so a screen opens without
 * waiting for cards nobody has reached yet. `reach(index)` — the viewer got there —
 * makes sure the next `ahead` ones exist. `limit` stops the growing further on (a
 * catalogue of hundreds), always counted from where the viewer is.
 */
export function useGrowing(total: number, { first, step, ahead, limit = Infinity }: { first: number; step: number; ahead: number; limit?: number }): [number, (index: number) => void] {
  const [count, setCount] = useState(first)
  const [reached, setReached] = useState(0)
  const wanted = Math.min(total, reached + limit)

  useEffect(() => {
    if (count >= wanted) return
    return whenResting(() => startTransition(() => setCount((now) => Math.max(now, count + step))))
  }, [count, wanted, step])

  const reach = useCallback(
    (index: number) => {
      const at = Math.floor(index / step) * step
      startTransition(() => {
        setReached((now) => Math.max(now, at))
        setCount((now) => Math.max(now, at + ahead))
      })
    },
    [step, ahead]
  )

  return [Math.min(count, total), reach]
}

/**
 * Tells what the remote got to inside `box`, once the move is on screen. Building the
 * next cards on the focus event itself made the box take twice as long to show the move.
 */
export function useReached(box: RefObject<HTMLElement | null>, onReached: (element: HTMLElement) => void) {
  const latest = useRef(onReached)
  useEffect(() => {
    latest.current = onReached
  })
  useEffect(() => {
    const told = (event: Event) => {
      if (box.current?.contains(event.target as Node)) latest.current(event.target as HTMLElement)
    }
    document.addEventListener(TV_REACHED, told)
    return () => document.removeEventListener(TV_REACHED, told)
  }, [box])
}
