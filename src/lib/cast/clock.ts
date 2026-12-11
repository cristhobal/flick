// The hub's clock, seen from this device (NTP-style).
//
// Each ping records when it left (c) and came back (here); the hub stamped its
// own time (s) in between. Assuming the trip is symmetric, the hub's clock was s
// when ours read c + rtt/2. Of the last samples, the one with the shortest round
// trip has the least room for asymmetry, so its offset is used: on a home Wi‑Fi
// network the best of eight is typically within a few milliseconds.
//
// Our side uses performance.now(): monotonic, unaffected by the wall clock being
// set (the TV box boots with a stale date until NTP fixes it).

interface Sample {
  rtt: number
  offset: number
}

const KEEP = 8

export class CastClock {
  private samples: Sample[] = []
  private nextId = 1
  private pending = new Map<number, number>()

  /** A ping to send ({type:"time"}). */
  ping() {
    const id = this.nextId++
    const c = performance.now()
    this.pending.set(id, c)
    if (this.pending.size > 32) this.pending.delete(this.pending.keys().next().value as number)
    return { type: "time", id, c }
  }

  /** The hub's answer to one of our pings. */
  pong(message: { id: number; c: number; s: number }) {
    const sent = this.pending.get(message.id)
    if (sent === undefined) return
    this.pending.delete(message.id)
    const back = performance.now()
    const rtt = back - sent
    this.samples.push({ rtt, offset: message.s - (sent + rtt / 2) })
    if (this.samples.length > KEEP) this.samples.shift()
  }

  get synced() {
    return this.samples.length >= 3
  }

  /** Round trip of the sample in use (ms), for the status line. */
  get rtt() {
    return this.best()?.rtt ?? Infinity
  }

  private best() {
    let best: Sample | null = null
    for (const sample of this.samples) if (!best || sample.rtt < best.rtt) best = sample
    return best
  }

  /** The hub's clock now (ms). */
  now() {
    return performance.now() + (this.best()?.offset ?? 0)
  }

  reset() {
    this.samples = []
    this.pending.clear()
  }
}
