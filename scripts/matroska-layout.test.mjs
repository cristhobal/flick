// node --test scripts/matroska-layout.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { matroskaLayout, rewriteCues } from "./matroska-layout.mjs"

// An element: id bytes, 8-byte size, body.
function el(id, ...body) {
  const data = Buffer.concat(body.map((b) => (Buffer.isBuffer(b) ? b : Buffer.from(b))))
  const idBytes = Buffer.from(id.toString(16).padStart(2, "0").replace(/^(.(..)*)$/, "0$1"), "hex")
  const size = Buffer.alloc(8)
  size[0] = 0x01
  let n = data.length
  for (let i = 7; i >= 1; i--) {
    size[i] = n % 256
    n = Math.floor(n / 256)
  }
  return Buffer.concat([idBytes, size, data])
}
const uintEl = (id, value) => el(id, [value])
const cuePoint = (time, track, cluster) =>
  el(0xbb, uintEl(0xb3, time), el(0xb7, uintEl(0xf7, track), el(0xf1, [0, 0, cluster])))

function cuesElement(points) {
  const list = []
  for (let i = 0; i < points; i++) list.push(cuePoint(i % 200, 1, i % 250), cuePoint(i % 200, 2, i % 250), cuePoint(i % 200, 3, i % 250))
  return el(0x1c53bb6b, ...list)
}

test("rewriteCues keeps the video cue points and fills the rest with a Void", () => {
  const original = cuesElement(4)
  const out = rewriteCues(original, 1)
  assert.ok(out)
  const kept = Buffer.concat([original.subarray(0, 12), cuePoint(0, 1, 0), cuePoint(1, 1, 1), cuePoint(2, 1, 2), cuePoint(3, 1, 3)])
  assert.deepEqual(out.subarray(0, kept.length), kept)
  // Void header covering exactly what's left of the original element.
  assert.equal(out[kept.length], 0xec)
  assert.equal(out.length, kept.length + 9)
  assert.equal(out.readUIntBE(kept.length + 3, 6), original.length - out.length)
  assert.equal(rewriteCues(original, 9), null)
  assert.equal(rewriteCues(original.subarray(0, original.length - 1), 1), null)
})

test("matroskaLayout finds the skippable elements, the video track and the Cues", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mkv-layout-"))
  try {
    const attachments = el(0x1941a469, Buffer.alloc(2 << 20))
    const tracks = el(0x1654ae6b, el(0xae, uintEl(0xd7, 2), uintEl(0x83, 2)), el(0xae, uintEl(0xd7, 1), uintEl(0x83, 1)))
    const cues = cuesElement(12000)
    const info = el(0x1549a966, uintEl(0x2ad7b1, 1))
    // Segment children: SeekHead, Info, Tracks, Attachments, Cluster, Cues. The SeekHead's
    // position of the Cues depends on its own size, fixed here (8-byte positions).
    const seekHead = (cuesPos) => {
      const pos = Buffer.alloc(8)
      pos.writeBigUInt64BE(BigInt(cuesPos))
      return el(0x114d9b74, el(0x4dbb, el(0x53ab, [0x1c, 0x53, 0xbb, 0x6b]), el(0x53ac, pos)))
    }
    const cluster = el(0x1f43b675, uintEl(0xe7, 0))
    const before = seekHead(0).length + info.length + tracks.length + attachments.length + cluster.length
    const segmentBody = Buffer.concat([seekHead(before), info, tracks, attachments, cluster, cues])
    const ebml = el(0x1a45dfa3, uintEl(0x4282, 0x6d))
    const file = Buffer.concat([ebml, el(0x18538067, segmentBody)])
    const path = join(dir, "a.mkv")
    await writeFile(path, file)

    const layout = await matroskaLayout(path)
    const segmentData = ebml.length + 12
    const attachmentsAt = segmentData + seekHead(0).length + info.length + tracks.length
    assert.equal(layout.videoTrack, 1)
    assert.deepEqual(layout.skips, [[attachmentsAt + 12, attachmentsAt + attachments.length - 1]])
    assert.deepEqual(layout.cues, [segmentData + before, segmentData + before + cues.length - 1])
    assert.deepEqual(layout.cuesPrefix, rewriteCues(cues, 1))
    assert.equal(layout.size, file.length)

    await writeFile(path, Buffer.from("not a matroska file"))
    assert.equal(await matroskaLayout(path), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
