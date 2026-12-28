// How big this device shows subtitles, and how much a file's are held back when they
// don't match its sound. The size is the device's (a phone and a TV are not watched from
// the same place); the delay is the file's.
import { SUBTITLE_SIZES } from "@/lib/subtitle-style.mjs"

const SIZE_KEY = "vicio-subtitle-size"
const DELAY_KEY = "vicio-subtitle-delay"
/** Files with a delay kept; the oldest go. */
const DELAYS_KEPT = 200

function read<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? fallback
  } catch {
    return fallback
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage off: it lasts as long as the player.
  }
}

export function subtitleSize(): number {
  const size = read<number>(SIZE_KEY, 1)
  return SUBTITLE_SIZES.includes(size) ? size : 1
}

export const saveSubtitleSize = (size: number) => write(SIZE_KEY, size)

export const subtitleDelay = (relPath: string): number => Number(read<Record<string, number>>(DELAY_KEY, {})[relPath]) || 0

export function saveSubtitleDelay(relPath: string, seconds: number) {
  const others = Object.entries(read<Record<string, number>>(DELAY_KEY, {})).filter(([path]) => path !== relPath)
  const kept = others.slice(1 - DELAYS_KEPT)
  write(DELAY_KEY, Object.fromEntries(seconds ? [...kept, [relPath, seconds]] : kept))
}
