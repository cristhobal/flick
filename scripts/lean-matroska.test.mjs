// The film without its fonts is the same film: same pictures, same index, fewer bytes.
import assert from "node:assert/strict"
import { mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { leanPieces, readLean } from "./lean-matroska.mjs"

test("cuts, corrections and the moved index, from any byte to any other", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vicio-lean-"))
  try {
    const path = join(dir, "film.mkv")
    const original = Buffer.from(Array.from({ length: 200 }, (_, i) => i))
    const file = await open(path, "w")
    await file.write(original)
    await file.close()
    const remap = { cuts: [[20, 59], [70, 79]], patches: [[4, Buffer.from([250, 251])], [62, Buffer.from([252])]], cues: [150, 169], cuesPrefix: Buffer.from([240, 241, 242]) }
    const film = { path, ...leanPieces({ size: 200, remap }) }
    const wanted = Buffer.from(original)
    wanted.set([250, 251], 4)
    wanted.set([252], 62)
    wanted.fill(0, 150, 170)
    wanted.set([240, 241, 242], 150)
    const lean = Buffer.concat([wanted.subarray(0, 20), wanted.subarray(60, 70), wanted.subarray(80)])
    assert.equal(film.size, lean.length)
    for (const [start, end] of [[0, film.size - 1], [0, 0], [5, 5], [3, 25], [19, 31], [110, 119], [101, 140], [film.size - 1, film.size - 1]]) {
      const chunks = []
      for await (const chunk of readLean(film, start, end)) chunks.push(chunk)
      assert.deepEqual([...Buffer.concat(chunks)], [...lean.subarray(start, end + 1)], `${start}-${end}`)
    }
    assert.equal(leanPieces({ size: 200, remap: { cuts: [[10, 20]], patches: [[15, Buffer.from([1])]], cues: null } }), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
