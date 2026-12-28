package dev.vicio.tv

import android.content.Context
import android.net.Uri
import android.graphics.Color
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.Gravity
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.decoder.ffmpeg.FfmpegLibrary
import androidx.media3.exoplayer.DecoderReuseEvaluation
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.SeekParameters
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.text.TextOutput
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.common.Format
import androidx.media3.exoplayer.audio.AudioCapabilities
import org.json.JSONArray
import org.json.JSONObject

/**
 * Plays local-library files with Media3/ExoPlayer under the (transparent) WebView.
 *
 * The web player (LocalVideoPlayer) keeps its UI, subtitles and logic; on the TV
 * its <video> element is driven through this class instead (src/lib/native-video.ts):
 * - the box's hardware decoders play the ORIGINAL file, read over HTTP ranges;
 * - audio the box has no decoder for (AC-3, E-AC-3, DTS, TrueHD) is decoded by
 *   the FFmpeg extension, so picture and sound are one stream, one clock;
 * - the page reports where its <video> is, and the surface is laid out there.
 *
 * Everything runs on the main thread; [emit] sends state back to the page.
 */
@OptIn(UnstableApi::class)
class NativePlayer(
    private val context: Context,
    private val container: FrameLayout,
    private val emit: (JSONObject) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private var surface: SurfaceView? = null
    private val shutter = View(context).apply { setBackgroundColor(Color.BLACK) }
    private var player: ExoPlayer? = null
    private var videoWidth = 0
    private var videoHeight = 0
    private var pixelRatio = 1f

    /** Where the page's <video> is, in screen pixels (x, y, width, height). */
    private var rect = IntArray(4)

    // Session metrics (sent with every state, and in full on "ended"/release).
    private var loadStartedAt = 0L
    private var firstFrameMs = -1L
    private var stalls = 0
    private var stallMs = 0L
    private var stallStartedAt = 0L
    private var droppedFrames = 0
    private var seekStartedAt = 0L
    private val seekMs = mutableListOf<Long>()
    private var videoDecoder = ""
    private var audioDecoder = ""
    private var bandwidth = 0L

    init {
        container.addView(shutter, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT,
        ))
        container.visibility = View.GONE
    }

    val active get() = player != null

    fun load(url: String, startMs: Long, audioIndex: Int, subtitle: SubtitleChoice?, playWhenReady: Boolean) {
        release()
        // A SurfaceView can retain its last buffer after the decoder is released.
        // Give every movie its own surface and cover it until its first frame.
        val output = SurfaceView(context)
        surface = output
        container.addView(output, 0, FrameLayout.LayoutParams(0, 0, Gravity.TOP or Gravity.START))
        layoutSurface()
        resetMetrics()
        loadStartedAt = SystemClock.elapsedRealtime()
        val renderers = object : DefaultRenderersFactory(context) {
            // Subtitles go to the page raw (RawSubtitleRenderer), not to a TextRenderer.
            override fun buildTextRenderers(
                context: Context,
                output: TextOutput,
                outputLooper: Looper,
                extensionRendererMode: Int,
                out: ArrayList<Renderer>,
            ) {
                out.add(RawSubtitleRenderer(::sendSubtitles))
            }
        }
            // Platform decoders first; FFmpeg for what the box can't decode.
            .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON)
            .setEnableDecoderFallback(true)
        // The buffer lives in the Java heap (256 MB with largeHeap on this box, which
        // also runs as a low-RAM device): bound it in bytes, not only in seconds.
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                /* minBufferMs= */ 15_000,
                /* maxBufferMs= */ 50_000,
                /* bufferForPlaybackMs= */ 1_000,
                /* bufferForPlaybackAfterRebufferMs= */ 2_000,
            )
            .setTargetBufferBytes(64 * 1024 * 1024)
            .setPrioritizeTimeOverSizeThresholds(false)
            .build()
        val http = httpFactory()
        val exo = ExoPlayer.Builder(context, renderers)
            .setLoadControl(loadControl)
            // Raw subtitle samples (ASS lines keep their styling), not pre-parsed cues.
            // Files on the PC (HTTP) or on this box (file/content), minus the parts of a
            // Matroska file the extractor would only read to throw away (SkipUnusedDataSource).
            .setMediaSourceFactory(
                DefaultMediaSourceFactory(SkipUnusedDataSource.Factory(DefaultDataSource.Factory(context, http)))
                    .experimentalParseSubtitlesDuringExtraction(false)
            )
            .build()
        exo.volume = volume
        player = exo
        pendingSubtitle = subtitle
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, subtitle == null)
            .build()
        // Land on a keyframe when one is within 1 s of the target: no decoding of a
        // whole GOP for a 10 s skip, and still exact for anything further away.
        exo.setSeekParameters(SeekParameters(1_000_000, 1_000_000))
        exo.setVideoSurfaceView(output)
        exo.addListener(listener)
        exo.addAnalyticsListener(analytics)
        pendingAudioIndex = audioIndex
        exo.setMediaItem(MediaItem.fromUri(url), startMs)
        exo.playWhenReady = playWhenReady
        exo.prepare()
        container.visibility = View.VISIBLE
        startTicking()
    }

    init {
        SkipUnusedDataSource.savedDir = java.io.File(context.cacheDir, "matroska").apply { mkdirs() }
    }

    private fun httpFactory() = DefaultHttpDataSource.Factory()
        .setConnectTimeoutMs(8_000)
        .setReadTimeoutMs(20_000)
        .setUserAgent("VicioTV/1")

    /** Reads [url]'s Matroska layout ahead of its playback (the next episode). */
    fun prewarm(url: String) =
        SkipUnusedDataSource.prewarm(DefaultDataSource.Factory(context, httpFactory()), Uri.parse(url))

    fun play() { player?.play(); sendState() }
    fun pause() { player?.pause(); sendState() }

    fun seek(positionMs: Long) {
        val exo = player ?: return
        seekStartedAt = SystemClock.elapsedRealtime()
        exo.seekTo(positionMs.coerceAtLeast(0))
        sendState()
    }

    fun setRate(rate: Float) {
        player?.playbackParameters = PlaybackParameters(rate)
        sendState()
    }

    /** Kept across loads: a new player otherwise starts at full volume (a cast in "phone" mode mutes the TV). */
    private var volume = 1f

    fun setVolume(volume: Float) {
        this.volume = volume.coerceIn(0f, 1f)
        player?.volume = this.volume
    }

    private var pendingAudioIndex = 0

    /** A subtitle stream: its index among the file's subtitles, and its track id. */
    data class SubtitleChoice(val typeIndex: Int, val trackId: String)

    private var pendingSubtitle: SubtitleChoice? = null

    /** null turns subtitles off. */
    fun selectSubtitle(choice: SubtitleChoice?) {
        pendingSubtitle = choice
        val exo = player ?: return
        if (choice == null) {
            exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
                .clearOverridesOfType(C.TRACK_TYPE_TEXT)
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .build()
            return
        }
        applySubtitleSelection()
    }

    private fun applySubtitleSelection() {
        val exo = player ?: return
        val choice = pendingSubtitle ?: return
        val groups = exo.currentTracks.groups.filter { it.type == C.TRACK_TYPE_TEXT }
        // Matroska track numbers are the ids; the position is the fallback.
        val group = groups.firstOrNull { it.mediaTrackGroup.getFormat(0).id == choice.trackId }
            ?: groups.getOrNull(choice.typeIndex)
            ?: return
        if (group.isSelected) return
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, 0))
            .build()
    }

    /** From the playback thread: subtitle samples (and headers) to the page. */
    private fun sendSubtitles(track: String, mime: String, header: String?, samples: List<Pair<Long, String>>) {
        val event = JSONObject().apply {
            put("type", "subs")
            put("track", track)
            put("mime", mime)
            if (header != null) put("header", header)
            put("samples", JSONArray().apply {
                for ((time, text) in samples) put(JSONArray().put(time).put(text))
            })
        }
        main.post { if (player != null) emit(event) }
    }

    /** [index]: the file's Nth audio stream, as /api/local-video-info numbers them. */
    fun selectAudio(index: Int) {
        pendingAudioIndex = index
        applyAudioSelection()
    }

    private fun applyAudioSelection() {
        val exo = player ?: return
        val groups = exo.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
        val group = groups.getOrNull(pendingAudioIndex) ?: return
        val override = TrackSelectionOverride(group.mediaTrackGroup, 0)
        // Already asked for (the selection may still be settling): asking again would
        // only restart the audio renderer.
        if (exo.trackSelectionParameters.overrides[group.mediaTrackGroup] == override) return
        Log.i(TAG, "audio track $pendingAudioIndex/${groups.size}: ${group.mediaTrackGroup.getFormat(0).language} " +
            "${group.mediaTrackGroup.getFormat(0).sampleMimeType} supported=${group.isSupported}")
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, false)
            .setOverrideForType(override)
            .build()
    }

    /** The page's <video> box in CSS px, and CSS px → screen px. */
    fun setRect(x: Float, y: Float, width: Float, height: Float, ratio: Float) {
        pixelRatio = ratio
        rect = intArrayOf(
            Math.round(x * ratio), Math.round(y * ratio),
            Math.round(width * ratio), Math.round(height * ratio),
        )
        layoutSurface()
    }

    /** Fits the picture in the page's box, letterboxed like `object-fit: contain`. */
    private fun layoutSurface() {
        val surface = surface ?: return
        val (x, y, w, h) = rect.toList()
        if (w <= 0 || h <= 0) return
        var sw = w
        var sh = h
        if (videoWidth > 0 && videoHeight > 0) {
            val videoAspect = videoWidth.toFloat() / videoHeight
            if (w.toFloat() / h > videoAspect) sw = Math.round(h * videoAspect) else sh = Math.round(w / videoAspect)
        }
        val params = surface.layoutParams as FrameLayout.LayoutParams
        val left = x + (w - sw) / 2
        val top = y + (h - sh) / 2
        if (params.width == sw && params.height == sh && params.leftMargin == left && params.topMargin == top) return
        params.width = sw
        params.height = sh
        params.leftMargin = left
        params.topMargin = top
        surface.layoutParams = params
    }

    fun release() {
        // Hide the old picture before releasing the decoder, which can block.
        shutter.visibility = View.VISIBLE
        container.visibility = View.GONE
        main.removeCallbacks(tick)
        val exo = player
        player = null
        if (exo != null) {
            emit(metrics("release"))
            exo.removeListener(listener)
            exo.removeAnalyticsListener(analytics)
            exo.release()
        }
        surface?.let(container::removeView)
        surface = null
        videoWidth = 0
        videoHeight = 0
    }

    // ---- State back to the page ----

    private val tick = object : Runnable {
        override fun run() {
            sendState()
            if (player?.isPlaying == true) main.postDelayed(this, TICK_MS)
        }
    }

    private fun startTicking() {
        main.removeCallbacks(tick)
        main.post(tick)
    }

    private fun sendState() {
        val exo = player ?: return
        val state = when (exo.playbackState) {
            Player.STATE_BUFFERING -> "buffering"
            Player.STATE_READY -> "ready"
            Player.STATE_ENDED -> "ended"
            else -> "idle"
        }
        val duration = exo.duration
        emit(JSONObject().apply {
            put("type", "state")
            put("state", state)
            put("position", exo.currentPosition / 1000.0)
            put("duration", if (duration == C.TIME_UNSET) 0.0 else duration / 1000.0)
            put("buffered", exo.bufferedPosition / 1000.0)
            put("playWhenReady", exo.playWhenReady)
            put("playing", exo.isPlaying)
            put("rate", exo.playbackParameters.speed.toDouble())
            put("width", videoWidth)
            put("height", videoHeight)
            put("dropped", droppedFrames)
            put("at", SystemClock.elapsedRealtime())
        })
    }

    private fun metrics(reason: String) = JSONObject().apply {
        put("type", "metrics")
        put("reason", reason)
        put("firstFrameMs", firstFrameMs)
        put("stalls", stalls)
        put("stallMs", stallMs)
        put("droppedFrames", droppedFrames)
        put("seekMs", JSONArray(seekMs))
        put("videoDecoder", videoDecoder)
        put("audioDecoder", audioDecoder)
        put("bandwidthBps", bandwidth)
        put("javaHeapMb", (Runtime.getRuntime().totalMemory() - Runtime.getRuntime().freeMemory()) / 1_048_576)
    }

    private fun resetMetrics() {
        firstFrameMs = -1
        stalls = 0
        stallMs = 0
        stallStartedAt = 0
        droppedFrames = 0
        seekStartedAt = 0
        seekMs.clear()
        videoDecoder = ""
        audioDecoder = ""
        bandwidth = 0
    }

    private val listener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            val now = SystemClock.elapsedRealtime()
            when (playbackState) {
                Player.STATE_BUFFERING -> {
                    // A stall is waiting while playing, not the start or a seek.
                    if (firstFrameMs >= 0 && seekStartedAt == 0L && player?.playWhenReady == true) {
                        stalls++
                        stallStartedAt = now
                    }
                }
                Player.STATE_READY -> {
                    if (stallStartedAt > 0) {
                        stallMs += now - stallStartedAt
                        stallStartedAt = 0
                    }
                    if (seekStartedAt > 0) {
                        seekMs += now - seekStartedAt
                        seekStartedAt = 0
                    }
                    applyAudioSelection()
                    applySubtitleSelection()
                }
                Player.STATE_ENDED -> emit(metrics("ended"))
            }
            sendState()
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            Log.i(TAG, "playWhenReady=$playWhenReady reason=$reason state=${player?.playbackState}")
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            Log.i(TAG, "isPlaying=$isPlaying state=${player?.playbackState}")
            if (isPlaying) startTicking() else sendState()
        }

        override fun onTracksChanged(tracks: Tracks) {
            applyAudioSelection()
            applySubtitleSelection()
        }

        override fun onVideoSizeChanged(videoSize: VideoSize) {
            videoWidth = Math.round(videoSize.width * videoSize.pixelWidthHeightRatio)
            videoHeight = videoSize.height
            layoutSurface()
            sendState()
        }

        override fun onRenderedFirstFrame() {
            shutter.visibility = View.INVISIBLE
            if (firstFrameMs < 0) {
                firstFrameMs = SystemClock.elapsedRealtime() - loadStartedAt
                emit(metrics("firstFrame"))
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            Log.w(TAG, "playback error ${error.errorCodeName}", error)
            emit(JSONObject().apply {
                put("type", "error")
                put("code", error.errorCodeName)
                put("message", error.message ?: error.errorCodeName)
            })
        }
    }

    private val analytics = object : AnalyticsListener {
        override fun onDroppedVideoFrames(eventTime: AnalyticsListener.EventTime, droppedFrameCount: Int, elapsedMs: Long) {
            droppedFrames += droppedFrameCount
        }

        override fun onVideoDecoderInitialized(eventTime: AnalyticsListener.EventTime, decoderName: String, initializedTimestampMs: Long, initializationDurationMs: Long) {
            videoDecoder = decoderName
        }

        override fun onAudioDecoderInitialized(eventTime: AnalyticsListener.EventTime, decoderName: String, initializedTimestampMs: Long, initializationDurationMs: Long) {
            audioDecoder = decoderName
        }

        override fun onBandwidthEstimate(eventTime: AnalyticsListener.EventTime, totalLoadTimeMs: Int, totalBytesLoaded: Long, bitrateEstimate: Long) {
            bandwidth = bitrateEstimate
        }

        override fun onVideoInputFormatChanged(eventTime: AnalyticsListener.EventTime, format: Format, decoderReuseEvaluation: DecoderReuseEvaluation?) {
            Log.i(TAG, "video ${format.sampleMimeType} ${format.width}x${format.height} ${format.frameRate}fps ${format.codecs}")
        }
    }

    companion object {
        private const val TAG = "VicioTV"
        private const val TICK_MS = 250L

        private val VIDEO_MIMES = listOf("video/avc", "video/hevc", "video/x-vnd.on2.vp9", "video/av01", "video/mpeg2", "video/mp4v-es")
        private val AUDIO_MIMES = listOf(
            "audio/mp4a-latm", "audio/mpeg", "audio/opus", "audio/vorbis", "audio/flac", "audio/raw",
            "audio/ac3", "audio/eac3", "audio/eac3-joc", "audio/vnd.dts", "audio/vnd.dts.hd", "audio/true-hd", "audio/alac",
        )

        /** The box's video decoders and what else doesn't change: ~230 ms to find out. */
        private val fixedCapabilities by lazy {
            val codecs = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.filter { !it.isEncoder }
            val video = JSONObject()
            for (mime in VIDEO_MIMES) {
                val list = JSONArray()
                for (info in codecs) {
                    if (info.supportedTypes.none { it.equals(mime, ignoreCase = true) }) continue
                    val caps = info.getCapabilitiesForType(mime)
                    val v = caps.videoCapabilities ?: continue
                    val hardware = if (Build.VERSION.SDK_INT >= 29) info.isHardwareAccelerated
                    else !info.name.startsWith("OMX.google.") && !info.name.startsWith("c2.android.")
                    list.put(JSONObject().apply {
                        put("name", info.name)
                        put("hardware", hardware)
                        put("maxWidth", v.supportedWidths.upper)
                        put("maxHeight", v.supportedHeights.upper)
                        put("fps1080", runCatching { v.getSupportedFrameRatesFor(1920, 1080).upper }.getOrDefault(0.0))
                        put("fps2160", runCatching { v.getSupportedFrameRatesFor(3840, 2160).upper }.getOrDefault(0.0))
                        put("tenBit", caps.profileLevels.any { isTenBitProfile(mime, it.profile) })
                    })
                }
                video.put(mime, list)
            }
            val platformAudio = JSONArray()
            for (mime in AUDIO_MIMES) {
                if (codecs.any { info -> info.supportedTypes.any { it.equals(mime, ignoreCase = true) } }) platformAudio.put(mime)
            }
            val ffmpegAudio = JSONArray()
            if (FfmpegLibrary.isAvailable()) {
                for (mime in AUDIO_MIMES) if (FfmpegLibrary.supportsFormat(mime)) ffmpegAudio.put(mime)
            }
            Triple(video, platformAudio, ffmpegAudio)
        }

        /**
         * Gets ready what the first film would wait for, behind everything else: those, and
         * the player's own code (loading it took the box 0.7 s more than for the next film).
         */
        fun warmUp(context: Context) {
            val app = context.applicationContext
            val thread = HandlerThread("player-warm-up", Process.THREAD_PRIORITY_BACKGROUND).apply { start() }
            Handler(thread.looper).post {
                runCatching {
                    fixedCapabilities
                    ExoPlayer.Builder(app, DefaultRenderersFactory(app).setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON))
                        .setLooper(thread.looper)
                        .setMediaSourceFactory(DefaultMediaSourceFactory(SkipUnusedDataSource.Factory(DefaultDataSource.Factory(app))))
                        .build()
                        .release()
                }.onFailure { Log.w(TAG, "warm-up: ${it.message}") }
                thread.quitSafely()
            }
        }

        /**
         * What this device can really decode — decoders, hardware or not, sizes,
         * frame rates and 10-bit support — so the page can decide, per file,
         * whether the original plays here or has to be converted by the server.
         */
        fun capabilities(context: Context): JSONObject {
            val (video, platformAudio, ffmpegAudio) = fixedCapabilities
            // What the TV takes over HDMI does: it may have been off until now.
            @Suppress("DEPRECATION")
            val hdmi = AudioCapabilities.getCapabilities(context)
            val passthrough = JSONArray()
            for ((mime, encoding) in listOf(
                "audio/ac3" to C.ENCODING_AC3, "audio/eac3" to C.ENCODING_E_AC3,
                "audio/vnd.dts" to C.ENCODING_DTS, "audio/true-hd" to C.ENCODING_DOLBY_TRUEHD,
            )) if (hdmi.supportsEncoding(encoding)) passthrough.put(mime)
            return JSONObject().apply {
                put("video", video)
                put("audio", JSONObject().apply {
                    put("platform", platformAudio)
                    put("ffmpeg", ffmpegAudio)
                    put("passthrough", passthrough)
                })
                put("sdk", Build.VERSION.SDK_INT)
                put("model", Build.MODEL)
            }
        }

        private fun isTenBitProfile(mime: String, profile: Int) = when (mime) {
            "video/hevc" -> profile == MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10 ||
                profile == MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10HDR10 ||
                profile == MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10HDR10Plus
            "video/avc" -> profile == MediaCodecInfo.CodecProfileLevel.AVCProfileHigh10
            "video/x-vnd.on2.vp9" -> profile == MediaCodecInfo.CodecProfileLevel.VP9Profile2 ||
                profile == MediaCodecInfo.CodecProfileLevel.VP9Profile2HDR
            "video/av01" -> profile == MediaCodecInfo.CodecProfileLevel.AV1ProfileMain10 ||
                profile == MediaCodecInfo.CodecProfileLevel.AV1ProfileMain10HDR10
            else -> false
        }
    }
}
