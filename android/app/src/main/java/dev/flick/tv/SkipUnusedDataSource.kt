package dev.flick.tv

import android.net.Uri
import android.os.SystemClock
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap

/**
 * Opens big Matroska files fast: the parts of the file the extractor would only
 * read to throw away, or parse for nothing, are handed to it pre-digested.
 *
 * Blu-ray rips (La Nobleza de las Flores: 3.6 GB per episode) made the box wait
 * 20–55 s before the first frame, for two reasons found in its log:
 * - Attachments (the subtitles' fonts, ~90 MB) sit BEFORE the first cluster.
 *   ExoPlayer's MatroskaExtractor passes over an element it doesn't use by
 *   reading through it: every start downloaded all of it. Here those bytes come
 *   back as zeros from memory (the extractor never looks at them) and the network
 *   picks up again right after.
 * - The Cues (the seek index) list every subtitle line of 12 tracks: 313,145
 *   entries, of which 293 are the video's. The extractor builds its seek table
 *   from all of them (one per entry, whatever the track): ~35 s of parsing and
 *   garbage collection on the box. Here it reads the video's entries only, the
 *   ones a seek lands on anyway (they point at the clusters starting with a
 *   video keyframe); the rest of the element becomes a Void it skips.
 *
 * What to change comes from the file's own structure, read once per file: the
 * top-level elements before the first cluster, the SeekHead (where the Cues
 * are) and the Tracks (which one is the video). A file that doesn't parse as
 * expected is left exactly as it is.
 */
@OptIn(UnstableApi::class)
class SkipUnusedDataSource(private val upstream: DataSource, private val probe: DataSource) : DataSource {

    class Factory(private val upstream: DataSource.Factory) : DataSource.Factory {
        override fun createDataSource() = SkipUnusedDataSource(upstream.createDataSource(), upstream.createDataSource())
    }

    /**
     * One file's plan: zero-filled ranges, and the Cues element to rewrite. With [cuts]
     * (from the PC server only) those elements aren't served at all: the stream is the
     * file without them, [patches] laid over the original bytes (the Segment's size and
     * the SeekHead positions after the cuts) and the Cues' positions moved in
     * [cuesPrefix]. All ranges are positions in the original file.
     */
    private class Layout(
        val skips: List<LongRange>,
        val cues: LongRange?,
        val videoTrack: Long,
        val cuts: List<LongRange> = emptyList(),
        val patches: List<Pair<Long, ByteArray>> = emptyList(),
    ) {
        /** The rewritten Cues element (header, video cue points, Void header); zeros after it. */
        @Volatile var cuesPrefix: ByteArray? = null

        /** The original position of stream position [at]. */
        fun original(at: Long): Long {
            var position = at
            for (cut in cuts) if (position >= cut.first) position += cut.last - cut.first + 1 else break
            return position
        }

        /** The stream position of original position [at] (one inside a cut: where the cut was). */
        fun streamed(at: Long): Long {
            var removed = 0L
            for (cut in cuts) {
                if (at > cut.last) removed += cut.last - cut.first + 1
                else if (at >= cut.first) return cut.first - removed
            }
            return at - removed
        }
    }

    private var spec: DataSpec? = null
    private var layout: Layout = NONE
    /** Ranges served from memory, sorted. */
    private var local: List<LongRange> = emptyList()
    private var position = 0L
    /** Absolute end of the requested range, or -1 when open-ended. */
    private var end = -1L
    /** Where the upstream is open (it reads on from there), or -1 when closed. */
    private var upstreamAt = -1L
    /** When the extractor started reading the current zero-filled range (diagnostics). */
    private var localStartedAt = 0L

    override fun addTransferListener(transferListener: TransferListener) = upstream.addTransferListener(transferListener)

    override fun open(dataSpec: DataSpec): Long {
        spec = dataSpec
        layout = if (isMatroska(dataSpec.uri)) layoutFor(dataSpec) else NONE
        local = (layout.skips + listOfNotNull(layout.cues)).sortedBy { it.first }
        // The extractor's positions are the stream's (the file without the cuts); ours
        // are the file's.
        position = layout.original(dataSpec.position)
        skipCuts()
        end = if (dataSpec.length == C.LENGTH_UNSET.toLong()) -1L else layout.original(dataSpec.position + dataSpec.length)
        // Open where the network data starts: past a local range the request begins in.
        val from = localAt(position)?.let { it.last + 1 } ?: position
        val length = openUpstream(from)
        return when {
            end >= 0 -> dataSpec.length
            length == C.LENGTH_UNSET.toLong() -> C.LENGTH_UNSET.toLong()
            else -> layout.streamed(from + length) - dataSpec.position
        }
    }

    /** Past the cut [position] is at, if any. */
    private fun skipCuts() {
        for (cut in layout.cuts) {
            if (position !in cut) continue
            Log.i(MainActivity.TAG, "left out ${(cut.last + 1 - position) / 1_048_576} MB at $position")
            position = cut.last + 1
        }
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        skipCuts()
        if (end >= 0 && position >= end) return C.RESULT_END_OF_INPUT
        var wanted = length.toLong()
        if (end >= 0) wanted = minOf(wanted, end - position)
        val range = localAt(position)
        if (range != null) {
            val n = minOf(wanted, range.last + 1 - position).toInt()
            if (position == range.first) localStartedAt = SystemClock.elapsedRealtime()
            fillLocal(range, buffer, offset, n)
            position += n
            if (position == range.last + 1 && range != layout.cues && localStartedAt > 0) {
                Log.i(MainActivity.TAG, "served ${(range.last + 1 - range.first) / 1_048_576} MB of zeros in " +
                    "${SystemClock.elapsedRealtime() - localStartedAt} ms")
                localStartedAt = 0
            }
            return n
        }
        if (upstreamAt != position) openUpstream(position)
        // Stop where a local range or a cut starts: from there on it's memory, or the
        // network from further on.
        local.firstOrNull { it.first > position }?.let { wanted = minOf(wanted, it.first - position) }
        layout.cuts.firstOrNull { it.first > position }?.let { wanted = minOf(wanted, it.first - position) }
        val n = upstream.read(buffer, offset, wanted.toInt())
        if (n > 0) {
            patch(buffer, offset, n)
            position += n
            upstreamAt = position
        }
        return n
    }

    /** [n] bytes of the local [range] from [position]: zeros, or the rewritten Cues. */
    private fun fillLocal(range: LongRange, buffer: ByteArray, offset: Int, n: Int) {
        java.util.Arrays.fill(buffer, offset, offset + n, 0)
        if (range != layout.cues) return
        val prefix = cuesPrefix(range)
        val from = position - range.first
        if (from >= prefix.size) return
        val count = minOf(n.toLong(), prefix.size - from).toInt()
        System.arraycopy(prefix, from.toInt(), buffer, offset, count)
    }

    private fun localAt(at: Long) = local.firstOrNull { at in it }

    /** Lays the layout's patches over [n] bytes just read from [position]. */
    private fun patch(buffer: ByteArray, offset: Int, n: Int) {
        for ((at, bytes) in layout.patches) {
            val from = maxOf(at, position)
            val to = minOf(at + bytes.size, position + n)
            if (from >= to) continue
            System.arraycopy(bytes, (from - at).toInt(), buffer, offset + (from - position).toInt(), (to - from).toInt())
        }
    }

    private fun openUpstream(from: Long): Long {
        val base = spec ?: return C.LENGTH_UNSET.toLong()
        if (upstreamAt >= 0) upstream.close()
        upstreamAt = -1
        val length = if (end >= 0) end - from else C.LENGTH_UNSET.toLong()
        if (length == 0L) return 0
        val opened = upstream.open(base.buildUpon().setPosition(from).setLength(length).build())
        upstreamAt = from
        return opened
    }

    override fun getUri(): Uri? = spec?.uri

    /** Reads the file's layout (and its rewritten Cues) ahead of playback. */
    private fun warm(dataSpec: DataSpec) {
        if (!isMatroska(dataSpec.uri)) return
        val started = SystemClock.elapsedRealtime()
        spec = dataSpec
        try {
            layout = layoutFor(dataSpec)
            layout.cues?.let { cuesPrefix(it) }
        } finally {
            spec = null
        }
        Log.i(MainActivity.TAG, "prewarmed ${dataSpec.uri.lastPathSegment} in ${SystemClock.elapsedRealtime() - started} ms")
    }

    override fun getResponseHeaders(): Map<String, List<String>> = upstream.responseHeaders

    override fun close() {
        spec = null
        upstreamAt = -1
        upstream.close()
    }

    // ---- The file's layout (once per file) ----

    private fun isMatroska(uri: Uri): Boolean {
        val path = Uri.decode(uri.encodedPath ?: "").lowercase()
        return path.endsWith(".mkv") || path.endsWith(".webm")
    }

    private fun layoutFor(dataSpec: DataSpec): Layout {
        val key = dataSpec.uri.toString()
        LAYOUTS[key]?.let { return it }
        loadSaved(key, dataSpec)?.let {
            LAYOUTS[key] = it
            return it
        }
        fromServer(dataSpec)?.let {
            LAYOUTS[key] = it
            if (it.cuesPrefix != null) save(key, it)
            return it
        }
        val found = try {
            scan(dataSpec)
        } catch (error: Exception) {
            Log.w(MainActivity.TAG, "matroska scan failed: ${error.message}")
            NONE
        }
        LAYOUTS[key] = found
        if (found.skips.isNotEmpty()) {
            Log.i(MainActivity.TAG, "skipping ${found.skips.sumOf { it.last - it.first + 1 } / 1_048_576} MB of unused elements")
        }
        return found
    }

    /**
     * The layout worked out by the PC server (scripts/matroska-layout.mjs: same rules
     * as [scan] and [rewriteCues], byte for byte), for a file it serves: one request of
     * a few KB instead of the head scan plus the whole index (8 MB and ~4 s of parsing
     * on this box for a Blu-ray rip). null when the server can't say (an older server,
     * another host): the app then works it out itself.
     */
    private fun fromServer(dataSpec: DataSpec): Layout? {
        val uri = dataSpec.uri
        val path = uri.encodedPath ?: return null
        if (uri.scheme != "http" && uri.scheme != "https") return null
        if (!path.startsWith(VIDEO_API_PREFIX)) return null
        val started = SystemClock.elapsedRealtime()
        return try {
            val layoutUri = uri.buildUpon().encodedPath(LAYOUT_API_PREFIX + path.substring(VIDEO_API_PREFIX.length))
                .encodedQuery(null).build()
            val body = fetch(DataSpec.Builder().setUri(layoutUri).setHttpRequestHeaders(dataSpec.httpRequestHeaders).build(),
                0, MAX_LAYOUT_RESPONSE)
            val json = org.json.JSONObject(String(body, Charsets.UTF_8))
            val plan = json.optJSONObject("layout")
            val found = if (plan == null) NONE else {
                val skips = plan.getJSONArray("skips").let { list ->
                    List(list.length()) { i -> list.getJSONArray(i).let { it.getLong(0)..it.getLong(1) } }
                }
                val remap = plan.optJSONObject("remap")
                val from = remap ?: plan
                val cues = from.optJSONArray("cues")?.let { it.getLong(0)..it.getLong(1) }
                val prefix = if (from.isNull("cuesPrefix")) null else base64(from.getString("cuesPrefix"))
                // Cues without their rewrite would mean reading the whole index here (and
                // with cuts, positions that no longer match).
                if (cues != null && prefix == null) return null
                if (remap == null) {
                    Layout(skips, cues, plan.optLong("videoTrack", -1)).also { it.cuesPrefix = prefix }
                } else {
                    val cuts = remap.getJSONArray("cuts").let { list ->
                        List(list.length()) { i -> list.getJSONArray(i).let { it.getLong(0)..it.getLong(1) } }
                    }
                    val patches = remap.getJSONArray("patches").let { list ->
                        List(list.length()) { i -> list.getJSONArray(i).let { it.getLong(0) to base64(it.getString(1)) } }
                    }
                    Layout(emptyList(), cues, plan.optLong("videoTrack", -1), cuts, patches).also { it.cuesPrefix = prefix }
                }
            }
            Log.i(MainActivity.TAG, "layout from server in ${SystemClock.elapsedRealtime() - started} ms: ${describe(found)}")
            found
        } catch (error: Exception) {
            Log.w(MainActivity.TAG, "layout from server failed: ${error.message}")
            null
        }
    }

    private fun base64(text: String) = android.util.Base64.decode(text, android.util.Base64.DEFAULT)

    private fun describe(plan: Layout) =
        "skipping ${plan.skips.sumOf { it.last - it.first + 1 } / 1_048_576} MB, " +
            "leaving out ${plan.cuts.sumOf { it.last - it.first + 1 } / 1_048_576} MB, cues ${plan.cuesPrefix?.size?.div(1024)} KB"

    /** Reads [length] bytes at [at] (fewer at the end of the file). */
    private fun fetch(dataSpec: DataSpec, at: Long, length: Int): ByteArray {
        val out = ByteArrayOutputStream(minOf(length, 1 shl 20))
        try {
            probe.open(DataSpec.Builder().setUri(dataSpec.uri).setHttpRequestHeaders(dataSpec.httpRequestHeaders)
                .setPosition(at).setLength(length.toLong()).build())
            val chunk = ByteArray(64 * 1024)
            while (out.size() < length) {
                val n = probe.read(chunk, 0, minOf(chunk.size, length - out.size()))
                if (n == C.RESULT_END_OF_INPUT) break
                out.write(chunk, 0, n)
            }
        } finally {
            probe.close()
        }
        return out.toByteArray()
    }

    private fun scan(dataSpec: DataSpec): Layout {
        val head = fetch(dataSpec, 0, HEAD_BYTES)
        val reader = Ebml(head, 0)
        if (reader.id() != ID_EBML) return NONE
        val ebmlSize = reader.size()
        if (ebmlSize < 0) return NONE
        if (ebmlSize > head.size) return NONE
        reader.at += ebmlSize.toInt()
        if (reader.id() != ID_SEGMENT) return NONE
        reader.size() // the segment's size (may be "unknown")
        val segmentData = reader.at.toLong()
        var at = segmentData
        val skips = ArrayList<LongRange>()
        var cuesAt = -1L
        var videoTrack = -1L
        for (i in 0 until MAX_ELEMENTS) {
            // The element's header: from the first read, or a small read of its own.
            val inHead = at + 16 <= head.size
            val local = if (inHead) Ebml(head, at.toInt()) else Ebml(fetch(dataSpec, at, 16), 0)
            val start = local.at
            val id = local.id()
            val size = local.size()
            if (id < 0 || size < 0) break
            val dataStart = at + (local.at - start)
            if (id == ID_CLUSTER) break
            val inside = dataStart + size <= head.size
            when {
                id == ID_SEEKHEAD && inside -> seekTo(head, dataStart.toInt(), size.toInt(), ID_CUES)?.let { cuesAt = segmentData + it }
                id == ID_TRACKS && inside -> videoTrack = firstVideoTrack(head, dataStart.toInt(), size.toInt())
                id in SKIPPABLE && size >= MIN_SKIP_BYTES -> skips += dataStart until dataStart + size
            }
            at = dataStart + size
        }
        var cues: LongRange? = null
        if (cuesAt > 0 && videoTrack > 0) {
            val header = Ebml(fetch(dataSpec, cuesAt, 16), 0)
            val start = header.at
            if (header.id() == ID_CUES) {
                val size = header.size()
                if (size in MIN_CUES_BYTES..MAX_CUES_BYTES) {
                    cues = cuesAt until cuesAt + (header.at - start) + size
                }
            }
        }
        return Layout(skips, cues, videoTrack)
    }

    /** The rewritten Cues, built on first use (one read of the original element). */
    private fun cuesPrefix(range: LongRange): ByteArray {
        layout.cuesPrefix?.let { return it }
        val started = SystemClock.elapsedRealtime()
        val total = (range.last - range.first + 1).toInt()
        val original = fetch(spec!!, range.first, total)
        val fetched = SystemClock.elapsedRealtime()
        val prefix = rewriteCues(original, layout.videoTrack) ?: original
        layout.cuesPrefix = prefix
        if (prefix !== original) save(spec!!.uri.toString(), layout)
        Log.i(MainActivity.TAG, "cues: ${total / 1024} KB → ${prefix.size / 1024} KB (video track ${layout.videoTrack}) " +
            "in ${SystemClock.elapsedRealtime() - started} ms (read ${fetched - started} ms)")
        return prefix
    }

    // ---- Saved layouts ----
    // A file's plan, rewritten Cues included (a few KB), is kept on disk: reopening an
    // episode (Continue Watching, after Android closed the app) then costs one 16-byte
    // read that confirms the Cues are still where they were, instead of the head scan
    // and the whole index.

    private fun save(key: String, plan: Layout) {
        val file = savedFile(key) ?: return
        val prefix = plan.cuesPrefix ?: return
        val cues = plan.cues ?: return
        try {
            java.io.DataOutputStream(file.outputStream().buffered()).use { out ->
                out.writeInt(SAVED_VERSION)
                out.writeUTF(key)
                out.writeLong(plan.videoTrack)
                out.writeLong(cues.first)
                out.writeLong(cues.last)
                out.writeInt(plan.skips.size)
                for (skip in plan.skips) {
                    out.writeLong(skip.first)
                    out.writeLong(skip.last)
                }
                out.writeInt(prefix.size)
                out.write(prefix)
                out.writeInt(plan.cuts.size)
                for (cut in plan.cuts) {
                    out.writeLong(cut.first)
                    out.writeLong(cut.last)
                }
                out.writeInt(plan.patches.size)
                for ((at, bytes) in plan.patches) {
                    out.writeLong(at)
                    out.writeInt(bytes.size)
                    out.write(bytes)
                }
            }
        } catch (error: Exception) {
            Log.w(MainActivity.TAG, "layout save failed: ${error.message}")
            file.delete()
        }
    }

    private fun loadSaved(key: String, dataSpec: DataSpec): Layout? {
        val file = savedFile(key)?.takeIf { it.isFile } ?: return null
        return try {
            val plan = java.io.DataInputStream(file.inputStream().buffered()).use { input ->
                if (input.readInt() != SAVED_VERSION || input.readUTF() != key) return@use null
                val videoTrack = input.readLong()
                val cues = input.readLong()..input.readLong()
                val skips = List(input.readInt()) { input.readLong()..input.readLong() }
                val prefix = ByteArray(input.readInt()).also { input.readFully(it) }
                val cuts = List(input.readInt()) { input.readLong()..input.readLong() }
                val patches = List(input.readInt()) { input.readLong() to ByteArray(input.readInt()).also { input.readFully(it) } }
                Layout(skips, cues, videoTrack, cuts, patches).also { it.cuesPrefix = prefix }
            }
            // Still the same file: its Cues start where they did, with the same size.
            val cues = plan?.cues ?: return null.also { file.delete() }
            val header = Ebml(fetch(dataSpec, cues.first, 16), 0)
            val id = header.id()
            val size = header.size()
            if (id != ID_CUES || size < 0 || header.at + size != cues.last + 1 - cues.first) {
                file.delete()
                return null
            }
            Log.i(MainActivity.TAG, "layout from disk: ${describe(plan)}")
            plan
        } catch (error: Exception) {
            file.delete()
            null
        }
    }

    private fun savedFile(key: String): java.io.File? {
        val dir = savedDir ?: return null
        val digest = java.security.MessageDigest.getInstance("SHA-1").digest(key.toByteArray())
        return java.io.File(dir, "mkv-" + digest.joinToString("") { "%02x".format(it) }.take(24) + ".bin")
    }

    /**
     * The Cues element with only the cue points of [videoTrack], then a Void
     * header covering the rest (its body is the zeros after the returned bytes).
     * null when it can't be done safely: the original is then served as it is.
     */
    private fun rewriteCues(original: ByteArray, videoTrack: Long): ByteArray? {
        val reader = Ebml(original, 0)
        if (reader.id() != ID_CUES) return null
        val size = reader.size()
        if (size < 0) return null
        val bodyStart = reader.at
        if (bodyStart + size != original.size.toLong()) return null
        val out = ByteArrayOutputStream()
        out.write(original, 0, bodyStart) // the same header: same element size
        var kept = 0
        children(original, bodyStart, original.size) { id, dataStart, dataSize, elementStart ->
            if (id == ID_CUEPOINT && cueHasTrack(original, dataStart, dataSize, videoTrack)) {
                out.write(original, elementStart, dataStart + dataSize - elementStart)
                kept++
            }
        }
        if (kept == 0) return null
        val voidLength = original.size - out.size()
        if (voidLength < 9) return null
        // Void, 8-byte size: 0x01 marker then 7 bytes.
        out.write(0xEC)
        val body = (voidLength - 9).toLong()
        out.write(0x01)
        for (shift in 48 downTo 0 step 8) out.write(((body shr shift) and 0xFF).toInt())
        return out.toByteArray()
    }

    /** Whether one CuePoint's CueTrackPositions name [track]. */
    private fun cueHasTrack(bytes: ByteArray, start: Int, size: Int, track: Long): Boolean {
        var found = false
        children(bytes, start, start + size) { id, dataStart, dataSize, _ ->
            if (id == ID_CUETRACKPOSITIONS && !found) {
                children(bytes, dataStart, dataStart + dataSize) { childId, childStart, childSize, _ ->
                    if (childId == ID_CUETRACK && uint(bytes, childStart, childSize) == track) found = true
                }
            }
        }
        return found
    }

    /** SeekHead → the position (relative to the segment's data) of element [target]. */
    private fun seekTo(bytes: ByteArray, start: Int, size: Int, target: Long): Long? {
        var found: Long? = null
        children(bytes, start, start + size) { id, dataStart, dataSize, _ ->
            if (id != ID_SEEK) return@children
            var seekId = -1L
            var seekPosition = -1L
            children(bytes, dataStart, dataStart + dataSize) { childId, childStart, childSize, _ ->
                when (childId) {
                    ID_SEEKID -> seekId = uint(bytes, childStart, childSize)
                    ID_SEEKPOSITION -> seekPosition = uint(bytes, childStart, childSize)
                }
            }
            if (seekId == target && seekPosition >= 0 && found == null) found = seekPosition
        }
        return found
    }

    /** Tracks → the number of the first video track, or -1. */
    private fun firstVideoTrack(bytes: ByteArray, start: Int, size: Int): Long {
        var video = -1L
        children(bytes, start, start + size) { id, dataStart, dataSize, _ ->
            if (id != ID_TRACKENTRY || video > 0) return@children
            var number = -1L
            var type = -1L
            children(bytes, dataStart, dataStart + dataSize) { childId, childStart, childSize, _ ->
                when (childId) {
                    ID_TRACKNUMBER -> number = uint(bytes, childStart, childSize)
                    ID_TRACKTYPE -> type = uint(bytes, childStart, childSize)
                }
            }
            if (type == 1L && number > 0) video = number
        }
        return video
    }

    /** Each child element in [start, end): its id, data start, data size and element start. */
    // Allocation-free: the Cues of a Blu-ray rip hold ~2 million elements, and an
    // object (plus boxed Longs and a HashSet per cue point) for each of them kept this
    // low-RAM box collecting garbage for seconds before the first frame.
    private inline fun children(bytes: ByteArray, start: Int, end: Int, each: (Long, Int, Int, Int) -> Unit) {
        var at = start
        val reader = Ebml(bytes, at)
        while (at < end) {
            reader.at = at
            val id = reader.id()
            val size = reader.size()
            if (id < 0 || size < 0) return
            val dataStart = reader.at
            if (dataStart + size > end) return
            each(id, dataStart, size.toInt(), at)
            at = dataStart + size.toInt()
        }
    }

    private fun uint(bytes: ByteArray, start: Int, size: Int): Long {
        var value = 0L
        for (i in start until start + size) value = (value shl 8) or (bytes[i].toLong() and 0xFF)
        return value
    }

    /** Matroska variable-length integers over [bytes], from [at]. */
    private class Ebml(val bytes: ByteArray, var at: Int) {
        /** -1: no more data (or a malformed length). */
        private fun vint(keepMarker: Boolean): Long {
            if (at >= bytes.size) return -1
            val first = bytes[at].toInt() and 0xFF
            var length = 1
            var mask = 0x80
            while (length <= 8 && first and mask == 0) {
                length++
                mask = mask shr 1
            }
            if (length > 8 || at + length > bytes.size) return -1
            var value = (if (keepMarker) first else first and (mask - 1)).toLong()
            var allOnes = first and (mask - 1) == mask - 1
            for (i in 1 until length) {
                val b = bytes[at + i].toInt() and 0xFF
                if (b != 0xFF) allOnes = false
                value = (value shl 8) or b.toLong()
            }
            at += length
            return if (!keepMarker && allOnes) UNKNOWN else value
        }

        /** -1: no more data. */
        fun id(): Long = vint(true)

        /** -1: no more data, or an "unknown" size. */
        fun size(): Long = vint(false).let { if (it == UNKNOWN) -1 else it }
    }

    companion object {
        private const val UNKNOWN = -2L
        private const val HEAD_BYTES = 256 * 1024
        private const val MIN_SKIP_BYTES = 1L shl 20
        /** Only big indexes are worth rewriting; one bigger than this is left alone (memory). */
        private const val MIN_CUES_BYTES = 256L * 1024
        private const val MAX_CUES_BYTES = 48L shl 20
        private const val MAX_ELEMENTS = 64
        private const val VIDEO_API_PREFIX = "/api/local-video/"
        private const val LAYOUT_API_PREFIX = "/api/local-mkv-layout/"
        /** The server's answer: the rewritten Cues in base64 (≤ a few hundred KB). */
        private const val MAX_LAYOUT_RESPONSE = 4 shl 20
        private const val ID_EBML = 0x1A45DFA3L
        private const val ID_SEGMENT = 0x18538067L
        private const val ID_SEEKHEAD = 0x114D9B74L
        private const val ID_SEEK = 0x4DBBL
        private const val ID_SEEKID = 0x53ABL
        private const val ID_SEEKPOSITION = 0x53ACL
        private const val ID_TRACKS = 0x1654AE6BL
        private const val ID_TRACKENTRY = 0xAEL
        private const val ID_TRACKNUMBER = 0xD7L
        private const val ID_TRACKTYPE = 0x83L
        private const val ID_CUES = 0x1C53BB6BL
        private const val ID_CUEPOINT = 0xBBL
        private const val ID_CUETRACKPOSITIONS = 0xB7L
        private const val ID_CUETRACK = 0xF7L
        private const val ID_CLUSTER = 0x1F43B675L
        private val SKIPPABLE = setOf(0x1941A469L /* Attachments */, 0xECL /* Void */, 0x1254C367L /* Tags */)
        private val NONE = Layout(emptyList(), null, -1)
        private val LAYOUTS = ConcurrentHashMap<String, Layout>()
        private const val SAVED_VERSION = 2
        /** Where layouts are kept between runs (the app's cache dir); none: memory only. */
        @Volatile var savedDir: java.io.File? = null
        private val WARMING = ConcurrentHashMap.newKeySet<String>()
        private val WARMER = java.util.concurrent.Executors.newSingleThreadExecutor { task ->
            Thread(task, "matroska-prewarm").apply {
                isDaemon = true
                priority = Thread.MIN_PRIORITY
            }
        }

        /**
         * The next episode's layout, read in the background while this one ends: the
         * file's head and its Cues (a few MB, no video), so its start skips that wait.
         * Once per file per process; a file being read already is left alone.
         */
        fun prewarm(factory: DataSource.Factory, uri: Uri) {
            val key = uri.toString()
            val known = LAYOUTS[key]
            if (known != null && (known.cues == null || known.cuesPrefix != null)) return
            if (!WARMING.add(key)) return
            WARMER.execute {
                try {
                    SkipUnusedDataSource(factory.createDataSource(), factory.createDataSource()).warm(DataSpec(uri))
                } catch (error: Exception) {
                    Log.w(MainActivity.TAG, "prewarm failed: ${error.message}")
                } finally {
                    WARMING.remove(key)
                }
            }
        }
    }
}
