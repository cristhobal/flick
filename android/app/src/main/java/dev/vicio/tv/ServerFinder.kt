package dev.vicio.tv

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Finds the VICIO dev server (`pnpm dev:host`) on the home network.
 *
 * The last server found is tried first (one quick request). Otherwise every
 * address of the local /24 network is tried on Astro's ports with a short
 * connect timeout, in parallel (~1–2 s), and a candidate only counts if it
 * answers VICIO's own `/api/local-prefs` endpoint. Results come back on the
 * main thread.
 */
class ServerFinder(private val context: Context) {

    private val prefs = context.getSharedPreferences("vicio", Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val pool = Executors.newFixedThreadPool(64)

    /** The PC the last time, whether or not it's there now. */
    fun last(): String? = prefs.getString(KEY_SERVER, null)

    fun findSaved(done: (String?) -> Unit) {
        pool.execute {
            val saved = prefs.getString(KEY_SERVER, null)
            val found = saved?.takeIf(::isVicio)
            main.post { done(found) }
        }
    }

    fun find(done: (String?) -> Unit) {
        Thread {
            // (The app may be closed meanwhile: shutdown() leaves the scan without its threads.)
            val found = runCatching { prefs.getString(KEY_SERVER, null)?.let(::askPatiently) ?: scan() }.getOrNull()
            if (found != null) prefs.edit().putString(KEY_SERVER, found).apply()
            main.post { done(found) }
        }.start()
    }

    /**
     * [saved] if it's VICIO. A PC that takes the connection and doesn't answer is there and
     * busy — just switched on, it gets the library's artwork ready — so it's worth waiting
     * for; without anyone at the door there is nothing to wait for.
     */
    private fun askPatiently(saved: String): String? {
        val url = runCatching { URL(saved) }.getOrNull() ?: return null
        val limit = System.currentTimeMillis() + BUSY_BUDGET_MS
        do {
            if (isVicio(saved)) return saved
        } while (System.currentTimeMillis() < limit && portOpen(url.host, url.port))
        return null
    }

    private fun scan(): String? {
        val self = MainActivity.localAddress(context) ?: return null
        val bytes = self.address
        val prefix = "${bytes[0].toInt() and 255}.${bytes[1].toInt() and 255}.${bytes[2].toInt() and 255}"
        val own = bytes[3].toInt() and 255
        val started = System.currentTimeMillis()
        val completion = ExecutorCompletionService<String?>(pool)
        var pending = 0
        for (port in PORTS) {
            for (host in 1..254) {
                if (host == own) continue
                val address = "$prefix.$host"
                completion.submit {
                    if (portOpen(address, port)) "http://$address:$port/".takeIf(::isVicio) else null
                }
                pending++
            }
        }
        val deadline = started + SCAN_BUDGET_MS
        while (pending > 0) {
            val wait = deadline - System.currentTimeMillis()
            if (wait <= 0) break
            val result = completion.poll(wait, TimeUnit.MILLISECONDS) ?: break
            pending--
            val url = runCatching { result.get() }.getOrNull()
            if (url != null) {
                Log.i(MainActivity.TAG, "found $url in ${System.currentTimeMillis() - started} ms")
                return url
            }
        }
        Log.i(MainActivity.TAG, "no VICIO server on $prefix.0/24 (${System.currentTimeMillis() - started} ms)")
        return null
    }

    private fun portOpen(host: String, port: Int): Boolean = runCatching {
        Socket().use { it.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS) }
        true
    }.getOrDefault(false)

    private fun isVicio(base: String): Boolean = runCatching {
        val connection = URL("${base}api/local-prefs").openConnection() as HttpURLConnection
        connection.connectTimeout = CONNECT_TIMEOUT_MS
        connection.readTimeout = 2500
        try {
            connection.responseCode == 200 &&
                connection.inputStream.bufferedReader().use { it.readText() }.contains("\"prefs\"")
        } finally {
            connection.disconnect()
        }
    }.getOrDefault(false)

    fun shutdown() = pool.shutdownNow()

    private companion object {
        const val KEY_SERVER = "server"
        /** Astro dev server; it moves to the next port when one is taken. */
        val PORTS = listOf(4321, 4322)
        const val CONNECT_TIMEOUT_MS = 400
        const val SCAN_BUDGET_MS = 4000L
        const val BUSY_BUDGET_MS = 25_000L
    }
}
