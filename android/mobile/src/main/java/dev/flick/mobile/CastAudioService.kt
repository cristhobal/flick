package dev.flick.mobile

import androidx.annotation.OptIn
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService

/**
 * The cast audio as a media session: its notification and lock-screen
 * controls, and the foreground service that keeps the sound (and the session
 * with the TV) going with the screen off. Media3 makes it foreground while the
 * audio plays and lets it go when it stops; it holds nothing else.
 *
 * The controls act on the cast, not just on this phone's player: pause on the
 * lock screen pauses the TV too (Cast.command), and the position shown is the
 * TV's.
 */
@OptIn(UnstableApi::class)
class CastAudioService : MediaSessionService() {

    private var session: MediaSession? = null

    override fun onCreate() {
        super.onCreate()
        Cast.init(this)
        // Tapping the notification brings back the app as it is, not a second copy of it.
        val open = android.app.PendingIntent.getActivity(
            this, 0,
            android.content.Intent(this, MobileActivity::class.java)
                .setAction(android.content.Intent.ACTION_MAIN)
                .addCategory(android.content.Intent.CATEGORY_LAUNCHER)
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED),
            android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT,
        )
        session = MediaSession.Builder(this, RemoteControls(Cast.player)).setId("vicio-cast").setSessionActivity(open).build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    override fun onTaskRemoved(rootIntent: android.content.Intent?) {
        // Swiped away while nothing plays: nothing to keep alive.
        if (!Cast.player.playWhenReady) stopSelf()
    }

    override fun onDestroy() {
        session?.release()
        session = null
        super.onDestroy()
    }

    private class RemoteControls(player: Player) : ForwardingPlayer(player) {
        override fun play() = Cast.command("play", null)
        override fun pause() = Cast.command("pause", null)
        override fun setPlayWhenReady(playWhenReady: Boolean) = if (playWhenReady) play() else pause()
        override fun seekTo(positionMs: Long) = Cast.command("seek", positionMs / 1000.0)
        override fun seekTo(mediaItemIndex: Int, positionMs: Long) = seekTo(positionMs)
        override fun seekForward() = Cast.command("seek", (Cast.positionMs() + 10_000) / 1000.0)
        override fun seekBack() = Cast.command("seek", (Cast.positionMs() - 10_000).coerceAtLeast(0) / 1000.0)
        override fun getCurrentPosition(): Long = Cast.positionMs()
        override fun getContentPosition(): Long = Cast.positionMs()
        override fun getDuration(): Long = Cast.durationMs()
        override fun getContentDuration(): Long = Cast.durationMs()
        override fun getSeekForwardIncrement(): Long = 10_000
        override fun getSeekBackIncrement(): Long = 10_000
    }
}
