// What this browser decodes, asked instead of tried: trying costs a failed start.
import type { VideoFacts } from "@/lib/native-video"

const supported = (type: string) => typeof MediaSource === "undefined" || MediaSource.isTypeSupported(type)
const tenBit = (video: VideoFacts) => /10|12/.test(video.pixFmt)

/** Whether it's worth opening the file as it is. Unknown counts as yes: an error is seen to anyway. */
export function browserPlays(video: VideoFacts | null | undefined): boolean {
  switch (video?.codec) {
    case "hevc":
      return supported(`video/mp4; codecs="${tenBit(video) ? "hvc1.2.4.L153.B0" : "hvc1.1.6.L153.B0"}"`)
    case "av1":
      return supported(`video/mp4; codecs="av01.0.12M.${tenBit(video) ? "10" : "08"}"`)
    case "mpeg2video":
    case "mpeg4":
    case "msmpeg4v3":
    case "vc1":
    case "wmv3":
      return false
    default:
      return true
  }
}

let av1: Promise<boolean> | null = null
/** Whether AV1 is decoded by the chip, not the processor: a third less data, and no extra battery. */
export function decodesAv1(): Promise<boolean> {
  av1 ??= (async () => {
    if (!supported('video/mp4; codecs="av01.0.08M.08,mp4a.40.2"')) return false
    const answer = await navigator.mediaCapabilities?.decodingInfo({
      type: "media-source",
      video: { contentType: 'video/mp4; codecs="av01.0.08M.08"', width: 1920, height: 1080, bitrate: 3_000_000, framerate: 24 },
    })
    return Boolean(answer?.supported && answer.smooth && answer.powerEfficient)
  })().catch(() => false)
  return av1
}
