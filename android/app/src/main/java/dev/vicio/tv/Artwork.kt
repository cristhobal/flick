package dev.vicio.tv

import android.net.Uri
import android.util.Log
import android.util.LruCache
import android.webkit.WebResourceResponse
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * The library's artwork, in memory while the app is open: nothing goes to the box's
 * storage. The page asks for it during its opening (src/lib/tv-preload.ts), the PC sends
 * it all in one answer (scripts/artwork-pack.mjs) and from then on the WebView gets those
 * images from here. Loading them in the page itself, 700 requests, took the box 20 s.
 */
class Artwork {
    /** The library's: some 25 MB. */
    private val library = ConcurrentHashMap<String, ByteArray>()

    /** Those of the actors on the title last opened: the oldest make room for the new. */
    private val passing = object : LruCache<String, ByteArray>(PASSING_BYTES) {
        override fun sizeOf(key: String, value: ByteArray) = value.size
    }
    private val executor = Executors.newFixedThreadPool(2) { task -> Thread(task, "artwork") }

    /**
     * Gets [paths] ("/w342/abc.jpg") from the PC at [server]. [progress] is told how many
     * are settled, and at the end whether that was all: the page loads the rest itself.
     */
    fun load(server: String, paths: List<String>, keep: Boolean, progress: (settled: Int, ended: Boolean) -> Unit) {
        executor.execute {
            val missing = paths.filter { !library.containsKey(it) && (keep || passing.get(it) == null) }
            var settled = paths.size - missing.size
            try {
                if (missing.isNotEmpty()) {
                    fetch(server, missing, keep) { image, path ->
                        if (image != null) if (keep) library[path] = image else passing.put(path, image)
                        settled++
                        progress(settled, false)
                    }
                }
            } catch (error: Exception) {
                Log.w(TAG, "artwork: ${error.message}")
            } catch (error: OutOfMemoryError) {
                Log.w(TAG, "artwork: no memory for more")
            }
            progress(settled, true)
        }
    }

    /**
     * Straight from the socket into each image: HttpURLConnection copied those 25 MB three
     * times over, a second of the box's time while the page is loading. HTTP/1.0, so that
     * the answer is just the bytes until the end.
     */
    private fun fetch(server: String, paths: List<String>, keep: Boolean, onImage: (ByteArray?, String) -> Unit) {
        val url = URL(server)
        val port = if (url.port > 0) url.port else url.defaultPort
        Socket().use { socket ->
            socket.receiveBufferSize = 512 * 1024
            socket.soTimeout = TIMEOUT_MS
            socket.connect(InetSocketAddress(url.host, port), TIMEOUT_MS)
            val body = org.json.JSONArray(paths).toString().toByteArray()
            val head = "POST /api/artwork${if (keep) "" else "?once"} HTTP/1.0\r\nHost: ${url.host}:$port\r\n" +
                "Content-Type: application/json\r\nContent-Length: ${body.size}\r\n\r\n"
            socket.getOutputStream().write(head.toByteArray() + body)
            // Its own reads are small (names and sizes); the images go past its buffer.
            val input = DataInputStream(BufferedInputStream(socket.getInputStream(), 8 * 1024))
            val status = readLine(input)
            if (!status.contains(" 200 ")) throw IOException("the PC answered $status")
            while (readLine(input).isNotEmpty()) Unit
            while (true) {
                val nameLength = try {
                    input.readUnsignedShort()
                } catch (_: EOFException) {
                    break
                }
                val path = String(ByteArray(nameLength).also(input::readFully))
                val size = input.readInt()
                if (size < 0 || size > MAX_IMAGE_BYTES) throw IOException("not an image: $size bytes")
                onImage(if (size == 0) null else ByteArray(size).also(input::readFully), path)
            }
        }
    }

    private fun readLine(input: DataInputStream): String {
        val line = StringBuilder()
        while (line.length < 4096) {
            val char = input.readByte().toInt().toChar()
            if (char == '\n') break
            if (char != '\r') line.append(char)
        }
        return line.toString()
    }

    /** The image a page asks TMDB for, if it's here. */
    fun response(url: Uri): WebResourceResponse? {
        if (url.host != TMDB_HOST) return null
        val path = url.path?.removePrefix(TMDB_ROOT) ?: return null
        val image = library[path] ?: passing.get(path) ?: return null
        return WebResourceResponse(
            if (path.endsWith(".png")) "image/png" else "image/jpeg", null, 200, "OK",
            mapOf("Cache-Control" to "public, max-age=31536000", "Access-Control-Allow-Origin" to "*"),
            ByteArrayInputStream(image),
        )
    }

    fun shutdown() {
        executor.shutdownNow()
        library.clear()
        passing.evictAll()
    }

    companion object {
        private const val TAG = MainActivity.TAG
        private const val TMDB_HOST = "image.tmdb.org"
        private const val TMDB_ROOT = "/t/p"
        private const val PASSING_BYTES = 12 * 1024 * 1024
        private const val MAX_IMAGE_BYTES = 8 * 1024 * 1024
        private const val TIMEOUT_MS = 15_000
    }
}
