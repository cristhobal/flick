// Work done ahead for a film stops when nobody is watching it.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { backgroundJob, isWatched, sweep, takeTurn, watch } from "./watched-files.mjs"

const response = () => Object.assign(new EventEmitter(), { destroyed: false })
const job = () => Object.assign(new EventEmitter(), { killed: false, kill() { this.killed = true } })

test("a film left alone stops its work; one being read doesn't", () => {
  const res = response()
  watch("a", res)
  const work = backgroundJob("a", job())
  sweep(Date.now() + 60 * 60 * 1000)
  assert.equal(work.killed, false)
  res.emit("close")
  sweep(Date.now() + 1000)
  assert.equal(work.killed, false) // a pause, a seek
  assert.equal(isWatched("a"), true)
  sweep(Date.now() + 10 * 60 * 1000)
  assert.equal(work.killed, true)
  assert.equal(isWatched("a"), false)
})

test("opening another film stops the last one's at once, unless someone else watches it", () => {
  const other = response()
  watch("b")
  watch("c", other)
  const [forB, forC] = [backgroundJob("b", job()), backgroundJob("c", job())]
  watch("d")
  assert.deepEqual([forB.killed, forC.killed], [true, false])
})

test("whole passes go one at a time, and not for a film that was left", async () => {
  watch("e")
  const order = []
  const pass = (name, ms) => () => new Promise((done) => { order.push(`${name} in`); setTimeout(() => { order.push(`${name} out`); done(name) }, ms) })
  const results = await Promise.all([takeTurn("e", pass("one", 20)), takeTurn("left", pass("never", 1)), takeTurn("e", pass("two", 1))])
  assert.deepEqual(results, ["one", undefined, "two"])
  assert.deepEqual(order, ["one in", "one out", "two in", "two out"])
  await assert.rejects(takeTurn("e", () => Promise.reject(new Error("x"))))
  assert.equal(await takeTurn("e", pass("three", 1)), "three") // one that fails doesn't stop the rest
})
