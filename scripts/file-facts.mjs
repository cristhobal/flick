// What is known about each file of the library (its tracks, its codecs, its index), kept
// from one run of the server to the next. Finding it out means reading here and there in
// the file, and on a hard drive that hadn't touched it in a while that was the longest
// wait of all when pressing play: 1.5 to 5 s, against 0.2 s the second time.
//
// Kept by path + size + date: a file replaced by another is read again. In .media-cache,
// as everything here can be found out again.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { existsSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"

const SAVE_DELAY_MS = 2000

export function factsStore(file = resolve(process.cwd(), ".media-cache", "file-facts.json")) {
  /** path → { signature, facts: { name: value } } */
  const known = new Map()
  /** "path name" → being found out now */
  const asking = new Map()
  let saving = null

  const loaded = readFile(file, "utf8").then(
    (text) => {
      for (const [path, entry] of Object.entries(JSON.parse(text))) {
        if (entry?.signature && entry.facts && !known.has(path)) known.set(path, entry)
      }
    }
  ).catch(() => {}) // the first run, or an unreadable file: found out again

  async function save() {
    // Files that are gone go too, unless their whole drive is what's missing.
    const there = [...known].filter(([path]) => existsSync(path))
    const kept = there.length > 0 ? there : [...known]
    await mkdir(dirname(file), { recursive: true })
    await writeFile(`${file}.tmp`, JSON.stringify(Object.fromEntries(kept)))
    await rename(`${file}.tmp`, file)
  }

  function saveSoon() {
    clearTimeout(saving)
    saving = setTimeout(() => save().catch(() => {}), SAVE_DELAY_MS)
    saving.unref?.()
  }

  /** `name` of `filePath`: what was found last time, or what `find` finds now. */
  async function fact(filePath, name, find) {
    await loaded
    const stats = statSync(filePath, { throwIfNoEntry: false })
    if (!stats) return find()
    const signature = `${stats.size}:${stats.mtimeMs}`
    const entry = known.get(filePath)
    if (entry?.signature === signature && name in entry.facts) return entry.facts[name]
    const key = `${signature} ${name} ${filePath}`
    if (asking.has(key)) return asking.get(key)
    const answer = Promise.resolve().then(find).then((value) => {
      let latest = known.get(filePath)
      if (latest?.signature !== signature) known.set(filePath, (latest = { signature, facts: {} }))
      latest.facts[name] = value
      saveSoon()
      return value
    }).finally(() => asking.delete(key))
    asking.set(key, answer)
    return answer
  }

  return { fact, save }
}
