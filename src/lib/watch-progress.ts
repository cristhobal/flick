// Where the viewer is in everything they watch, Netflix-style: a resume point per
// movie or episode (season, episode, exact second), which episodes are finished, and
// — from those two — what "Continue watching" and a series' Play/Resume button open.
//
// Rules (what every view reads, so the player, the cards, the detail pages and the
// "Continue watching" row always agree):
// - A resume point is saved while playing (every few seconds), on pause, on leaving
//   the player, on switching episodes and when the app closes (LocalVideoPlayer).
// - Starting an episode is activity too (recordPlaybackActivity): going back to E20
//   while E90 was in progress, or replaying an episode already watched, makes the
//   series open there at once — not only once 15 seconds have been played. Only a
//   series never watched before needs those seconds (opening something and backing
//   out straight away doesn't add a card).
// - Reaching the end (the last 5 %, or the last 20 s) also finishes it, even when
//   the player is left during the credits before the countdown ran out.
// - Finishing an episode (its end, its ending's countdown or "next episode" over the
//   ending) marks it watched AT THAT POINT and drops its resume point. Writes that
//   still come afterwards from that same stretch — the credits rolling on, the save
//   on leaving the player — are ignored: they used to bring the resume point back,
//   leaving a finished episode "in progress" for ever (and a series reopened on it).
//   Watching it again from earlier tracks it again as usual.
// - A resume point older than the episode's completion is stale and never counts.
// - Every write is stamped later than everything already stored (stamp()): the TV box
//   has no clock battery and boots in the past until the network sets its time, and
//   "most recent" must not depend on that.
// - A series opens on its most recent activity: the episode left mid-way (at its
//   second), or — when the last thing was finishing one — the next episode in order.
//   A series never started opens on its first episode; one finished entirely, too.
//
// Storage: localStorage (instant, offline), mirrored to the PC by progress-sync.ts
// (the WebView's storage belongs to one origin; the PC's copy survives a new address,
// cleared app data or another device). Deletions are kept as dated tombstones so a
// merge can't resurrect what was cleared.
const STORAGE_KEY = "flick-watch-progress"
const WATCHED_STORAGE_KEY = "flick-watched-episodes"
const CLEARED_STORAGE_KEY = "flick-watch-cleared"
// Fired on this tab whenever progress is written or cleared, so views showing a
// "Reproducir"/"Reanudar" label (detail page, hero, cards…) can refresh without
// a full reload. `storage` events only fire in *other* tabs, hence this.
export const WATCH_PROGRESS_EVENT = "flick:watch-progress"

// Ignore the first few seconds so opening something and immediately backing
// out doesn't leave a "continue watching" entry for it.
const MIN_PROGRESS_SECONDS = 15
// Once this close to the end (or within a flat tail margin, for short
// episodes), treat it as finished — drop it instead of remembering a resume
// point nobody would use.
const NEAR_END_RATIO = 0.95
const NEAR_END_MARGIN_SECONDS = 20
// Tombstones only need to outlive the slowest sync.
const TOMBSTONE_MAX_AGE_MS = 120 * 24 * 60 * 60 * 1000

export interface WatchProgressEntry {
  id: string
  seriesId?: string
  /** Which episode this entry is, when it is one — so a card can say "T1 · E3" without
   *  picking the id apart. Absent on standalone movies, and on entries written before
   *  this was recorded; for those, episodeRefOf recovers the numbers from the id. */
  season?: number
  episode?: number
  currentTime: number
  duration: number
  updatedAt: number
}

type ProgressMap = Record<string, WatchProgressEntry>

export interface WatchedEntry {
  id: string
  seriesId?: string
  season?: number
  episode?: number
  duration: number
  /** Where playback was when it counted as finished (the ending's start, or the end). */
  position?: number
  completedAt: number
}

type WatchedMap = Record<string, WatchedEntry>
type ClearedMap = Record<string, number>

/** Everything stored, as progress-sync.ts exchanges it with the PC. */
export interface WatchHistory {
  progress: ProgressMap
  watched: WatchedMap
  cleared: ClearedMap
}

// ---- storage ----

function readMap<T>(key: string): Record<string, T> {
  if (typeof window === "undefined") return {}
  try {
    const value = JSON.parse(window.localStorage.getItem(key) || "{}")
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

// The same for reading only (never changed by its caller): the text is parsed again
// just when it's another one. Every card on screen asks for its state (getWatchState).
const parsed = new Map<string, { text: string | null; map: Record<string, unknown> }>()

function peekMap<T>(key: string): Record<string, T> {
  if (typeof window === "undefined") return {}
  let text: string | null
  try {
    text = window.localStorage.getItem(key)
  } catch {
    return {}
  }
  const known = parsed.get(key)
  if (known && known.text === text) return known.map as Record<string, T>
  const map = readMap<T>(key)
  parsed.set(key, { text, map })
  return map
}

function writeMap(key: string, map: object) {
  try {
    window.localStorage.setItem(key, JSON.stringify(map))
  } catch {
    // Storage disabled/full — this write just won't persist.
  }
}

const readAll = () => readMap<WatchProgressEntry>(STORAGE_KEY)
const readWatched = () => readMap<WatchedEntry>(WATCHED_STORAGE_KEY)
const readCleared = () => readMap<number>(CLEARED_STORAGE_KEY)

// Writes made here, for progress-sync.ts to send to the PC.
type WriteListener = (changes: Partial<WatchHistory>) => void
const writeListeners = new Set<WriteListener>()

export function onWatchHistoryWrite(listener: WriteListener): () => void {
  writeListeners.add(listener)
  return () => writeListeners.delete(listener)
}

function changed(changes: Partial<WatchHistory>) {
  if (typeof window === "undefined") return
  for (const listener of writeListeners) listener(changes)
  window.dispatchEvent(new Event(WATCH_PROGRESS_EVENT))
}

function tombstone(ids: string[], at: number): ClearedMap {
  const cleared = readCleared()
  const added: ClearedMap = {}
  for (const id of ids) cleared[id] = added[id] = at
  for (const [id, time] of Object.entries(cleared)) {
    if (at - time > TOMBSTONE_MAX_AGE_MS) delete cleared[id]
  }
  writeMap(CLEARED_STORAGE_KEY, cleared)
  return added
}

// The time a write is stored with: now, or — when the clock is behind what's stored
// (the TV box starts at its build date until NTP sets it) — just after the newest
// stamp, so the latest activity is always the newest and nothing older outranks it.
function stamp(): number {
  let newestStored = 0
  for (const entry of Object.values(readAll())) newestStored = Math.max(newestStored, entry?.updatedAt || 0)
  for (const entry of Object.values(readWatched())) newestStored = Math.max(newestStored, entry?.completedAt || 0)
  for (const time of Object.values(readCleared())) newestStored = Math.max(newestStored, Number(time) || 0)
  return Math.max(Date.now(), newestStored + 1)
}

// ---- ids ----

// An episode's content id is built as `<seriesId>-s<season>e<episode>` with an optional
// `-<n>` disambiguator (see buildEpisodeMovie). Entries stored before season/episode were
// recorded carry the numbers only in there, so recover them from the id rather than make
// an existing resume point wait until it is watched again to get labelled.
const ID_EPISODE_RE = /-s(\d+)e(\d+(?:\.\d+)?)(?:-\d+)?$/i

function seriesIdOf(entry: { id: string; seriesId?: string }): string | undefined {
  if (entry.seriesId) return entry.seriesId
  const match = ID_EPISODE_RE.exec(entry.id)
  return match ? entry.id.slice(0, match.index) : undefined
}

/** Which episode a resume point refers to, or null for a standalone movie. */
export function episodeRefOf(
  entry: { id: string; season?: number; episode?: number } | null | undefined
): { season?: number; episode: number } | null {
  if (!entry) return null
  if (entry.episode != null) return { season: entry.season, episode: entry.episode }
  const match = ID_EPISODE_RE.exec(entry.id)
  return match ? { season: Number(match[1]), episode: Number(match[2]) } : null
}

// ---- writing ----

/** Completion is recorded separately from a resume point. */
export function markWatched(
  id: string,
  duration: number,
  seriesId?: string,
  episodeRef?: { season?: number; episode?: number },
  position?: number
) {
  if (!id || !Number.isFinite(duration) || duration <= 0) return
  const now = stamp()
  const watched = readWatched()
  const entry: WatchedEntry = {
    id,
    duration,
    seriesId,
    season: episodeRef?.season,
    episode: episodeRef?.episode,
    position: Number.isFinite(position) && position! > 0 ? Math.min(position!, duration) : duration,
    completedAt: now,
  }
  watched[id] = entry
  writeMap(WATCHED_STORAGE_KEY, watched)
  const progress = readAll()
  let cleared: ClearedMap = {}
  if (id in progress) {
    delete progress[id]
    writeMap(STORAGE_KEY, progress)
    cleared = tombstone([id], now)
  }
  changed({ watched: { [id]: entry }, cleared })
}

export function getWatched(id: string): WatchedEntry | null {
  return readWatched()[id] || null
}

function isNearEnd(currentTime: number, duration: number): boolean {
  if (duration <= 0) return false
  const remaining = duration - currentTime
  return remaining <= NEAR_END_MARGIN_SECONDS || currentTime / duration >= NEAR_END_RATIO
}

// `seriesId` should be the parent show's own id for an episode, and left
// unset for a standalone movie — it's what groups every episode of one series
// into a single "continue watching" card.
export function saveWatchProgress(
  id: string,
  currentTime: number,
  duration: number,
  seriesId?: string,
  episodeRef?: { season?: number; episode?: number }
) {
  if (!id || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime) || currentTime < 0) return
  const map = readAll()
  const existing = map[id]
  // Only an entry already being tracked follows the playhead back under the first
  // seconds (rewound to the start); a new one waits until they've been played.
  if (!existing && currentTime < MIN_PROGRESS_SECONDS) return
  // Finished, and still past the point where it counted as finished (the credits
  // rolling on, the save on leaving the player): not a place to resume from.
  const done = readWatched()[id]
  if (done && done.completedAt >= (existing?.updatedAt ?? 0) && currentTime >= (done.position ?? done.duration) - 1) return
  if (isNearEnd(currentTime, duration)) {
    // Played up to the end: finished here (its resume point goes, the series moves
    // on). Never from a lone save with nothing tracked before it.
    if (existing) markWatched(id, duration, seriesId ?? existing.seriesId, episodeRef ?? existing, currentTime)
    return
  }
  const now = stamp()
  const entry: WatchProgressEntry = {
    id,
    seriesId,
    season: episodeRef?.season,
    episode: episodeRef?.episode,
    currentTime,
    duration,
    updatedAt: now,
  }
  map[id] = entry
  writeMap(STORAGE_KEY, map)
  changed({ progress: { [id]: entry } })
}

export function clearWatchProgress(id: string) {
  const map = readAll()
  if (!(id in map)) return
  delete map[id]
  writeMap(STORAGE_KEY, map)
  changed({ cleared: tombstone([id], stamp()) })
}

/**
 * Playback of `id` started (or restarted, `reset`): it becomes the most recent
 * activity of its series, wherever it is and whatever was watched before — going
 * back to an earlier episode, or replaying one already watched, moves "Continue
 * watching" there at once. Its resume point is kept (an early `currentTime` of a
 * player still seeking to it doesn't erase it); `reset` puts it back at 0.
 * A title with no history yet isn't added: that waits for the first seconds
 * played (saveWatchProgress), so opening something and backing out adds no card.
 */
export function recordPlaybackActivity(
  id: string,
  currentTime: number,
  duration: number,
  seriesId?: string,
  episodeRef?: { season?: number; episode?: number },
  { reset = false }: { reset?: boolean } = {}
) {
  if (!id || !Number.isFinite(duration) || duration <= 0) return
  const map = readAll()
  const watched = readWatched()
  const done = watched[id]
  // Its resume point, unless finishing it came later (then it starts over).
  const existing = map[id] && (!done || done.completedAt < map[id].updatedAt) ? map[id] : undefined
  if (!existing && !done) {
    const series = seriesId ?? (map[id] ? seriesIdOf(map[id]) : undefined)
    const known = Boolean(map[id]) || Boolean(series && (
      Object.values(map).some((entry) => entry && seriesIdOf(entry) === series) ||
      Object.values(watched).some((entry) => entry && seriesIdOf(entry) === series)
    ))
    if (!known) return
  }
  const at = Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0
  const position = reset ? 0 : existing && at < MIN_PROGRESS_SECONDS ? existing.currentTime : at
  const entry: WatchProgressEntry = {
    id,
    seriesId: seriesId ?? existing?.seriesId,
    season: episodeRef?.season ?? existing?.season,
    episode: episodeRef?.episode ?? existing?.episode,
    currentTime: isNearEnd(position, duration) ? 0 : position,
    duration,
    updatedAt: stamp(),
  }
  map[id] = entry
  writeMap(STORAGE_KEY, map)
  changed({ progress: { [id]: entry } })
}

// ---- reading ----

/** Resume points that still count: not older than their episode's completion. */
function liveEntries(progress: ProgressMap = readAll(), watched: WatchedMap = readWatched()): WatchProgressEntry[] {
  return Object.values(progress).filter((entry) => {
    if (!entry || !entry.id || !(entry.duration > 0)) return false
    const done = watched[entry.id]
    return !done || done.completedAt < entry.updatedAt
  })
}

/** A real place to resume from, not just "it was opened" (recordPlaybackActivity). */
const resumable = (entry: WatchProgressEntry | null | undefined): boolean =>
  Boolean(entry && entry.currentTime >= MIN_PROGRESS_SECONDS)

/** Where to resume this movie or episode, or null to start it from the beginning. */
export function getWatchProgress(id: string): WatchProgressEntry | null {
  const entry = liveEntries().find((candidate) => candidate.id === id)
  return entry && resumable(entry) ? entry : null
}

// The resume state of a title as a browse/detail view sees it: a movie (or a
// specific episode) by its own id, a series by its most recent resume point.
// Completion remains available even after the resume point is cleared.
export interface WatchState {
  inProgress: boolean
  watched: boolean
  entry: WatchProgressEntry | null
  /** 0–1, or 0 when not started. */
  ratio: number
}

export function getWatchState(id: string): WatchState {
  const watchedMap = peekMap<WatchedEntry>(WATCHED_STORAGE_KEY)
  const watched = Boolean(watchedMap[id])
  const live = liveEntries(peekMap<WatchProgressEntry>(STORAGE_KEY), watchedMap)
  let entry = live.find((candidate) => candidate.id === id) || null
  if (!entry) {
    // A series: its newest resume point — unless finishing an episode came after it,
    // in which case it opens on the next episode (resolveSeriesTarget) and isn't
    // "in progress" any more.
    const resume = newest(live.filter((candidate) => seriesIdOf(candidate) === id), (candidate) => candidate.updatedAt)
    const finished = newest(
      Object.values(watchedMap).filter((candidate) => seriesIdOf(candidate) === id),
      (candidate) => candidate.completedAt
    )
    entry = resume && (!finished || resume.updatedAt >= finished.completedAt) ? resume : null
  }
  if (!entry) return { inProgress: false, watched, entry: null, ratio: 0 }
  return {
    // Opened but not played into yet: "Play" (from the start), on that episode.
    inProgress: resumable(entry),
    watched,
    entry,
    ratio: Math.min(1, Math.max(0, entry.currentTime / entry.duration)),
  }
}

function newest<T>(items: T[], time: (item: T) => number): T | undefined {
  let best: T | undefined
  for (const item of items) if (!best || time(item) > time(best)) best = item
  return best
}

/** One episode of a series, as the resume logic needs it. */
export interface EpisodeRef {
  id: string
  season?: number
  episode?: number
}

export type SeriesTargetKind = "resume" | "next" | "start" | "restart"

export interface SeriesTarget {
  /** The episode to open. */
  id: string
  /** resume: left mid-way · next: opens at its start — the one after the last
   *  finished, or the one last opened (a replay) · start: never watched · restart:
   *  every episode finished, back to the first. */
  kind: SeriesTargetKind
  /** The resume point, for "resume". */
  entry: WatchProgressEntry | null
  /** When the series was last watched (0 if never). */
  at: number
}

function episodeOrder(a: EpisodeRef, b: EpisodeRef): number {
  const ra = episodeRefOf(a)
  const rb = episodeRefOf(b)
  return (ra?.season ?? 1) - (rb?.season ?? 1) || (ra?.episode ?? 0) - (rb?.episode ?? 0)
}

/**
 * Which episode a series opens on, from its most recent activity (see the rules at
 * the top). `episodes`: the series' playable episodes, in any order.
 */
export function resolveSeriesTarget(seriesId: string, episodes: EpisodeRef[]): SeriesTarget | null {
  const ordered = [...episodes].sort(episodeOrder)
  if (ordered.length === 0) return null
  const ids = new Set(ordered.map((episode) => episode.id))
  const belongs = (entry: { id: string; seriesId?: string }) => ids.has(entry.id) || seriesIdOf(entry) === seriesId

  const resume = newest(liveEntries().filter(belongs), (entry) => entry.updatedAt)
  const finished = newest(Object.values(readWatched()).filter(belongs), (entry) => entry.completedAt)

  if (resume && ids.has(resume.id) && (!finished || resume.updatedAt >= finished.completedAt)) {
    return resumable(resume)
      ? { id: resume.id, kind: "resume", entry: resume, at: resume.updatedAt }
      : { id: resume.id, kind: "next", entry: null, at: resume.updatedAt }
  }
  if (finished) {
    const position = ordered.findIndex((episode) => episode.id === finished.id)
    // The finished one may not be on disk any more: place it by its numbers.
    const after = position >= 0
      ? ordered[position + 1]
      : ordered.find((episode) => episodeOrder(episode, finished) > 0)
    if (after) {
      // Its own older resume point, if any, is still where to pick it up.
      const own = getWatchProgress(after.id)
      return { id: after.id, kind: own ? "resume" : "next", entry: own, at: finished.completedAt }
    }
    return { id: ordered[0].id, kind: "restart", entry: null, at: finished.completedAt }
  }
  return { id: ordered[0].id, kind: "start", entry: null, at: 0 }
}

/** One card of "Continue watching". */
export interface ContinueEntry {
  /** The movie or episode the card opens. */
  id: string
  seriesId?: string
  kind: "resume" | "next"
  /** 0–1 of the card's progress bar. */
  ratio: number
  updatedAt: number
}

/**
 * "Continue watching": every movie left mid-way, and one card per series on the
 * episode it would open (resume or next) — not series finished entirely or never
 * started. Newest first. `episodesOf` gives a series' playable episodes (the
 * catalog), or nothing when the series isn't in it.
 */
export function listContinueWatching(episodesOf: (seriesId: string) => EpisodeRef[] | null | undefined): ContinueEntry[] {
  const items: ContinueEntry[] = []
  const series = new Set<string>()
  for (const entry of liveEntries()) {
    const seriesId = seriesIdOf(entry)
    if (seriesId) series.add(seriesId)
    else if (resumable(entry)) items.push({ id: entry.id, kind: "resume", ratio: entry.currentTime / entry.duration, updatedAt: entry.updatedAt })
  }
  for (const entry of Object.values(readWatched())) {
    const seriesId = seriesIdOf(entry)
    if (seriesId) series.add(seriesId)
  }
  for (const seriesId of series) {
    const target = resolveSeriesTarget(seriesId, episodesOf(seriesId) || [])
    if (!target || (target.kind !== "resume" && target.kind !== "next")) continue
    items.push({
      id: target.id,
      seriesId,
      kind: target.kind,
      ratio: target.entry ? Math.min(1, target.entry.currentTime / target.entry.duration) : 0,
      updatedAt: Math.max(target.at, target.entry?.updatedAt ?? 0),
    })
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Resume points, one per series (its newest) plus movies. Kept for older callers. */
export function listWatchProgress(): WatchProgressEntry[] {
  const bySeries = new Map<string, WatchProgressEntry>()
  const standalone: WatchProgressEntry[] = []
  for (const entry of liveEntries()) {
    if (!resumable(entry)) continue
    const seriesId = seriesIdOf(entry)
    if (!seriesId) standalone.push(entry)
    else if ((bySeries.get(seriesId)?.updatedAt ?? -1) < entry.updatedAt) bySeries.set(seriesId, entry)
  }
  return [...standalone, ...bySeries.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

// ---- sync (progress-sync.ts) ----

export function readWatchHistory(): WatchHistory {
  return { progress: readAll(), watched: readWatched(), cleared: readCleared() }
}

/**
 * Folds another copy of the history (the PC's) into this one: per title the newest
 * write wins, and a resume point is dropped when a newer tombstone says it was
 * cleared. Returns whether anything here changed.
 */
export function mergeWatchHistory(remote: Partial<WatchHistory>): boolean {
  const progress = readAll()
  const watched = readWatched()
  const cleared = readCleared()
  let dirty = false
  for (const [id, time] of Object.entries(remote.cleared || {})) {
    if (typeof time === "number" && time > (cleared[id] ?? 0)) {
      cleared[id] = time
      dirty = true
    }
  }
  for (const [id, entry] of Object.entries(remote.watched || {})) {
    if (!entry || typeof entry.completedAt !== "number") continue
    if (entry.completedAt > (watched[id]?.completedAt ?? 0)) {
      watched[id] = entry
      dirty = true
    }
  }
  for (const [id, entry] of Object.entries(remote.progress || {})) {
    if (!entry || typeof entry.updatedAt !== "number" || !(entry.duration > 0)) continue
    if (entry.updatedAt > (progress[id]?.updatedAt ?? 0) && entry.updatedAt > (cleared[id] ?? 0)) {
      progress[id] = entry
      dirty = true
    }
  }
  for (const [id, entry] of Object.entries(progress)) {
    if ((cleared[id] ?? 0) >= entry.updatedAt) {
      delete progress[id]
      dirty = true
    }
  }
  if (!dirty) return false
  writeMap(STORAGE_KEY, progress)
  writeMap(WATCHED_STORAGE_KEY, watched)
  writeMap(CLEARED_STORAGE_KEY, cleared)
  if (typeof window !== "undefined") window.dispatchEvent(new Event(WATCH_PROGRESS_EVENT))
  return true
}
