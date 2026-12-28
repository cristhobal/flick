// The slow, whole reading of a film that background work is fed with.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { feed, readsStraight } from "./paced-read.mjs"

const MB = 1024 * 1024
async function film(t, size) {
  const folder = await mkdtemp(join(tmpdir(), "vicio-paced-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const path = join(folder, "film.mkv")
  const bytes = randomBytes(size)
  await writeFile(path, bytes)
  return { path, bytes }
}

test("every byte arrives, in order, and no faster than asked", async (t) => {
  const { path, bytes } = await film(t, 9 * MB + 17)
  const sink = new PassThrough()
  const got = []
  sink.on("data", (chunk) => got.push(chunk))
  const started = Date.now()
  await feed(sink, path, 20 * MB)
  assert.ok(Buffer.concat(got).equals(bytes))
  assert.ok(Date.now() - started >= 380, `took ${Date.now() - started} ms`)
  assert.equal(sink.writableEnded, true)
})

test("it stops when the process goes, even one that had stopped reading", async (t) => {
  const { path } = await film(t, 9 * MB)
  const sink = new PassThrough() // nobody reads it: it fills up
  const feeding = feed(sink, path, 1000 * MB)
  setTimeout(() => sink.destroy(), 50)
  await feeding
  assert.equal(sink.destroyed, true)
})

test("a broken pipe is not an error; a missing film is", async (t) => {
  const { path } = await film(t, 9 * MB)
  const sink = new PassThrough()
  sink.resume()
  setTimeout(() => sink.destroy(new Error("EPIPE")), 20)
  await feed(sink, path, 10 * MB)
  await assert.rejects(feed(new PassThrough(), `${path}.no`))
})

test("an MP4 isn't read this way: its index can be at the end", () => {
  assert.deepEqual(["a.mkv", "a.M2TS", "a.mp4", "a.mov"].map(readsStraight), [true, true, false, false])
})
