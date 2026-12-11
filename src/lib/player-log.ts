// A short trace of how playback starts, for the TV app: MainActivity copies
// "[player] …" console lines to adb logcat (tag FlickTV). Nothing on other platforms.
import { isTV } from "@/lib/tv"

export function playerLog(message: string) {
  if (isTV()) console.info(`[player] ${message}`)
}
