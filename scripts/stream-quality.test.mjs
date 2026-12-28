// The qualities a film is offered in and when the player moves between them.
import assert from "node:assert/strict"
import { test } from "node:test"
import { encodingOf, isCopyable, nextRung, rungFor, rungsFor, SOURCE, wantsStream } from "../src/lib/stream-quality.mjs"
import { convertArgs } from "./quality-stream.mjs"

const h264 = { codec: "h264", profile: "High", level: 40, pixFmt: "yuv420p", fieldOrder: "progressive", colorTransfer: "bt709", width: 1920, height: 1080, fps: 24 }
const hevc = { ...h264, codec: "hevc", profile: "Main 10", pixFmt: "yuv420p10le" }
const ids = (rungs) => rungs.map((rung) => rung.id)

test("offers what is lighter than the file, and the file", () => {
  assert.deepEqual(ids(rungsFor(h264, 7_900_000)), ["480", "720", "1080", SOURCE])
  // Dune: 2.3 Mbps already. A "1080p" of 5 would be heavier than the original.
  assert.deepEqual(ids(rungsFor(h264, 2_300_000)), ["480", SOURCE])
  assert.deepEqual(ids(rungsFor({ ...h264, width: 1280, height: 720 }, 9_000_000)), ["480", "720", SOURCE])
})

test("only a browser-safe H.264 is copied", () => {
  assert.equal(isCopyable(h264), true)
  assert.equal(isCopyable(hevc), false)
  assert.equal(isCopyable({ ...h264, fieldOrder: "tt" }), false)
  assert.equal(isCopyable({ ...h264, pixFmt: "yuv420p10le" }), false)
})

test("starts with the best the connection carries with room to spare", () => {
  const rungs = rungsFor(h264, 7_900_000)
  assert.equal(rungFor(rungs, 1500).id, "480")
  assert.equal(rungFor(rungs, 4000).id, "720")
  assert.equal(rungFor(rungs, 8000).id, "1080")
  assert.equal(rungFor(rungs, 50_000).id, SOURCE)
  assert.equal(rungFor(rungs, 200).id, "480")
})

test("goes down when what is stored runs out, up only when it's sure", () => {
  const rungs = rungsFor(h264, 7_900_000)
  const at = (state) => nextRung({ rungs, current: "720", kbps: 4000, ahead: 20, sinceChangeMs: 60_000, ...state })?.id ?? null
  assert.equal(at({}), null)
  assert.equal(at({ kbps: 1500, ahead: 20 }), null) // still plenty stored
  assert.equal(at({ kbps: 1500, ahead: 5 }), "480")
  assert.equal(at({ kbps: 9000 }), "1080")
  assert.equal(at({ kbps: 9000, ahead: 4 }), null)
  assert.equal(at({ kbps: 9000, sinceChangeMs: 1000 }), null)
  assert.equal(at({ kbps: 0 }), null)
})

test("opens the file as it is unless it can't be, or shouldn't", () => {
  const film = { video: h264, bitRate: 7_900_000, heavyIndex: false, plays: true }
  const home = { kbps: 200_000, choice: "", cap: null }
  assert.equal(wantsStream(film, home), false)
  assert.equal(wantsStream(film, { ...home, kbps: null }), false)
  assert.equal(wantsStream(film, { ...home, kbps: 10_000 }), true)
  // It would fit, but from outside the copy starts and jumps sooner; a HEVC has no copy.
  assert.equal(wantsStream(film, { ...home, kbps: 30_000 }), true)
  assert.equal(wantsStream({ ...film, video: hevc }, { ...home, kbps: 30_000 }), false)
  assert.equal(wantsStream(film, { ...home, choice: "720" }), true)
  assert.equal(wantsStream(film, { ...home, kbps: 3000, choice: SOURCE }), false)
  assert.equal(wantsStream(film, { ...home, cap: "720" }), true)
  assert.equal(wantsStream({ ...film, plays: false }, home), true)
  assert.equal(wantsStream({ ...film, heavyIndex: true }, home), true)
  // Converting a HEVC only to spare its table: not with a connection that takes it at once.
  assert.equal(wantsStream({ ...film, video: hevc, heavyIndex: true }, home), false)
})

test("the conversion fits the picture, the card and HDR", () => {
  const card = { h264: true, av1: true }
  const filter = (args) => args.output[args.output.indexOf("-vf") + 1]
  assert.match(filter(convertArgs({ video: hevc, quality: "720", card })), /^scale_cuda=1280:-2:format=yuv420p$/)
  assert.equal(convertArgs({ video: hevc, quality: "720", card }).output.includes("h264_nvenc"), true)
  assert.equal(convertArgs({ video: hevc, quality: "720", av1: true, card }).output.includes("av1_nvenc"), true)
  assert.match(filter(convertArgs({ video: { ...hevc, colorTransfer: "smpte2084" }, quality: "720", card })), /tonemap=hable/)
  // Never made bigger than it is, and on the processor without a card.
  const small = convertArgs({ video: { ...h264, width: 640, height: 360 }, quality: "1080" })
  assert.match(filter(small), /^scale=640:-2/)
  assert.equal(small.output.includes("libx264"), true)
  // The card doesn't decode 10-bit H.264: decoded by the processor, encoded by the card.
  const hi10 = convertArgs({ video: { ...h264, pixFmt: "yuv420p10le" }, quality: "720", card })
  assert.deepEqual([hi10.input.length, hi10.output.includes("h264_nvenc")], [0, true])
  assert.ok(encodingOf("720", true).video < encodingOf("720").video)
})
