package dev.vicio.tv

import android.net.Uri
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.util.LruCache
import android.webkit.WebResourceResponse
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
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
 *
 * Most of it is on its way before there is a page: [begin] asks the PC for the same as the
 * last time (the PC keeps the list) as the app starts. An image the page wants and is still
 * coming, it waits for ([Arriving]) rather than getting it somewhere else.
 */
class Artwork {
    /** The library's: some 25 MB. */
    private val library = ConcurrentHashMap<String, ByteArray>()

    /** Those of the actors on the title last opened: the oldest make room for the new. */
    private val passing = object : LruCache<String, ByteArray>(PASSING_BYTES) {
        override fun sizeOf(key: String, value: ByteArray) = value.size
    }
    private val executor = Executors.newFixedThreadPool(3) { task -> Thread(task, "artwork") }

    /** Asked for and not here yet. Guarded by [arrivals], told of every change. */
    private val coming = HashSet<String>()
    private val arrivals = Object()

    private fun find(path: String): ByteArray? = library[path] ?: passing.get(path)

    private fun settled(paths: Collection<String>) = synchronized(arrivals) {
        coming.removeAll(paths.toSet())
        arrivals.notifyAll()
    }

    /** Waits until [path] is here or isn't coming any more. */
    private fun await(path: String): ByteArray? {
        val limit = SystemClock.elapsedRealtime() + TIMEOUT_MS
        synchronized(arrivals) {
            while (path in coming) {
                val left = limit - SystemClock.elapsedRealtime()
                if (left <= 0) break
                arrivals.wait(left)
            }
        }
        return find(path)
    }

    /** As the app starts: the library's artwork, the same as the last time, from [server]. */
    fun begin(server: String) {
        executor.execute {
            // Behind the WebView, which is starting at the same time: the page came later otherwise.
            Process.setThreadPriority(EARLY_PRIORITY)
            var listed = emptyList<String>()
            try {
                fetch(server, "?again", emptyList()) { image, path ->
                    if (path.isEmpty()) {
                        val list = org.json.JSONArray(String(image ?: return@fetch))
                        listed = List(list.length()) { list.getString(it) }
                        synchronized(arrivals) { coming.addAll(listed) }
                    } else {
                        if (image != null) library[path] = image
                        settled(listOf(path))
                    }
                }
            } catch (error: Exception) {
                Log.w(TAG, "early artwork: ${error.message}")
            } catch (error: OutOfMemoryError) {
                Log.w(TAG, "early artwork: no memory for more")
            }
            Process.setThreadPriority(Process.THREAD_PRIORITY_DEFAULT)
            settled(listed)
            Log.i(TAG, "early artwork: ${library.size} of ${listed.size}")
        }
    }

    /**
     * Gets [paths] ("/w342/abc.jpg") from the PC at [server]. [progress] is told how many
     * are settled, and at the end whether that was all: the page loads the rest itself.
     */
    fun load(server: String, paths: List<String>, keep: Boolean, progress: (settled: Int, ended: Boolean) -> Unit) {
        // Before returning: from now on the page waits for these instead of asking TMDB.
        val missing: List<String>
        val awaited: List<String>
        synchronized(arrivals) {
            val absent = paths.filter { find(it) == null }.distinct()
            awaited = absent.filter { it in coming }
            missing = absent - awaited.toSet()
            coming.addAll(missing)
        }
        executor.execute {
            var settled = paths.size - missing.size - awaited.size
            progress(settled, false)
            fun get(wanted: List<String>) {
                if (wanted.isEmpty()) return
                try {
                    fetch(server, if (keep) "" else "?once", wanted) { image, path ->
                        if (image != null) if (keep) library[path] = image else passing.put(path, image)
                        settled(listOf(path))
                        settled++
                        progress(settled, false)
                    }
                } catch (error: Exception) {
                    Log.w(TAG, "artwork: ${error.message}")
                } catch (error: OutOfMemoryError) {
                    Log.w(TAG, "artwork: no memory for more")
                }
                settled(wanted)
            }
            get(missing)
            val lost = awaited.filter { path ->
                (await(path) == null).also { if (!it) progress(++settled, false) }
            }
            get(lost)
            progress(settled, true)
        }
    }

    /**
     * Straight from the socket into each image: HttpURLConnection copied those 25 MB three
     * times over, a second of the box's time while the page is loading. HTTP/1.0, so that
     * the answer is just the bytes until the end.
     */
    private fun fetch(server: String, query: String, paths: List<String>, onImage: (ByteArray?, String) -> Unit) {
        val url = URL(server)
        val port = if (url.port > 0) url.port else url.defaultPort
        Socket().use { socket ->
            socket.receiveBufferSize = 512 * 1024
            socket.soTimeout = TIMEOUT_MS
            socket.connect(InetSocketAddress(url.host, port), TIMEOUT_MS)
            val body = org.json.JSONArray(paths).toString().toByteArray()
            val head = "POST /api/artwork$query HTTP/1.0\r\nHost: ${url.host}:$port\r\n" +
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
        val image = find(path)
        val stream = when {
            image != null -> ByteArrayInputStream(image)
            synchronized(arrivals) { path in coming } -> Arriving(path, url)
            else -> return null
        }
        return WebResourceResponse(
            if (path.endsWith(".png")) "image/png" else "image/jpeg", null, 200, "OK",
            mapOf("Cache-Control" to "public, max-age=31536000", "Access-Control-Allow-Origin" to "*"),
            stream,
        )
    }

    /**
     * An image on its way: whoever reads it waits for it (the WebView reads each one on a
     * thread of its own). If the PC couldn't get it, from TMDB.
     */
    private inner class Arriving(private val path: String, private val url: Uri) : InputStream() {
        private val source by lazy {
            await(path)?.let(::ByteArrayInputStream) ?: URL(url.toString()).openConnection().run {
                connectTimeout = TIMEOUT_MS
                readTimeout = TIMEOUT_MS
                getInputStream()
            }
        }

        override fun read() = source.read()
        override fun read(bytes: ByteArray, offset: Int, length: Int) = source.read(bytes, offset, length)
        /** Not known yet: 0 is "ask by reading" for the WebView. */
        override fun available() = 0
    }

    fun shutdown() {
        executor.shutdownNow()
        synchronized(arrivals) {
            coming.clear()
            arrivals.notifyAll()
        }
        library.clear()
        passing.evictAll()
    }

    companion object {
        /** Just above Android's background group, which gets hardly any time at all. */
        const val EARLY_PRIORITY = Process.THREAD_PRIORITY_BACKGROUND - 1
        private const val TAG = MainActivity.TAG
        private const val TMDB_HOST = "image.tmdb.org"
        private const val TMDB_ROOT = "/t/p"
        private const val PASSING_BYTES = 12 * 1024 * 1024
        private const val MAX_IMAGE_BYTES = 8 * 1024 * 1024
        private const val TIMEOUT_MS = 15_000
    }
}
