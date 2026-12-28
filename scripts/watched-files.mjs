// Which films are being watched right now, so the work done ahead for them (subtitles,
// the seek bar's pictures: whole passes over a file of several GB) stops when nobody is
// watching them any more. It used to go on after the player closed, reading the same
// disk the next film was being read from, and keeping it busy when it was to be unplugged.

/** How long a film stays "watched" with nothing being read of it: a pause, a reload. */
const GRACE_MS = 2 * 60 * 1000
const SWEEP_MS = 15 * 1000

/** file → { readers: responses open now, last: when it was last read } */
const films = new Map()
/** ffmpeg at work → the file it works for */
const jobs = new Map()

function filmOf(filePath) {
  let film = films.get(filePath)
  if (!film) films.set(filePath, (film = { readers: 0, last: 0 }))
  return film
}

export function isWatched(filePath, now = Date.now()) {
  const film = films.get(filePath)
  return Boolean(film) && (film.readers > 0 || now - film.last < GRACE_MS)
}

/** Whether anything is: what can wait, waits. */
export const anyWatched = () => [...films.keys()].some((file) => isWatched(file))

function stopLeftJobs() {
  for (const [child, file] of jobs) if (!films.has(file)) child.kill("SIGKILL")
}

/** `filePath` is being read by a player: until `res` closes, and for a while after. */
export function watch(filePath, res = null) {
  const film = filmOf(filePath)
  film.last = Date.now()
  if (res && !res.destroyed) {
    film.readers++
    res.once("close", () => {
      film.readers--
      film.last = Date.now()
    })
  }
  // The viewer has moved on to this one: the others, if nobody reads them, are done with.
  for (const [file, other] of films) {
    if (file !== filePath && other.readers === 0) films.delete(file)
  }
  stopLeftJobs()
}

/** `child` works ahead for `filePath`: it goes when the film stops being watched. */
export function backgroundJob(filePath, child) {
  jobs.set(child, filePath)
  child.on("close", () => jobs.delete(child))
  return child
}

let turns = Promise.resolve()

/**
 * Whole passes over a film take turns: one at a time, in the order asked for. The films
 * live on a USB hard drive, and two passes at once don't share its speed, they lose it
 * (four together: 1 MB/s each), and the film being watched loses it with them.
 */
export function takeTurn(filePath, work) {
  const mine = turns.then(() => (isWatched(filePath) ? work() : undefined))
  turns = mine.catch(() => {})
  return mine
}

export function sweep(now = Date.now()) {
  for (const file of films.keys()) if (!isWatched(file, now)) films.delete(file)
  stopLeftJobs()
}
setInterval(sweep, SWEEP_MS).unref()
