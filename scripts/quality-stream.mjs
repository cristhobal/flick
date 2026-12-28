// The ffmpeg command that converts a film to one of the player's qualities
// (src/lib/stream-quality.mjs), as it is watched: decoded, scaled and encoded on the
// graphics card when there is one (28 times faster than the film plays on an RTX 4060 Ti,
// first pictures in about half a second), on the processor otherwise.
import { spawn } from "node:child_process"
import { encodingOf } from "../src/lib/stream-quality.mjs"

const HDR = new Set(["smpte2084", "arib-std-b67"])
/** What an NVIDIA card decodes, by codec, in 4:2:0. */
const NVDEC = { h264: /^yuvj?420p$/, hevc: /^yuv420p(10le|12le)?$/, av1: /^yuv420p(10le)?$/, vp9: /^yuv420p(10le|12le)?$/, mpeg2video: /^yuv420p$/, vc1: /^yuv420p$/ }

function works(encoder) {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=black:s=256x256:r=24", "-frames:v", "2",
      "-c:v", encoder, "-f", "null", "-"], { stdio: "ignore" })
    child.on("error", () => resolve(false))
    child.on("close", (code) => resolve(code === 0))
  })
}

let found = null
/** Which of the card's encoders answer on this PC; asked once. */
export function hardware() {
  found ??= Promise.all([works("h264_nvenc"), works("av1_nvenc")]).then(([h264, av1]) => ({ h264, av1 }))
  return found
}

/**
 * How to convert the picture: arguments for before the input, and for the output.
 * `quality` "" converts at the file's own size, up to 1080p: a file the browser can't play.
 * @param {{ video: any, quality?: string, av1?: boolean, card?: { h264: boolean, av1: boolean } | null }} choice
 */
export function convertArgs({ video, quality = "", av1 = false, card = null }) {
  const step = encodingOf(quality, av1)
  const width = Math.min(step?.width ?? 1920, video?.width || Infinity)
  const even = Math.max(2, Math.floor((Number.isFinite(width) ? width : 1920) / 2) * 2)
  const interlaced = Boolean(video?.fieldOrder) && video.fieldOrder !== "progressive" && video.fieldOrder !== "unknown"
  const hdr = HDR.has(video?.colorTransfer)
  const nvenc = av1 ? card?.av1 : card?.h264
  const onCard = Boolean(nvenc) && Boolean(NVDEC[video?.codec]?.test(video?.pixFmt ?? ""))
  // A keyframe every two seconds, no B-frames: pts == dts, so the muxer applies no
  // composition shift and the pieces can be cut anywhere.
  const gop = String(Math.max(24, Math.round((video?.fps || 24) * 2)))

  const filters = []
  if (onCard) {
    if (interlaced) filters.push("yadif_cuda=0:-1:0")
    filters.push(`scale_cuda=${even}:-2:format=${hdr ? "p010le" : "yuv420p"}`)
    if (hdr) filters.push("hwdownload", "format=p010le")
  } else {
    if (interlaced) filters.push("yadif=mode=0:deint=all")
    filters.push(`scale=${even}:-2:flags=bicubic`)
  }
  // HDR shown as it is on an ordinary screen looks washed out and grey.
  if (hdr) filters.push("zscale=t=linear:npl=100", "format=gbrpf32le", "tonemap=hable:desat=0", "zscale=p=bt709:t=bt709:m=bt709:r=tv")
  if (hdr || !onCard) filters.push("format=yuv420p")

  const rate = step
    ? ["-b:v", `${step.video}k`, "-maxrate", `${Math.round(step.video * 1.4)}k`, "-bufsize", `${step.video * 2}k`]
    : null
  const encoder = nvenc
    ? ["-c:v", av1 ? "av1_nvenc" : "h264_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr",
        ...(rate ?? ["-cq", av1 ? "30" : "22", "-b:v", "0", "-maxrate", "14M", "-bufsize", "28M"]),
        "-spatial-aq", "1", "-bf", "0", "-g", gop, "-forced-idr", "1", ...(av1 ? [] : ["-profile:v", "high"])]
    : ["-c:v", "libx264", "-preset", "veryfast", ...(rate ?? ["-crf", "20"]),
        "-bf", "0", "-g", gop, "-keyint_min", gop, "-sc_threshold", "0", "-profile:v", "high", "-level:v", "4.1"]
  return {
    onCard,
    input: onCard ? ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"] : [],
    output: ["-vf", filters.join(","), ...encoder],
    audioKbps: step?.audio ?? 192,
  }
}
