package dev.flick.mobile

import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.math.abs

/**
 * VICIO Cast on the phone (protocol: src/lib/cast/protocol.ts).
 *
 * Lives in the app process, independent of the page: the hub connection, the
 * shared clock and the audio player keep working with the screen off (the
 * page is frozen then). The page (MobileActivity's `VicioCast` bridge) only
 * shows a snapshot and sends commands.
 *
 * In "phone" mode the TV shows the picture silently and this phone plays the
 * title's audio track, fetched from the PC as AAC (/api/local-audio, starting
 * at a given second) — no video is ever downloaded or decoded here. The TV's
 * position is the reference: its reports say "second P at hub time T"; with the
 * shared clock, where the TV is *now* follows. Every 100 ms the audio is compared
 * against it:
 * - beyond [HARD_ERROR_S]: reload the audio a little ahead and start it exactly
 *   when the TV gets there;
 * - beyond [SOFT_ERROR_S]: play up to ±5 % faster or slower (pitch kept) until
 *   it's back within [SETTLED_S] — inaudible, and no jumps;
 * - a manual offset per audio output (Bluetooth adds its own delay) on top.
 * ExoPlayer's position already accounts for the delay Android reports for the
 * output (Bluetooth codec delay included where the headset reports it).
 */
@OptIn(UnstableApi::class)
object Cast {
    private const val TAG = "VicioCast"
    private const val TICK_MS = 100L
    private const val CLOCK_PING_MS = 2000L
    private const val PUBLISH_MS = 1000L
    private const val HARD_ERROR_S = 0.5
    private const val SOFT_ERROR_S = 0.025
    private const val SETTLED_S = 0.010
    private const val MAX_CORRECTION = 0.05
    private const val CORRECTION_GAIN = 0.6
    private const val START_LEAD_MS = 400.0
    private const val RESYNC_LEAD_S = 1.2
    private const val HOLD_AFTER_BUFFERING_MS = 1500L
    private const val ERROR_WINDOW = 30
    private val RECONNECT_MS = longArrayOf(1000, 2000, 5000, 10000)

    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder().pingInterval(15, TimeUnit.SECONDS).build()

    private lateinit var app: Context
    private lateinit var prefs: SharedPreferences
    private lateinit var routes: AudioRoutes
    lateinit var player: ExoPlayer
        private set
    private var initialized = false

    /** Gets every snapshot (and hand-back) for the page, as the `detail` of a `vicio-cast` event. */
    var listener: ((JSONObject) -> Unit)? = null

    // ---- hub ----
    private var base: String? = null
    private var ws: WebSocket? = null
    private var hubConnected = false
    private var retry = 0
    private val clock = CastClock()
    private var devices = JSONArray()
    private var pairing: JSONObject? = null
    private var error: String? = null

    // ---- session ----
    private class Session(val tvId: String, var tvName: String, var mode: String) {
        var id: String? = null
    }

    private class TvState {
        var pos = 0.0
        var at = 0.0
        var playing = false
        var rate = 1.0
        var buffering = false
        var held = false
        var ended = false
        var duration = 0.0
        var audioIndex = 0
        var subtitle: Int? = null
        var contentId: String? = null
        var media: JSONObject? = null
    }

    private var session: Session? = null
    private var tv = TvState()
    private var cmdSeq = 0
    private var peerOnline = true
    /** What the person wants: playing or not (the TV may be held meanwhile). */
    private var wanted = false
    private var starting = false
    private var releaseInFlight = false
    private var holdSent = false
    private var suppressedPause = false

    // ---- the audio ----
    private const val HARD_STREAK = 8
    private const val SEEK_WAIT_MS = 8000L
    private const val END_MARGIN_S = 1.5
    private const val RELEASE_RETRY_MS = 5000L
    private const val SETTLE_MS = 1500L

    private class Stream(val path: String, val track: Int, val start: Double)

    private var stream: Stream? = null
    private var loading = false
    private var onLoaded: (() -> Unit)? = null
    private var scheduledPlay: Runnable? = null
    private var bufferingSince = 0L
    private var resyncAttempts = 0
    /** Ticks in a row beyond [HARD_ERROR_S]: one bump in the TV's reports is not a reason to reload. */
    private var hardStreak = 0
    private var lastStateSeq = -1
    private var lastStateContent: String? = null
    private var releaseSentAt = 0L
    /** A seek we asked for, until the TV reports from there (see onTvState). */
    private var seekTarget: Double? = null
    private var seekAt = 0L
    /** When our sound last started (elapsedRealtime): the first moments are left to settle. */
    private var startedAt = 0L
    private val errors = ArrayDeque<Double>()
    private var offsetMs = 0
    private var routePolicy = "pause"
    private var controller: ListenableFuture<MediaController>? = null
    private var lastPublish = 0L

    fun init(context: Context) {
        if (initialized) return
        initialized = true
        app = context.applicationContext
        prefs = app.getSharedPreferences("vicio-cast", Context.MODE_PRIVATE)
        routePolicy = prefs.getString("routePolicy", "pause") ?: "pause"
        player = ExoPlayer.Builder(app)
            .setAudioAttributes(
                AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(),
                /* handleAudioFocus = */ true,
            )
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            // Ready after 1 s of audio, not the default 2.5: the stream starts at
            // the requested second, so less to wait for before the start.
            .setLoadControl(DefaultLoadControl.Builder().setBufferDurationsMs(15_000, 60_000, 1_000, 2_000).build())
            .build()
        player.addListener(playerListener)
        routes = AudioRoutes(app) { onRouteChanged() }
        offsetMs = prefs.getInt("offset:${routes.current().key}", 0)
        main.post(tick)
    }

    // ================= hub connection =================

    fun connect(serverBase: String) {
        if (base == serverBase && ws != null) return
        base = serverBase
        ws?.cancel()
        openSocket()
    }

    private fun openSocket() {
        val url = (base ?: return).replaceFirst(Regex("^http"), "ws") + "api/cast"
        ws = http.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = main.post {
                if (ws !== webSocket) return@post
                hubConnected = true
                retry = 0
                send(JSONObject()
                    .put("type", "hello").put("role", "phone")
                    .put("deviceId", deviceId()).put("name", deviceName())
                    .put("session", session?.id))
                clock.reset()
                for (i in 0 until 8) main.postDelayed({ send(clock.ping()) }, i * 60L)
                publish()
            }.let { }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val message = runCatching { JSONObject(text) }.getOrNull() ?: return
                // Clock answers are timed on arrival, not after a trip through the main thread.
                if (message.optString("type") == "time") return clock.pong(message)
                main.post { if (ws === webSocket) receive(message) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = lost(webSocket)
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = lost(webSocket)
        })
    }

    private fun lost(webSocket: WebSocket) = main.post {
        if (ws !== webSocket) return@post
        ws = null
        hubConnected = false
        // Without the hub the TV can't be followed: the sound stops until it's back.
        pauseAudio()
        publish()
        val delay = RECONNECT_MS[minOf(retry++, RECONNECT_MS.size - 1)]
        main.postDelayed({ if (ws == null) openSocket() }, delay)
    }.let { }

    private val pinger = object : Runnable {
        override fun run() {
            if (hubConnected) send(clock.ping())
            main.postDelayed(this, CLOCK_PING_MS)
        }
    }.also { main.postDelayed(it, CLOCK_PING_MS) }

    private fun send(message: JSONObject) {
        ws?.send(message.toString())
    }

    private fun sendCmd(action: String, value: Any? = null, startAt: Double? = null, position: Double? = null) {
        val id = session?.id ?: return
        val message = JSONObject().put("type", "cmd").put("session", id).put("seq", ++cmdSeq).put("action", action)
        if (value != null) message.put("value", value)
        if (startAt != null) message.put("startAt", startAt)
        if (position != null) message.put("position", position)
        Log.i(TAG, "cmd $action ${value ?: ""}")
        send(message)
    }

    private fun deviceId(): String = prefs.getString("deviceId", null) ?: ("ph-" + UUID.randomUUID().toString().replace("-", "")).also {
        prefs.edit().putString("deviceId", it).apply()
    }

    private fun deviceName(): String =
        Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: Build.MODEL

    // ================= messages from the hub =================

    private fun receive(message: JSONObject) {
        when (message.optString("type")) {
            "devices" -> {
                devices = message.optJSONArray("list") ?: JSONArray()
                session?.let { s -> findDevice(s.tvId)?.optString("name")?.let { s.tvName = it } }
                publish()
            }
            "pair-code" -> {
                pairing = JSONObject().put("tvId", message.optString("tvId"))
                publish()
            }
            "pair-error" -> {
                pairing = JSONObject().put("tvId", message.optString("tvId")).put("error", message.optString("reason"))
                publish()
            }
            "paired" -> {
                prefs.edit().putString("token:${message.optString("tvId")}", message.optString("token")).apply()
                pairing = null
                send(JSONObject().put("type", "devices"))
                publish()
            }
            "session-created" -> {
                session?.id = message.optString("session")
                session?.tvName = message.optString("tvName", session?.tvName ?: "")
                ensureService()
                publish()
            }
            "session-error" -> {
                val reason = message.optString("reason")
                // A token the PC no longer knows: pair again.
                if (reason == "unpaired") session?.let { prefs.edit().remove("token:${it.tvId}").apply() }
                error = reason
                handBack()
                endLocal()
            }
            "ready" -> onTvReady(message)
            "state" -> onTvState(message)
            "peer-lost" -> {
                peerOnline = false
                pauseAudio()
                publish()
            }
            "peer-back" -> {
                peerOnline = true
                publish()
            }
            "session-resumed" -> publish()
            "handoff" -> onHandoff(message)
            // "Pasar a la TV": the PC's answer, and Hermes asking this phone to do it.
            "to-tv-result" -> listener?.invoke(JSONObject().put("toTvResult", message))
            "to-tv-request" -> {
                val page = listener
                if (page == null) {
                    send(JSONObject().put("type", "handoff-result").put("id", message.optString("id")).put("ok", false).put("message", "app-closed"))
                } else page(JSONObject().put("toTvRequest", message))
            }
            "session-end" -> {
                if (message.optString("session") != session?.id) return
                handBack()
                endLocal()
            }
        }
    }

    private fun findDevice(id: String): JSONObject? {
        for (i in 0 until devices.length()) devices.optJSONObject(i)?.takeIf { it.optString("id") == id }?.let { return it }
        return null
    }

    private fun readTv(message: JSONObject, into: TvState) {
        into.pos = message.optDouble("pos", into.pos)
        into.at = message.optDouble("at", clock.now())
        if (message.has("playing")) into.playing = message.optBoolean("playing")
        if (message.has("rate")) into.rate = message.optDouble("rate", 1.0).takeIf { it > 0 } ?: 1.0
        if (message.has("buffering")) into.buffering = message.optBoolean("buffering")
        if (message.has("held")) into.held = message.optBoolean("held")
        if (message.has("ended")) into.ended = message.optBoolean("ended")
        if (message.has("duration")) into.duration = message.optDouble("duration", into.duration)
        if (message.has("audioIndex")) into.audioIndex = message.optInt("audioIndex", into.audioIndex)
        if (message.has("subtitle")) into.subtitle = if (message.isNull("subtitle")) null else message.optInt("subtitle")
        message.optJSONObject("media")?.let {
            into.media = it
            into.contentId = it.optString("contentId").ifEmpty { into.contentId }
        }
        if (message.has("contentId")) into.contentId = message.optString("contentId")
    }

    /** The TV has the title open at the phone's position, paused: start both together. */
    private fun onTvReady(message: JSONObject) {
        starting = false
        lastStateSeq = -1
        lastStateContent = null
        readTv(message, tv)
        tv.playing = false
        val start = message.optBoolean("playing", true)
        tv.held = start
        wanted = start
        releaseInFlight = true
        publish()
        if (!start) {
            releaseInFlight = false
            if (session?.mode == "phone") loadAudioAt(tv.pos) {}
            return
        }
        if (session?.mode == "phone") loadAudioAt(tv.pos) { coordinatedStart("play", tv.pos) }
        else coordinatedStart("play", tv.pos)
    }

    private fun onTvState(message: JSONObject) {
        // Waiting for the TV to open a title (start, or another one): what it reports
        // until its `ready` is the previous title.
        if (starting) return
        // Just asked the TV to seek: until it reports from there, its reports are from
        // before the seek — following them would take the TV back (the old position).
        val seek = seekTarget
        if (seek != null) {
            val far = abs(message.optDouble("pos", seek) - seek) > 2.0
            if (far && android.os.SystemClock.elapsedRealtime() - seekAt < SEEK_WAIT_MS) return
            seekTarget = null
        }
        // Out of order (a reconnect can replay): the TV numbers its reports, newest wins.
        // By number, not by time: the two clocks agree only to a few ms, and a report
        // dropped for being "older" than our own estimate left the TV waiting for us.
        val seq = message.optInt("seq", -1)
        val content = message.optString("contentId")
        if (seq >= 0 && content == lastStateContent && seq <= lastStateSeq) return
        if (seq >= 0) {
            lastStateSeq = seq
            lastStateContent = content
        }
        val wasHeld = tv.held
        val wasPlaying = tv.playing
        readTv(message, tv)
        if (!tv.held) {
            releaseInFlight = false
            holdSent = false
        }
        // Paused on the TV itself (its remote): that's what the person wants now.
        if (wasPlaying && !tv.playing && !tv.held && !tv.buffering) wanted = false
        if (!wasPlaying && tv.playing) wanted = true
        // Held while our release was being prepared, but somewhere else now (another seek): start over there.
        val loadingAt = stream?.start
        if (tv.held && releaseInFlight && session?.mode == "phone" && loadingAt != null && abs(loadingAt - tv.pos) > 0.5 && !starting) {
            releaseInFlight = false
            cancelScheduledPlay()
        }
        if (tv.held && !releaseInFlight && peerOnline && wanted) release()
        if (wasHeld != tv.held || wasPlaying != tv.playing) publish() else publishThrottled()
    }

    /** The TV is held for us (a seek, our buffering, a track change, a reconnect): get the sound there and carry on together. */
    private fun release() {
        releaseInFlight = true
        releaseSentAt = android.os.SystemClock.elapsedRealtime()
        val at = tv.pos
        if (session?.mode == "phone") loadAudioAt(at) { coordinatedStart("release", at) }
        else coordinatedStart("release", at)
    }

    /** Both start at the same instant on the shared clock: the TV its picture, we our sound. */
    private fun coordinatedStart(action: String, position: Double) {
        releaseSentAt = android.os.SystemClock.elapsedRealtime()
        val startAt = clock.now() + START_LEAD_MS
        sendCmd(action, startAt = startAt, position = position)
        if (session?.mode == "phone") schedulePlayAt(startAt + offsetMs)
        resyncAttempts = 0
    }

    // ================= the audio =================

    private fun audioUrl(path: String, track: Int, start: Double): String {
        val encoded = URLEncoder.encode(path, "UTF-8").replace("+", "%20")
        return "${base}api/local-audio/$encoded?track=$track&start=${"%.3f".format(java.util.Locale.ROOT, start)}"
    }

    /** Loads the audio from [start] seconds of the title, paused; [then] once it can play. */
    private fun loadAudioAt(start: Double, then: () -> Unit) {
        val path = tv.media?.optString("path")?.takeIf { it.isNotEmpty() } ?: return
        cancelScheduledPlay()
        val begin = maxOf(0.0, start)
        stream = Stream(path, tv.audioIndex, begin)
        loading = true
        onLoaded = then
        bufferingSince = 0
        player.playWhenReady = false
        player.setPlaybackSpeed(tv.rate.toFloat())
        val title = tv.media?.optString("title")?.takeIf { it.isNotEmpty() } ?: "VICIO"
        player.setMediaItem(
            MediaItem.Builder()
                .setUri(audioUrl(path, tv.audioIndex, begin))
                .setMediaMetadata(
                    MediaMetadata.Builder()
                        .setTitle(title)
                        .setArtist(session?.tvName?.let { "En $it" })
                        .build()
                )
                .build()
        )
        player.prepare()
        Log.i(TAG, "audio load at %.2f (track %d)".format(java.util.Locale.ROOT, begin, tv.audioIndex))
    }

    private fun schedulePlayAt(hubTime: Double) {
        cancelScheduledPlay()
        val run = Runnable {
            scheduledPlay = null
            if (session?.mode == "phone") player.playWhenReady = true
        }
        scheduledPlay = run
        val delay = clock.delayUntil(hubTime)
        if (delay <= 0) run.run() else main.postDelayed(run, delay)
    }

    private fun cancelScheduledPlay() {
        scheduledPlay?.let { main.removeCallbacks(it) }
        scheduledPlay = null
    }

    private fun pauseAudio() {
        cancelScheduledPlay()
        if (player.playWhenReady) player.playWhenReady = false
    }

    /** Where the TV is at hub time [t] (s). */
    private fun tvAt(t: Double): Double =
        if (tv.playing && !tv.buffering && !tv.held) tv.pos + (t - tv.at) / 1000.0 * tv.rate else tv.pos

    /** Where our sound should be at [t]: the TV's position, moved by the manual offset. */
    private fun target(t: Double) = tvAt(t) - offsetMs / 1000.0

    /** The TV is at (or past) the end of the title. */
    private fun nearEnd(): Boolean =
        tv.ended || (tv.duration > 0 && tvAt(clock.now()) >= tv.duration - END_MARGIN_S)

    /** What is being heard now (s of the title). */
    private fun heard(): Double = (stream?.start ?: 0.0) + player.currentPosition / 1000.0

    /** Reload a little ahead and start exactly when the TV gets there. */
    private fun hardResync() {
        if (loading) return
        val lead = RESYNC_LEAD_S * (1 + resyncAttempts * 0.5)
        val begin = tvAt(clock.now() + lead * 1000)
        loadAudioAt(begin) {
            // The hub instant at which target() reaches `begin`.
            val playAt = tv.at + ((begin + offsetMs / 1000.0) - tv.pos) / tv.rate * 1000
            val late = clock.now() - playAt
            when {
                late <= 0 -> schedulePlayAt(playAt)
                late < 300 || resyncAttempts >= 3 -> player.playWhenReady = true
                else -> {
                    resyncAttempts++
                    hardResync()
                }
            }
        }
    }

    private fun setSpeed(speed: Double) {
        if (abs(player.playbackParameters.speed - speed) > 0.002) player.setPlaybackSpeed(speed.toFloat())
    }

    private val tick = object : Runnable {
        override fun run() {
            runCatching { follow() }.onFailure { Log.w(TAG, "sync", it) }
            main.postDelayed(this, TICK_MS)
        }
    }

    /** Every [TICK_MS]: keep the sound where the TV is. */
    private fun follow() {
        val s = session ?: return
        if (s.id != null) publishThrottled()
        if (s.mode != "phone" || !hubConnected || !peerOnline || s.id == null) {
            if (s.mode != "phone") {
                pauseAudio()
                errors.clear()
            }
            return
        }
        // Safety net: the TV waits (held) for us and nothing is on its way — or what
        // was sent got no answer: send it (again). Never leaves the picture stuck
        // until someone presses pause and play.
        val now = android.os.SystemClock.elapsedRealtime()
        if (tv.held && wanted && !starting && clock.synced &&
            !loading && (!releaseInFlight || now - releaseSentAt > RELEASE_RETRY_MS)
        ) {
            Log.i(TAG, "held without a start on its way: releasing")
            release()
            return
        }
        if (loading || scheduledPlay != null || starting) return
        val play = tv.playing && !tv.buffering && !tv.held && clock.synced
        if (!play) {
            pauseAudio()
            setSpeed(tv.rate)
            return
        }
        // The title's last seconds (or past them): the sound just runs out with the
        // picture; nothing to correct, and nothing to load past the end.
        if (nearEnd()) {
            setSpeed(tv.rate)
            return
        }
        val current = stream
        if (current == null || current.path != tv.media?.optString("path") || current.track != tv.audioIndex) {
            hardResync()
            return
        }
        if (player.playbackState == Player.STATE_BUFFERING) {
            // Our audio ran dry while the picture goes on: hold the picture.
            if (bufferingSince == 0L) bufferingSince = android.os.SystemClock.elapsedRealtime()
            else if (!holdSent && android.os.SystemClock.elapsedRealtime() - bufferingSince > HOLD_AFTER_BUFFERING_MS) {
                holdSent = true
                sendCmd("hold")
            }
            return
        }
        bufferingSince = 0
        if (!player.playWhenReady || player.playbackState != Player.STATE_READY) {
            hardResync()
            return
        }
        // Just started: the TV's first reports after a start are uneven; let them settle.
        if (android.os.SystemClock.elapsedRealtime() - startedAt < SETTLE_MS) return
        val error = target(clock.now()) - heard()
        errors.addLast(abs(error))
        while (errors.size > ERROR_WINDOW) errors.removeFirst()
        when {
            abs(error) > HARD_ERROR_S && ++hardStreak < HARD_STREAK ->
                // Maybe a bump: lean towards it meanwhile, at the strongest correction.
                setSpeed(tv.rate * (1 + MAX_CORRECTION * kotlin.math.sign(error)))
            abs(error) > HARD_ERROR_S -> {
                hardStreak = 0
                Log.i(TAG, "resync: off by %.0f ms".format(java.util.Locale.ROOT, error * 1000))
                errors.clear()
                hardResync()
            }
            abs(error) > SOFT_ERROR_S -> {
                hardStreak = 0
                setSpeed(tv.rate * (1 + (error * CORRECTION_GAIN).coerceIn(-MAX_CORRECTION, MAX_CORRECTION)))
            }
            abs(error) < SETTLED_S -> {
                hardStreak = 0
                setSpeed(tv.rate)
            }
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            if (isPlaying) {
                startedAt = android.os.SystemClock.elapsedRealtime()
                hardStreak = 0
            }
        }

        override fun onPlaybackStateChanged(state: Int) {
            if (state == Player.STATE_READY && loading) {
                loading = false
                val then = onLoaded
                onLoaded = null
                then?.invoke()
            }
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            if (playWhenReady || session == null) return
            when (reason) {
                Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY ->
                    // The headphones went away: don't move private audio to the speaker unless asked to.
                    if (routePolicy == "pause") userPause() else main.post { player.playWhenReady = true }
                Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS -> userPause()
            }
        }

        override fun onPlaybackSuppressionReasonChanged(reason: Int) {
            // A call (transient focus loss): pause the TV too, and resume both after it.
            if (session == null) return
            if (reason == Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS && wanted) {
                suppressedPause = true
                userPause()
            } else if (reason == Player.PLAYBACK_SUPPRESSION_REASON_NONE && suppressedPause) {
                suppressedPause = false
                command("play", null)
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            Log.w(TAG, "audio error", error)
            loading = false
            onLoaded = null
            stream = null
            this@Cast.error = "audio"
            publish()
            // Try again shortly (the follow loop reloads a missing stream).
            if (session?.mode == "phone" && wanted && !holdSent && !nearEnd()) {
                holdSent = true
                sendCmd("hold")
            }
        }
    }

    private fun onRouteChanged() {
        offsetMs = prefs.getInt("offset:${routes.current().key}", 0)
        publish()
    }

    // ================= commands from the page / lock screen =================

    fun refresh() = main.post { send(JSONObject().put("type", "devices")) }.let { }

    fun pair(tvId: String) = main.post {
        pairing = JSONObject().put("tvId", tvId)
        send(JSONObject().put("type", "pair").put("tvId", tvId))
        publish()
    }.let { }

    fun confirmPair(tvId: String, code: String) = main.post {
        send(JSONObject().put("type", "pair-confirm").put("tvId", tvId).put("code", code))
    }.let { }

    fun cancelPair() = main.post {
        pairing = null
        publish()
    }.let { }

    fun start(request: JSONObject) = main.post {
        val tvId = request.optString("tvId")
        val token = prefs.getString("token:$tvId", null)
        if (token == null) {
            error = "unpaired"
            publish()
            return@post
        }
        error = null
        session = Session(tvId, findDevice(tvId)?.optString("name") ?: "TV", if (request.optString("mode") == "tv") "tv" else "phone")
        tv = TvState().apply {
            pos = request.optDouble("position", 0.0)
            at = clock.now()
            rate = request.optDouble("rate", 1.0)
            audioIndex = request.optInt("audioIndex", 0)
            subtitle = if (request.isNull("subtitle")) null else request.optInt("subtitle")
            media = request.optJSONObject("media")
            contentId = media?.optString("contentId")
            duration = media?.optDouble("duration", 0.0) ?: 0.0
        }
        wanted = request.optBoolean("playing", true)
        // A fresh cast: nothing of the previous one carries over.
        cmdSeq = 0
        lastStateSeq = -1
        lastStateContent = null
        seekTarget = null
        hardStreak = 0
        errors.clear()
        cancelScheduledPlay()
        loading = false
        onLoaded = null
        starting = true
        releaseInFlight = false
        holdSent = false
        peerOnline = true
        stream = null
        send(JSONObject(request.toString()).put("type", "session-start").put("token", token))
        publish()
    }.let { }

    /** A control from the page or the lock screen. */
    fun command(action: String, value: Any?) = main.post {
        val s = session ?: return@post
        when (action) {
            "play" -> {
                wanted = true
                if (s.mode == "phone") loadAudioAt(tvAt(clock.now())) { coordinatedStart("play", tv.pos) }
                else coordinatedStart("play", tv.pos)
            }
            "pause" -> userPauseNow()
            "seek" -> (value as? Number)?.toDouble()?.let {
                pauseAudio()
                cancelScheduledPlay()
                seekTarget = it
                seekAt = android.os.SystemClock.elapsedRealtime()
                // Shown (and followed) from the new point right away.
                tv.pos = it
                tv.at = clock.now()
                stream = null
                holdSent = false
                sendCmd("seek", it)
                if (s.mode == "phone") {
                    // The TV holds on our seek (phone mode): with the sound loaded there,
                    // both start together — no waiting for its report first.
                    tv.held = wanted
                    tv.playing = false
                    if (wanted) release() else loadAudioAt(it) {}
                } else {
                    releaseInFlight = false
                }
            }
            "rate" -> (value as? Number)?.toDouble()?.let { sendCmd("rate", it) }
            "subtitle" -> sendCmd("subtitle", value ?: JSONObject.NULL)
            "audio" -> (value as? Number)?.toInt()?.let {
                // The new track has to be fetched: hold the picture meanwhile.
                if (s.mode == "phone" && tv.playing) sendCmd("hold")
                sendCmd("audio", it)
            }
            "mode" -> switchMode(if (value == "tv") "tv" else "phone")
            "load" -> (value as? JSONObject)?.let { media ->
                // Another title: the TV opens it (where it was left off) and says `ready`;
                // meanwhile our sound stops, and starts again with the new one (onTvReady).
                val position = media.optDouble("position", 0.0).takeIf { !it.isNaN() } ?: 0.0
                media.remove("position")
                pauseAudio()
                player.stop()
                stream = null
                loading = false
                onLoaded = null
                errors.clear()
                starting = true
                releaseInFlight = false
                holdSent = false
                wanted = true
                tv.media = media
                tv.contentId = media.optString("contentId").ifEmpty { tv.contentId }
                tv.pos = position
                tv.at = clock.now()
                tv.playing = false
                tv.duration = media.optDouble("duration", 0.0).takeIf { !it.isNaN() } ?: 0.0
                sendCmd("load", media, position = position)
            }
        }
        publish()
    }.let { }

    private fun switchMode(mode: String) {
        val s = session ?: return
        if (s.mode == mode) return
        if (mode == "tv") {
            // The TV's sound comes back at the moment ours stops.
            val at = clock.now() + START_LEAD_MS
            sendCmd("mode", "tv", startAt = at)
            s.mode = "tv"
            main.postDelayed({ pauseAudio() }, clock.delayUntil(at).coerceAtLeast(0))
            errors.clear()
        } else {
            // Hold the picture, silence the TV, then start both together once our sound is loaded.
            if (tv.playing) sendCmd("hold")
            sendCmd("mode", "phone")
            s.mode = "phone"
            stream = null
            releaseInFlight = false
        }
    }

    private fun userPause() = main.post { userPauseNow() }.let { }

    private fun userPauseNow() {
        wanted = false
        pauseAudio()
        sendCmd("pause")
        publish()
    }

    fun stop() = main.post {
        val s = session ?: return@post
        if (s.id != null) send(JSONObject().put("type", "session-end").put("session", s.id))
        handBack()
        endLocal()
    }.let { }

    fun setOffset(ms: Int) = main.post {
        offsetMs = ms.coerceIn(-2000, 2000)
        prefs.edit().putInt("offset:${routes.current().key}", offsetMs).apply()
        publish()
    }.let { }

    fun setRoutePolicy(policy: String) = main.post {
        routePolicy = if (policy == "speaker") "speaker" else "pause"
        prefs.edit().putString("routePolicy", routePolicy).apply()
        publish()
    }.let { }

    // ================= hand-off from the TV ("pásalo al celular", Hermes) =================

    /**
     * The hub asks this phone to play what the TV was showing (the TV has paused
     * already). The page does it (src/lib/remote/tv-remote.ts takeOver) and answers
     * through [handoffDone]; without a page there is nobody to show it.
     */
    private fun onHandoff(message: JSONObject) {
        val id = message.optString("id")
        val page = listener
        if (page == null) {
            send(JSONObject().put("type", "handoff-result").put("id", id).put("ok", false).put("message", "app-closed"))
            return
        }
        // Casting from this phone: that session ends here (no hand-back — the hand-off carries the exact point).
        session?.let { s ->
            if (s.id != null) send(JSONObject().put("type", "session-end").put("session", s.id))
            endLocal()
        }
        Log.i(TAG, "handoff ${message.optString("relPath")} @${message.optDouble("position")}")
        page(JSONObject().put("handoff", message))
    }

    /**
     * Sends what the page plays to a TV (the one asked, else the first paired one
     * online). The PC does the rest; the answer comes back as `toTvResult`.
     */
    fun sendToTv(request: JSONObject) = main.post {
        val asked = request.optString("tvId").takeIf { it.isNotBlank() }
        var tvId = asked
        if (tvId == null) {
            for (i in 0 until devices.length()) {
                val device = devices.optJSONObject(i) ?: continue
                if (device.optBoolean("online") && device.optBoolean("paired") && !device.optBoolean("busy")) {
                    tvId = device.optString("id")
                    break
                }
            }
        }
        val token = tvId?.let { prefs.getString("token:$it", null) }
        if (tvId == null || token == null || !hubConnected) {
            val reason = if (!hubConnected) "offline" else if (tvId == null) "no-tv" else "unpaired"
            listener?.invoke(JSONObject().put("toTvResult", JSONObject().put("id", request.optString("id")).put("ok", false).put("message", reason)))
            return@post
        }
        // A cast from this phone to that TV would fight the hand-off: it ends first.
        session?.let { s ->
            if (s.id != null) send(JSONObject().put("type", "session-end").put("session", s.id))
            endLocal()
        }
        send(JSONObject(request.toString()).put("type", "to-tv").put("tvId", tvId).put("token", token))
    }.let { }

    fun handoffDone(result: JSONObject) = main.post {
        send(result.put("type", "handoff-result"))
    }.let { }

    /** The page's own player takes over where the TV is. */
    private fun handBack() {
        val media = tv.media
        val back = JSONObject()
            .put("contentId", tv.contentId ?: media?.optString("contentId"))
            .put("position", tvAt(clock.now()))
            .put("playing", wanted)
            .put("audioIndex", tv.audioIndex)
            .put("subtitle", tv.subtitle ?: JSONObject.NULL)
        listener?.invoke(JSONObject().put("snapshot", snapshot()).put("handBack", back))
    }

    private fun endLocal() {
        session = null
        starting = false
        cancelScheduledPlay()
        player.stop()
        player.clearMediaItems()
        stream = null
        loading = false
        onLoaded = null
        errors.clear()
        controller?.let { MediaController.releaseFuture(it) }
        controller = null
        publish()
    }

    /** Binds the media session service: lock-screen controls, and playback that survives the screen going off. */
    private fun ensureService() {
        if (controller != null) return
        controller = MediaController.Builder(app, SessionToken(app, ComponentName(app, CastAudioService::class.java))).buildAsync()
    }

    // ---- for the lock screen (CastAudioService) ----
    fun positionMs(): Long = (tvAt(clock.now()) * 1000).toLong()
    fun durationMs(): Long = (tv.duration * 1000).toLong().takeIf { it > 0 } ?: C.TIME_UNSET
    val isWanted get() = wanted

    // ================= snapshot for the page =================

    private fun status(s: Session): String = when {
        !hubConnected -> "offline"
        !peerOnline -> "tv-offline"
        s.id == null || starting -> "starting"
        tv.buffering -> "buffering"
        s.mode == "phone" && (loading || tv.held || scheduledPlay != null) -> "syncing"
        tv.held -> "starting"
        !tv.playing -> "paused"
        s.mode == "phone" && errors.size < 10 -> "syncing"
        else -> "synced"
    }

    fun snapshot(): JSONObject {
        val s = session
        val out = JSONObject()
            .put("hubConnected", hubConnected)
            .put("devices", devices)
            .put("route", if (initialized) routes.current().toJson() else JSONObject.NULL)
            .put("offsetMs", offsetMs)
            .put("routePolicy", routePolicy)
            .put("pairing", pairing ?: JSONObject.NULL)
            .put("error", error ?: JSONObject.NULL)
        if (s == null) return out.put("session", JSONObject.NULL)
        val syncError = if (s.mode == "phone" && errors.size >= 10) errors.sorted()[errors.size / 2] * 1000 else null
        return out.put("session", JSONObject()
            .put("tvId", s.tvId)
            .put("tvName", s.tvName)
            .put("mode", s.mode)
            .put("contentId", tv.contentId ?: JSONObject.NULL)
            .put("media", tv.media ?: JSONObject.NULL)
            .put("position", tvAt(clock.now()))
            .put("duration", tv.duration)
            .put("playing", tv.playing || (tv.held && wanted) || (starting && wanted))
            .put("rate", tv.rate)
            .put("audioIndex", tv.audioIndex)
            .put("subtitle", tv.subtitle ?: JSONObject.NULL)
            .put("status", status(s))
            .put("syncErrorMs", syncError ?: JSONObject.NULL))
    }

    private fun publish() {
        lastPublish = android.os.SystemClock.elapsedRealtime()
        listener?.invoke(JSONObject().put("snapshot", snapshot()))
    }

    private fun publishThrottled() {
        if (android.os.SystemClock.elapsedRealtime() - lastPublish >= PUBLISH_MS) publish()
    }
}
