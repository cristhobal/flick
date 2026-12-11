package dev.flick.mobile

import android.os.SystemClock
import org.json.JSONObject

/**
 * The hub's clock, seen from this phone (same method as src/lib/cast/clock.ts
 * on the TV, so both map their clocks onto the same one).
 *
 * Each ping records when it left and came back; the hub stamped its time in
 * between. Assuming a symmetric trip, the hub read `s` when we read
 * `c + rtt/2`. Of the last samples, the shortest round trip leaves the least
 * room for asymmetry, so its offset is used. Our side is elapsedRealtime:
 * monotonic, and it keeps counting in deep sleep.
 */
class CastClock {
    private class Sample(val rtt: Double, val offset: Double)

    private val samples = ArrayDeque<Sample>()
    private val pending = HashMap<Int, Double>()
    private var nextId = 1

    private fun local() = SystemClock.elapsedRealtimeNanos() / 1e6

    @Synchronized
    fun ping(): JSONObject {
        val id = nextId++
        val c = local()
        pending[id] = c
        if (pending.size > 32) pending.remove(pending.keys.min())
        return JSONObject().put("type", "time").put("id", id).put("c", c)
    }

    @Synchronized
    fun pong(message: JSONObject) {
        val sent = pending.remove(message.optInt("id")) ?: return
        val rtt = local() - sent
        samples.addLast(Sample(rtt, message.optDouble("s") - (sent + rtt / 2)))
        while (samples.size > KEEP) samples.removeFirst()
    }

    val synced: Boolean
        @Synchronized get() = samples.size >= 3

    val rttMs: Double
        @Synchronized get() = samples.minByOrNull { it.rtt }?.rtt ?: Double.NaN

    /** The hub's clock now (ms). */
    @Synchronized
    fun now(): Double = local() + (samples.minByOrNull { it.rtt }?.offset ?: 0.0)

    /** How long until the hub's clock reads [hubTime] (ms, may be negative). */
    fun delayUntil(hubTime: Double): Long = (hubTime - now()).toLong()

    @Synchronized
    fun reset() {
        samples.clear()
        pending.clear()
    }

    private companion object {
        const val KEEP = 8
    }
}
