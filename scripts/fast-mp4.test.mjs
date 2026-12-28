// node --test scripts/fast-mp4.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fastMp4, readFastMp4 } from "./fast-mp4.mjs"

const u32 = (...values) => {
  const bytes = Buffer.alloc(values.length * 4)
  values.forEach((value, i) => (value < 0 ? bytes.writeInt32BE(value, i * 4) : bytes.writeUInt32BE(value, i * 4)))
  return bytes
}
const box = (type, ...parts) => Buffer.concat([u32(parts.reduce((n, p) => n + p.length, 8)), Buffer.from(type, "latin1"), ...parts])
const full = (type, ...parts) => box(type, u32(0), ...parts)

const SECONDS = 60
const FRAMES = SECONDS * 25
const SOUNDS = SECONDS * 50
const KEY_EVERY = 25
// Big sample tables, so that the file is worth serving in pieces.
const PADDING = 900 * 1024

/** A film: one second of picture, then one of sound; each sample's bytes say whose they are. */
function film({ edits = [], fragmented = false } = {}) {
  const ftyp = box("ftyp", Buffer.from("isom"), u32(0))
  const data = []
  const places = { video: [], audio: [] }
  let at = ftyp.length + 8
  const put = (kind, i, size) => {
    places[kind].push({ at, size })
    data.push(Buffer.alloc(size, (kind === "video" ? 1 : 101) + (i % 100)))
    at += size
  }
  for (let second = 0; second < SECONDS; second++) {
    for (let i = 0; i < 25; i++) put("video", second * 25 + i, 40 + (i % 7))
    for (let i = 0; i < 50; i++) put("audio", second * 50 + i, 11 + (i % 3))
  }
  const trak = (id, kind, samples, timescale, delta, extra) =>
    box("trak",
      full("tkhd", u32(0, 0, id, 0, SECONDS * 1000)),
      ...(kind === "soun" && edits.length ? [box("edts", full("elst", u32(edits.length), ...edits.map((e) => u32(e[0], e[1], 0x10000))))] : []),
      box("mdia",
        full("mdhd", u32(0, 0, timescale, samples.length * delta, 0)),
        full("hdlr", u32(0), Buffer.from(kind), u32(0, 0, 0)),
        box("minf", box("stbl",
          full("stsd", u32(1), box(kind === "vide" ? "avc1" : "mp4a", Buffer.alloc(8))),
          full("stts", u32(1, samples.length, delta)),
          full("stsc", u32(1, 1, 1, 1)),
          full("stsz", u32(0, samples.length, ...samples.map((s) => s.size))),
          full("stco", u32(samples.length, ...samples.map((s) => s.at))),
          ...extra))))
  const keys = Array.from({ length: SECONDS }, (_, i) => i * KEY_EVERY + 1)
  const moov = box("moov",
    full("mvhd", u32(0, 0, 1000, SECONDS * 1000, 0)),
    trak(1, "vide", places.video, 25000, 1000, [full("stss", u32(keys.length, ...keys)), full("ctts", u32(1, FRAMES, 2000)), box("free", Buffer.alloc(PADDING))]),
    trak(2, "soun", places.audio, 50000, 1000, []),
    ...(fragmented ? [box("mvex")] : []))
  return { file: Buffer.concat([ftyp, box("mdat", ...data), moov]), places }
}

async function served(bytes, use) {
  const dir = await mkdtemp(join(tmpdir(), "fast-mp4-"))
  try {
    const path = join(dir, "film.mp4")
    await writeFile(path, bytes)
    const fast = await fastMp4(path)
    const read = async (start, end) => {
      const parts = []
      for await (const part of readFastMp4(fast, start, end)) parts.push(Buffer.from(part))
      return Buffer.concat(parts)
    }
    return await use(fast, read)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function boxes(bytes, base = 0) {
  const found = []
  for (let at = 0; at < bytes.length; ) {
    const size = bytes.readUInt32BE(at)
    assert.ok(size >= 8 && at + size <= bytes.length, "every box fits")
    found.push({ type: bytes.toString("latin1", at + 4, at + 8), at: base + at, body: bytes.subarray(at + 8, at + size), size })
    at += size
  }
  return found
}

/** What a player gets: every sample of each track, with its time. */
function play(bytes) {
  const tracks = { 1: [], 2: [] }
  for (const moof of boxes(bytes).filter((b) => b.type === "moof")) {
    for (const traf of boxes(moof.body).filter((b) => b.type === "traf")) {
      const [tfhd, tfdt, ...truns] = boxes(traf.body)
      const id = tfhd.body.readUInt32BE(4)
      const steady = tfhd.body.readUInt32BE(0) & 8 ? tfhd.body.readUInt32BE(8) : null
      let time = Number(tfdt.body.readBigUInt64BE(4))
      for (const { type, body } of truns) {
        assert.equal(type, "trun")
        const flags = body.readUInt32BE(0) & 0xffffff
        let from = moof.at + body.readInt32BE(8)
        let at = 12
        for (let n = body.readUInt32BE(4); n > 0; n--) {
          const next = () => body.readUInt32BE((at += 4) - 4)
          const duration = flags & 0x100 ? next() : steady
          const size = next()
          const key = flags & 0x400 ? next() === 0x02000000 : true
          const shift = flags & 0x800 ? next() : 0
          tracks[id].push({ time, shift, key, data: bytes.subarray(from, from + size) })
          from += size
          time += duration
        }
        assert.equal(at, body.length)
      }
    }
  }
  return tracks
}

test("every sample is the film's own, in order and at its time", async () => {
  const { file, places } = film()
  await served(file, async (fast, read) => {
    const whole = await read(0, fast.size - 1)
    assert.equal(whole.length, fast.size)
    assert.ok(fast.header.length < 2048, "the player starts with little to read")
    const tracks = play(whole)
    assert.equal(tracks[1].length, FRAMES)
    assert.equal(tracks[2].length, SOUNDS)
    tracks[1].forEach((sample, i) => {
      const { at, size } = places.video[i]
      assert.deepEqual([sample.time, sample.shift, sample.key], [i * 1000, 2000, i % KEY_EVERY === 0])
      assert.deepEqual(sample.data, file.subarray(at, at + size))
    })
    tracks[2].forEach((sample, i) => {
      const { at, size } = places.audio[i]
      assert.equal(sample.time, i * 1000)
      assert.deepEqual(sample.data, file.subarray(at, at + size))
    })
  })
})

test("the index leads to pieces starting on a keyframe", async () => {
  await served(film().file, async (fast, read) => {
    const whole = await read(0, fast.size - 1)
    const top = boxes(whole)
    const sidx = top.find((b) => b.type === "sidx")
    let at = sidx.at + sidx.size
    let time = 0
    const count = sidx.body.readUInt16BE(30)
    assert.equal(count, fast.pieces.length)
    for (let i = 0; i < count; i++) {
      const moof = top.find((b) => b.at === at)
      assert.equal(moof?.type, "moof")
      const [first] = play(whole.subarray(at))[1]
      assert.ok(first.key)
      if (i) assert.equal(first.time + first.shift, time)
      at += sidx.body.readUInt32BE(32 + i * 12)
      time += sidx.body.readUInt32BE(36 + i * 12)
    }
    assert.equal(at, whole.length)
  })
})

test("any range is the same bytes as the whole", async () => {
  await served(film().file, async (fast, read) => {
    const whole = await read(0, fast.size - 1)
    const second = fast.pieces[1]
    for (const [start, end] of [[0, 0], [10, fast.header.length + 3], [second.start - 1, second.start], [second.start + 5, second.start + second.head + 9], [second.start + second.head, fast.size - 1], [fast.size - 1, fast.size - 1]]) {
      assert.deepEqual(await read(start, end), whole.subarray(start, end + 1), `${start}-${end}`)
    }
  })
})

test("a track that starts later does so here too", async () => {
  await served(film({ edits: [[20, -1], [SECONDS * 1000, 0]] }).file, async (fast, read) => {
    const tracks = play(await read(0, fast.size - 1))
    assert.equal(tracks[2][0].time, 1000) // 20 ms at 50000 per second
    assert.equal(tracks[1][0].time, 0)
  })
})

test("what isn't as expected is served as it is", async () => {
  await served(film({ fragmented: true }).file, (fast) => assert.equal(fast, null))
  await served(film({ edits: [[1000, 0], [1000, 5000]] }).file, (fast) => assert.equal(fast, null))
  await served(Buffer.from("not a film at all, just text"), (fast) => assert.equal(fast, null))
  const cut = film().file
  await assert.rejects(served(cut.subarray(0, cut.length - 40).fill(0xff, cut.length - 5000), () => {}).then((r) => (r === undefined ? Promise.reject(new Error("null")) : r)))
})
