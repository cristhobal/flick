import { beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import {
  clearWatchProgress, getWatched, getWatchProgress, getWatchState,
  listContinueWatching, listWatchProgress, markWatched, mergeWatchHistory,
  readWatchHistory, recordPlaybackActivity, resolveSeriesTarget, saveWatchProgress, WATCH_PROGRESS_EVENT,
} from "../src/lib/watch-progress.ts"

let storage
let setClock
beforeEach(() => {
  storage = new Map()
  const windowMock = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  })
  Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true })
  // A clock that always moves forward, so "newest wins" is deterministic.
  let now = 1_700_000_000_000
  Date.now = () => (now += 1000)
  setClock = (value) => { now = value }
})

// A two-season show as the catalog lists it (S1: 3 episodes, S2: 2).
const SHOW = "anime-271607"
const ep = (season, episode) => ({ id: `${SHOW}-s${season}e${episode}`, season, episode })
const EPISODES = [ep(1, 1), ep(1, 2), ep(1, 3), ep(2, 1), ep(2, 2)]
const episodesOf = (seriesId) => (seriesId === SHOW ? EPISODES : null)
const ref = (e) => ({ season: e.season, episode: e.episode })
const DURATION = 1437

/** What the player does when an episode ends over its ending card, then leaves. */
function finishOverEnding(e, at = 1350) {
  saveWatchProgress(e.id, at - 30, DURATION, SHOW, ref(e))
  markWatched(e.id, DURATION, SHOW, ref(e), at)
  // The credits keep playing a moment, then the player unmounts: both still save.
  saveWatchProgress(e.id, at + 5, DURATION, SHOW, ref(e))
  saveWatchProgress(e.id, at + 8, DURATION, SHOW, ref(e))
}

test("a partial episode is not marked watched; played up to its end it is", () => {
  saveWatchProgress("show-s1e1", 60, 1200, "show")
  assert.equal(getWatchState("show-s1e1").inProgress, true)
  assert.equal(getWatchState("show-s1e1").watched, false)
  // A lone save near the end with nothing tracked before it proves nothing.
  saveWatchProgress("show-s1e2", 1190, 1200, "show")
  assert.equal(getWatchState("show-s1e2").watched, false)
  // Played on into the credits and left there, before any countdown: finished.
  saveWatchProgress("show-s1e1", 1190, 1200, "show")
  assert.equal(getWatchState("show-s1e1").watched, true)
  assert.equal(getWatchProgress("show-s1e1"), null)
})

test("completion persists independently of resume progress and other episodes", () => {
  saveWatchProgress("show-s1e1", 100, 1200, "show")
  const changes = []
  window.addEventListener(WATCH_PROGRESS_EVENT, () => changes.push(getWatchState("show-s1e1")))
  markWatched("show-s1e1", 1200, "show", { season: 1, episode: 1 })
  assert.equal(changes.at(-1).watched, true)
  assert.equal(changes.at(-1).inProgress, false)
  assert.equal(getWatchProgress("show-s1e1"), null)
  assert.deepEqual(listWatchProgress(), [])
  assert.equal(getWatched("show-s1e1").season, 1)
  assert.equal(getWatched("show-s1e1").episode, 1)
  assert.equal(getWatchState("show-s1e2").watched, false)
  assert.equal(getWatchState("show").watched, false)
  // A fresh storage read, as after reopening the app, retains completion.
  assert.equal(JSON.parse(storage.get("flick-watched-episodes"))["show-s1e1"].id, "show-s1e1")
})

test("replaying and restarting do not erase an already watched episode", () => {
  markWatched("show-s1e1", 1200)
  saveWatchProgress("show-s1e1", 60, 1200)
  assert.equal(getWatchState("show-s1e1").inProgress, true)
  assert.equal(getWatchState("show-s1e1").watched, true)
  clearWatchProgress("show-s1e1")
  assert.equal(getWatchState("show-s1e1").inProgress, false)
  assert.equal(getWatchState("show-s1e1").watched, true)
  saveWatchProgress("show-s1e1", 1200, 1200)
  assert.equal(getWatchState("show-s1e1").watched, true)
})

test("malformed history and unavailable storage do not break playback", () => {
  storage.set("flick-watched-episodes", "not json")
  assert.equal(getWatchState("show-s1e1").watched, false)
  markWatched("show-s1e1", 1200)
  assert.equal(getWatchState("show-s1e1").watched, true)
  window.localStorage.setItem = () => { throw new Error("Storage blocked") }
  assert.doesNotThrow(() => markWatched("show-s1e2", 1200))
  assert.doesNotThrow(() => clearWatchProgress("show-s1e1"))
})

test("unknown or invalid durations do not create completion records", () => {
  for (const duration of [0, -1, NaN, Infinity]) markWatched("show-s1e1", duration)
  assert.equal(getWatched("show-s1e1"), null)
})

// ---- Resume / Continue watching ----

test("reported bug: E1 finished, E2 left at minute 15 -> Continue watching resumes E2 at 15:00", () => {
  finishOverEnding(EPISODES[0])
  saveWatchProgress(EPISODES[1].id, 900, DURATION, SHOW, ref(EPISODES[1]))
  // E1 kept no resume point despite the saves after it was finished.
  assert.equal(getWatchProgress(EPISODES[0].id), null)
  assert.equal(getWatchState(EPISODES[0].id).watched, true)
  assert.equal(getWatchState(EPISODES[0].id).inProgress, false)
  const target = resolveSeriesTarget(SHOW, EPISODES)
  assert.equal(target.id, EPISODES[1].id)
  assert.equal(target.kind, "resume")
  assert.equal(target.entry.currentTime, 900)
  const row = listContinueWatching(episodesOf)
  assert.deepEqual(row.map((item) => [item.id, item.kind]), [[EPISODES[1].id, "resume"]])
  assert.ok(Math.abs(row[0].ratio - 900 / DURATION) < 1e-9)
  // The series' own Play/Resume button and card read the same episode.
  assert.equal(getWatchState(SHOW).entry.id, EPISODES[1].id)
  assert.equal(getWatchProgress(EPISODES[1].id).currentTime, 900)
})

test("old data with a stale resume point on a finished episode never wins", () => {
  saveWatchProgress(EPISODES[0].id, 1300, DURATION, SHOW, ref(EPISODES[0]))
  const progress = JSON.parse(storage.get("flick-watch-progress"))
  storage.set("flick-watched-episodes", JSON.stringify({
    [EPISODES[0].id]: { id: EPISODES[0].id, seriesId: SHOW, duration: DURATION, completedAt: progress[EPISODES[0].id].updatedAt + 1 },
  }))
  assert.equal(getWatchProgress(EPISODES[0].id), null)
  const target = resolveSeriesTarget(SHOW, EPISODES)
  assert.deepEqual([target.id, target.kind], [EPISODES[1].id, "next"])
})

test("finishing an episode moves the series to the next one, across seasons", () => {
  finishOverEnding(EPISODES[1])
  let target = resolveSeriesTarget(SHOW, EPISODES)
  assert.deepEqual([target.id, target.kind], [EPISODES[2].id, "next"])
  assert.deepEqual(listContinueWatching(episodesOf).map((item) => [item.id, item.kind, item.ratio]), [[EPISODES[2].id, "next", 0]])
  assert.equal(getWatchState(SHOW).inProgress, false) // "Play", on the next episode
  finishOverEnding(EPISODES[2])
  target = resolveSeriesTarget(SHOW, EPISODES)
  assert.deepEqual([target.id, target.kind], [EPISODES[3].id, "next"]) // S2E1
})

test("the next episode keeps its own earlier resume point", () => {
  saveWatchProgress(EPISODES[2].id, 400, DURATION, SHOW, ref(EPISODES[2]))
  finishOverEnding(EPISODES[1])
  const target = resolveSeriesTarget(SHOW, EPISODES)
  assert.deepEqual([target.id, target.kind, target.entry.currentTime], [EPISODES[2].id, "resume", 400])
})

test("a series never started opens on its first episode; one finished entirely too, and leaves the row", () => {
  assert.deepEqual(resolveSeriesTarget(SHOW, EPISODES), { id: EPISODES[0].id, kind: "start", entry: null, at: 0 })
  for (const e of EPISODES) finishOverEnding(e)
  assert.equal(resolveSeriesTarget(SHOW, EPISODES).kind, "restart")
  assert.equal(resolveSeriesTarget(SHOW, EPISODES).id, EPISODES[0].id)
  assert.deepEqual(listContinueWatching(episodesOf), [])
})

test("going back to an earlier episode: the most recent activity wins", () => {
  saveWatchProgress(EPISODES[2].id, 600, DURATION, SHOW, ref(EPISODES[2]))
  saveWatchProgress(EPISODES[0].id, 120, DURATION, SHOW, ref(EPISODES[0]))
  assert.equal(resolveSeriesTarget(SHOW, EPISODES).id, EPISODES[0].id)
  saveWatchProgress(EPISODES[2].id, 610, DURATION, SHOW, ref(EPISODES[2]))
  assert.equal(resolveSeriesTarget(SHOW, EPISODES).id, EPISODES[2].id)
  assert.equal(listContinueWatching(episodesOf).length, 1) // one card per series
})

test("rewatching a finished episode tracks it again, past its old finishing point too", () => {
  finishOverEnding(EPISODES[0])
  saveWatchProgress(EPISODES[0].id, 60, DURATION, SHOW, ref(EPISODES[0]))
  assert.equal(getWatchProgress(EPISODES[0].id).currentTime, 60)
  saveWatchProgress(EPISODES[0].id, 1360, DURATION, SHOW, ref(EPISODES[0]))
  assert.equal(getWatchProgress(EPISODES[0].id).currentTime, 1360)
  finishOverEnding(EPISODES[0])
  assert.equal(getWatchProgress(EPISODES[0].id), null)
})

test("an episode no longer on disk still points at the next one by its numbers", () => {
  finishOverEnding(EPISODES[1])
  const onDisk = EPISODES.filter((e) => e.id !== EPISODES[1].id)
  assert.equal(resolveSeriesTarget(SHOW, onDisk).id, EPISODES[2].id)
})

test("movies: resume point, cleared near the end, listed newest first", () => {
  saveWatchProgress("movie-1", 3000, 7000)
  saveWatchProgress("movie-2", 100, 5000)
  assert.deepEqual(listContinueWatching(episodesOf).map((item) => item.id), ["movie-2", "movie-1"])
  saveWatchProgress("movie-1", 6900, 7000)
  assert.equal(getWatchProgress("movie-1"), null)
  assert.deepEqual(listContinueWatching(episodesOf).map((item) => item.id), ["movie-2"])
  assert.deepEqual(listWatchProgress().map((item) => item.id), ["movie-2"])
})

test("history restored from the PC after local data is lost, without resurrecting cleared points", () => {
  finishOverEnding(EPISODES[0])
  saveWatchProgress(EPISODES[1].id, 900, DURATION, SHOW, ref(EPISODES[1]))
  saveWatchProgress("movie-1", 3000, 7000)
  clearWatchProgress("movie-1")
  const pc = JSON.parse(JSON.stringify(readWatchHistory()))
  storage.clear() // a new origin / cleared app data
  assert.equal(resolveSeriesTarget(SHOW, EPISODES).kind, "start")
  assert.equal(mergeWatchHistory(pc), true)
  const target = resolveSeriesTarget(SHOW, EPISODES)
  assert.deepEqual([target.id, target.kind, target.entry.currentTime], [EPISODES[1].id, "resume", 900])
  assert.equal(getWatchProgress("movie-1"), null)
  // A stale copy of a cleared point coming back from elsewhere stays cleared.
  const stale = { progress: { "movie-1": { id: "movie-1", currentTime: 2000, duration: 7000, updatedAt: 1 } } }
  assert.equal(mergeWatchHistory(stale), false)
  assert.equal(getWatchProgress("movie-1"), null)
  assert.equal(mergeWatchHistory(pc), false)
})

// ---- Last activity wins, whatever the episode order ----

// A long anime: E1..E100 in one season.
const LONG = "anime-long"
const lep = (n) => ({ id: `${LONG}-s1e${n}`, season: 1, episode: n })
const LONG_EPISODES = Array.from({ length: 100 }, (_, i) => lep(i + 1))
const longOf = (seriesId) => (seriesId === LONG ? LONG_EPISODES : null)
const play = (e, at) => saveWatchProgress(e.id, at, DURATION, LONG, ref(e))
const start = (e, at = 0) => recordPlaybackActivity(e.id, at, DURATION, LONG, ref(e))

test("watching E90, going back to E20: Continue watching moves to E20 at once, then at its minute", () => {
  for (let n = 1; n <= 89; n++) markWatched(lep(n).id, DURATION, LONG, ref(lep(n)))
  start(lep(90)); play(lep(90), 700)
  // E20 (already watched) opened again: it is the last activity even before 15 s.
  start(lep(20))
  let target = resolveSeriesTarget(LONG, LONG_EPISODES)
  assert.deepEqual([target.id, target.kind], [lep(20).id, "next"]) // opens at its start
  assert.equal(getWatchState(LONG).entry.id, lep(20).id)
  assert.equal(getWatchState(LONG).inProgress, false) // "Play", not "Resume" yet
  play(lep(20), 400)
  target = resolveSeriesTarget(LONG, LONG_EPISODES)
  assert.deepEqual([target.id, target.kind, target.entry.currentTime], [lep(20).id, "resume", 400])
  assert.deepEqual(listContinueWatching(longOf).map((item) => item.id), [lep(20).id])
  // Its history is kept: still watched, and E90 keeps its own resume point.
  assert.equal(getWatchState(lep(20).id).watched, true)
  assert.equal(getWatchProgress(lep(90).id).currentTime, 700)
  // Back to E90: it resumes where it was, and is the latest again.
  start(lep(90), 700)
  target = resolveSeriesTarget(LONG, LONG_EPISODES)
  assert.deepEqual([target.id, target.kind, target.entry.currentTime], [lep(90).id, "resume", 700])
})

test("leaving during the credits finishes the episode instead of falling back to an older one", () => {
  start(lep(90)); play(lep(90), 700)
  start(lep(20)); play(lep(20), 900)
  play(lep(20), 1420) // the credits, then Back — no countdown ran
  const target = resolveSeriesTarget(LONG, LONG_EPISODES)
  assert.deepEqual([target.id, target.kind], [lep(21).id, "next"]) // not E90
  assert.equal(getWatchState(lep(20).id).watched, true)
})

test("a player still seeking reports 0 at its first frame: the resume point is kept", () => {
  play(lep(5), 600)
  start(lep(5), 0)
  assert.equal(getWatchProgress(lep(5).id).currentTime, 600)
})

test("rewinding to the start of an episode in progress is saved too", () => {
  play(lep(5), 600)
  play(lep(5), 8)
  assert.equal(getWatchProgress(lep(5).id), null) // starts over next time
  assert.equal(resolveSeriesTarget(LONG, LONG_EPISODES).id, lep(5).id)
})

test("restart keeps the episode watched and the series on it", () => {
  markWatched(lep(3).id, DURATION, LONG, ref(lep(3)))
  start(lep(4)); play(lep(4), 500)
  recordPlaybackActivity(lep(4).id, 0, DURATION, LONG, ref(lep(4)), { reset: true })
  const target = resolveSeriesTarget(LONG, LONG_EPISODES)
  assert.deepEqual([target.id, target.kind], [lep(4).id, "next"])
  assert.equal(getWatchProgress(lep(4).id), null)
  assert.equal(getWatchState(lep(3).id).watched, true)
})

test("opening a series never watched and backing out adds no card", () => {
  start(lep(1))
  assert.deepEqual(listContinueWatching(longOf), [])
  recordPlaybackActivity("movie-9", 0, 7000)
  assert.deepEqual(listContinueWatching(longOf), [])
})

test("a clock behind what's stored (the TV box before NTP) still makes the latest activity win", () => {
  start(lep(1)); play(lep(50), 700)
  setClock(1_600_000_000_000) // months in the past
  start(lep(10)); play(lep(10), 300)
  const target = resolveSeriesTarget(LONG, LONG_EPISODES)
  assert.deepEqual([target.id, target.entry.currentTime], [lep(10).id, 300])
  markWatched(lep(10).id, DURATION, LONG, ref(lep(10)))
  assert.equal(resolveSeriesTarget(LONG, LONG_EPISODES).id, lep(11).id)
})

test("late writes from the episode left behind don't take the series back", () => {
  start(lep(30)); play(lep(30), 300)
  markWatched(lep(30).id, DURATION, LONG, ref(lep(30)), 1350)
  start(lep(31)) // autoplay
  play(lep(30), 1360) // the old player's last save, after the switch
  assert.equal(resolveSeriesTarget(LONG, LONG_EPISODES).id, lep(31).id)
})
