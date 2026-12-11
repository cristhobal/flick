package dev.flick.tv

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.decoder.DecoderInputBuffer
import androidx.media3.exoplayer.BaseRenderer
import androidx.media3.exoplayer.FormatHolder
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.source.MediaSource

/**
 * Hands the selected subtitle track's samples to the page AS THEY ARE READ, with
 * the picture: no second read of the file by the server, which is what made a
 * subtitle take seconds to appear (minutes, for the whole track of a 12 GB file).
 * The page draws them with JASSUB (libass), keeping ASS styling.
 *
 * Samples are the Matroska blocks in ExoPlayer's raw form (subtitle parsing during
 * extraction is off, see NativePlayer): an SRT/WebVTT cue or an ASS Dialogue line,
 * each with a relative timing prefix the page turns into absolute time.
 *
 * Runs on the playback thread; [sink] must hop to the main thread itself.
 */
@OptIn(UnstableApi::class)
class RawSubtitleRenderer(
    private val sink: (track: String, mime: String, header: String?, samples: List<Pair<Long, String>>) -> Unit,
) : BaseRenderer(C.TRACK_TYPE_TEXT) {

    private val formatHolder = FormatHolder()
    private val buffer = DecoderInputBuffer(DecoderInputBuffer.BUFFER_REPLACEMENT_MODE_NORMAL)
    private var format: Format? = null
    private var ended = false

    override fun getName() = "RawSubtitleRenderer"

    override fun supportsFormat(format: Format): Int {
        val mime = format.sampleMimeType
        return when {
            mime in SUPPORTED -> RendererCapabilities.create(C.FORMAT_HANDLED)
            MimeTypes.isText(mime) -> RendererCapabilities.create(C.FORMAT_UNSUPPORTED_SUBTYPE)
            else -> RendererCapabilities.create(C.FORMAT_UNSUPPORTED_TYPE)
        }
    }

    override fun onStreamChanged(
        formats: Array<out Format>,
        startPositionUs: Long,
        offsetUs: Long,
        mediaPeriodId: MediaSource.MediaPeriodId,
    ) {
        setFormat(formats.firstOrNull())
    }

    override fun onPositionReset(positionUs: Long, joining: Boolean, sampleStreamWasReset: Boolean) {
        ended = false
    }

    private fun setFormat(next: Format?) {
        format = next
        val current = next ?: return
        sink(current.id ?: "", current.sampleMimeType ?: "", header(current), emptyList())
    }

    /** ASS: the script header (styles…) from the track's codec private data. */
    private fun header(format: Format): String? {
        if (format.sampleMimeType != MimeTypes.TEXT_SSA) return null
        return format.initializationData.getOrNull(1)?.toString(Charsets.UTF_8)
    }

    override fun render(positionUs: Long, elapsedRealtimeUs: Long) {
        if (ended) return
        val samples = ArrayList<Pair<Long, String>>()
        // Everything already buffered: lines ahead of the playhead arrive at once.
        while (samples.size < MAX_BATCH) {
            buffer.clear()
            when (readSource(formatHolder, buffer, 0)) {
                C.RESULT_FORMAT_READ -> setFormat(formatHolder.format)
                C.RESULT_BUFFER_READ -> {
                    if (buffer.isEndOfStream) {
                        ended = true
                        break
                    }
                    val data = buffer.data ?: continue
                    data.flip()
                    val bytes = ByteArray(data.remaining())
                    data.get(bytes)
                    val timeMs = (buffer.timeUs - streamOffsetUs) / 1000
                    samples += timeMs to bytes.toString(Charsets.UTF_8)
                }
                else -> break
            }
        }
        val current = format
        if (samples.isNotEmpty() && current != null) {
            sink(current.id ?: "", current.sampleMimeType ?: "", null, samples)
        }
    }

    override fun isReady() = true

    override fun isEnded() = ended

    companion object {
        private const val MAX_BATCH = 256
        private val SUPPORTED = setOf(MimeTypes.APPLICATION_SUBRIP, MimeTypes.TEXT_SSA, MimeTypes.TEXT_VTT)
    }
}
