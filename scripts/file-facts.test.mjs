// What is found out about a file is found out once.
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { factsStore } from "./file-facts.mjs"

test("kept between runs, asked once, and found again when the file changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vicio-facts-"))
  try {
    const [film, gone, kept] = ["film.mkv", "gone.mkv", "facts.json"].map((name) => join(dir, name))
    await Promise.all([writeFile(film, "one"), writeFile(gone, "x")])
    let asked = 0
    const find = async () => ({ tracks: ++asked })
    const first = factsStore(kept)
    assert.deepEqual(await Promise.all([first.fact(film, "probe", find), first.fact(film, "probe", find)]), [{ tracks: 1 }, { tracks: 1 }])
    await first.fact(gone, "probe", async () => 1)
    await assert.rejects(first.fact(film, "bad", async () => { throw new Error("unreadable") }))
    await rm(gone)
    await first.save()
    assert.deepEqual(Object.keys(JSON.parse(await readFile(kept, "utf8"))), [film])

    const second = factsStore(kept)
    assert.deepEqual(await second.fact(film, "probe", find), { tracks: 1 })
    assert.equal(await second.fact(film, "bad", async () => false), false) // a failure isn't kept
    await writeFile(film, "another")
    await utimes(film, new Date(), new Date(Date.now() + 5000))
    assert.deepEqual(await second.fact(film, "probe", find), { tracks: 2 })
    assert.equal(asked, 2)

    await writeFile(kept, "{ cut")
    assert.deepEqual(await factsStore(kept).fact(film, "probe", find), { tracks: 3 })
  } finally {
    await new Promise((done) => setTimeout(done, 2200)) // its own save, before the folder goes
    await rm(dir, { recursive: true, force: true })
  }
})
