package dev.vicio.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject

/**
 * VICIO on a phone: the library UI from the PC's server (the same page the TV
 * loads, in its touch layout), plus the `VicioCast` bridge for casting to a
 * VICIO TV (Cast, CastAudioService).
 */
class MobileActivity : ComponentActivity() {

    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var message: TextView
    /** The VICIO "V": exactly the first frame of the page's opening (public/vicio-intro.js), so the hand-over can't be seen. */
    private lateinit var splash: FrameLayout
    private lateinit var splashV: android.widget.ImageView
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null
    private var server: String? = null
    private var searching = false
    /** The title the app was opened on from the launcher, until there is a server to load it from. */
    private var launchPath: String? = null
    /** This screen's channel for cast updates; a newer screen replaces it (see onDestroy). */
    private val castListener: (JSONObject) -> Unit = { detail ->
        runOnUiThread {
            dispatch(detail)
            // Sent to the TV from the floating window: the window goes away, the TV has it.
            if (inPipMode && detail.optJSONObject("toTvResult")?.optBoolean("ok") == true) moveTaskToBack(true)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Cast.init(this)
        root = FrameLayout(this).apply { setBackgroundColor(BACKGROUND) }
        setContentView(root)
        setUpWebView()
        message = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 16f
            gravity = Gravity.CENTER
            setPadding(64, 0, 64, 0)
            setOnClickListener { findServer() }
        }
        splash = FrameLayout(this).apply { setBackgroundColor(BACKGROUND) }
        splashV = android.widget.ImageView(this).apply {
            setImageResource(R.drawable.vicio_isotype)
            scaleType = android.widget.ImageView.ScaleType.FIT_CENTER
        }
        splash.addView(splashV, FrameLayout.LayoutParams(0, 0, Gravity.CENTER))
        root.addView(splash, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        // The opening's V is 40.8u wide, u = min(1vh, 0.95vw) of the page's area.
        splash.addOnLayoutChangeListener { _, l, t, r, b, _, _, _, _ ->
            val u = minOf((b - t) / 100f, (r - l) * 0.0095f)
            val size = (40.8f * u).toInt()
            val params = splashV.layoutParams as FrameLayout.LayoutParams
            if (params.width != size) {
                params.width = size
                params.height = size
                splashV.post { splashV.layoutParams = params }
            }
        }
        message.setBackgroundColor(Color.TRANSPARENT)
        root.addView(message, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM).apply { bottomMargin = 160 })
        Cast.listener = castListener
        onBackPressedDispatcher.addCallback(this) {
            when {
                fullscreenView != null -> {
                    fullscreenCallback?.onCustomViewHidden()
                    exitFullscreen()
                }
                webView.canGoBack() -> webView.goBack()
                // Leaving the app with Back while a movie plays: it stays in the floating window.
                pipEligible && packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE) &&
                    runCatching { enterPictureInPictureMode(pipParams()) }.getOrDefault(false) -> Unit
                else -> finish()
            }
        }
        if (savedInstanceState == null) launchPath = launchPathOf(intent)
        findServer()
    }

    /** Brought back by the launcher on another title: the running page goes there. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val path = launchPathOf(intent) ?: return
        if (server == null) {
            launchPath = path
            if (!searching) findServer()
            return
        }
        if (fullscreenView != null) {
            fullscreenCallback?.onCustomViewHidden()
            exitFullscreen()
        }
        // In place of what was on: Back returns to the launcher, not to the previous title.
        webView.evaluateJavascript(
            "if (location.pathname !== '$path') { history.replaceState(null, '', '$path'); dispatchEvent(new PopStateEvent('popstate')) }", null,
        )
    }

    override fun onResume() {
        super.onResume()
        leftPip = false
        // The latest state, in case anything was missed while in the background.
        Cast.listener = castListener
        if (::webView.isInitialized) dispatch(JSONObject().put("snapshot", Cast.snapshot()))
    }

    private fun findServer() {
        message.text = getString(R.string.searching)
        message.visibility = View.GONE
        // Only if the search takes a while (it usually takes well under a second).
        root.postDelayed({ if (server == null) message.visibility = View.VISIBLE }, 1500)
        searching = true
        ServerFinder(this).find { found ->
            searching = false
            if (isDestroyed) return@find
            if (found == null) {
                message.text = getString(R.string.not_found)
                return@find
            }
            server = found
            Cast.connect(found)
            message.visibility = View.GONE
            webView.loadUrl(found.trimEnd('/') + (launchPath ?: "/"))
            launchPath = null
            // If the page shows no opening (already shown in this run), it takes over once loaded.
            root.postDelayed({ hideSplash() }, 8000)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setUpWebView() {
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0)
        webView = WebView(this).apply {
            setBackgroundColor(BACKGROUND)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.userAgentString = "${settings.userAgentString} VicioMobile/1"
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView, url: String) {
                    // No opening this time (shown once per app start): the page takes over.
                    view.evaluateJavascript("!!document.getElementById('vicio-intro')") { shown -> if (shown != "true") hideSplash() }
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) {
                        Log.w(TAG, "page failed: ${error.description}")
                        server = null
                        message.text = getString(R.string.not_found)
                        message.visibility = View.VISIBLE
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                    exitFullscreen()
                    fullscreenView = view
                    fullscreenCallback = callback
                    root.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                    webView.visibility = View.INVISIBLE
                    requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    immersive(true)
                }

                override fun onHideCustomView() = exitFullscreen()

                // No grey "play" poster on <video> elements while they load: black, and
                // the page's own loader (as in the TV app).
                override fun getDefaultVideoPoster(): android.graphics.Bitmap =
                    android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888)
            }
            addJavascriptInterface(Bridge(), "VicioCast")
            addJavascriptInterface(AppBridge(), "VicioApp")
        }
        root.addView(webView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        // Android 15+ draws the app under the status and navigation bars: keep the page clear of them
        // (the fullscreen player covers everything on its own).
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            webView.setPadding(0, 0, 0, 0)
            (webView.layoutParams as FrameLayout.LayoutParams).setMargins(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            webView.requestLayout()
            if (::splash.isInitialized) {
                (splash.layoutParams as FrameLayout.LayoutParams).setMargins(bars.left, bars.top, bars.right, bars.bottom)
                splash.requestLayout()
            }
            insets
        }
    }

    /** Hides the splash once the WebView has drawn what the page shows now (the opening's first frame). */
    private fun hideSplash() {
        // Closed before the page took over: there is no page any more.
        if (isDestroyed || splash.visibility == View.GONE) return
        webView.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                splash.visibility = View.GONE
            }
        })
    }

    /** `window.VicioApp`: public/vicio-intro.js says when its first frame is on screen. */
    private inner class AppBridge {
        @JavascriptInterface
        fun introShown() = runOnUiThread { hideSplash() }

        /**
         * Something is being watched (src/lib/keep-awake.ts): the screen stays on and at
         * its brightness — Android neither dims it nor turns it off while the flag is set.
         */
        @JavascriptInterface
        fun keepAwake(on: Boolean) = runOnUiThread {
            if (on) window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }

        /**
         * The player (src/lib/pip.ts): whether leaving the app now should leave the
         * movie in a floating window (playing, fullscreen or not), and the picture's shape.
         */
        @JavascriptInterface
        fun pip(eligible: Boolean, playing: Boolean, width: Int, height: Int) = runOnUiThread {
            pipEligible = eligible
            pipPlaying = playing
            if (width > 0 && height > 0) pipAspect = android.util.Rational(width, height)
            updatePipParams()
        }
    }

    // ---- Picture-in-picture: the movie keeps playing in a floating window ----

    private var pipEligible = false
    private var pipPlaying = false
    private var pipAspect = android.util.Rational(16, 9)
    private var pipReceiver: android.content.BroadcastReceiver? = null

    private fun pipParams(): android.app.PictureInPictureParams {
        // Always a 16:9 window, whatever the movie's shape (a 2.39:1 film made a thin
        // strip of it): wider pictures get black bars inside it, as on a TV.
        val aspect = android.util.Rational(16, 9)
        val playing = pipPlaying
        val action = android.app.RemoteAction(
            android.graphics.drawable.Icon.createWithResource(this, if (playing) R.drawable.ic_pip_pause else R.drawable.ic_pip_play),
            getString(if (playing) R.string.pip_pause else R.string.pip_play),
            getString(if (playing) R.string.pip_pause else R.string.pip_play),
            android.app.PendingIntent.getBroadcast(
                this,
                if (playing) 1 else 2,
                android.content.Intent(PIP_ACTION).setPackage(packageName).putExtra("action", if (playing) "pause" else "play"),
                android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT,
            ),
        )
        val toTv = android.app.RemoteAction(
            android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_pip_tv),
            getString(R.string.pip_to_tv),
            getString(R.string.pip_to_tv),
            android.app.PendingIntent.getBroadcast(
                this,
                3,
                android.content.Intent(PIP_ACTION).setPackage(packageName).putExtra("action", "to-tv"),
                android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT,
            ),
        )
        val builder = android.app.PictureInPictureParams.Builder()
            .setAspectRatio(aspect)
            .setActions(listOf(action, toTv))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Swiping home goes straight into the window, with the system's animation.
            builder.setAutoEnterEnabled(pipEligible).setSeamlessResizeEnabled(true)
        }
        return builder.build()
    }

    private fun updatePipParams() {
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) return
        runCatching { setPictureInPictureParams(pipParams()) }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Before Android 12 the app asks for the window itself as the user leaves.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S && pipEligible &&
            packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
        ) {
            runCatching { enterPictureInPictureMode(pipParams()) }
        }
    }

    private var inPipMode = false
    /** Out of the window but not back on screen yet: either expanding (onResume follows) or closed with its ✕ (onStop does). */
    private var leftPip = false

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: android.content.res.Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        inPipMode = isInPictureInPictureMode
        if (isInPictureInPictureMode) {
            leftPip = false
            val receiver = object : android.content.BroadcastReceiver() {
                override fun onReceive(context: android.content.Context, intent: android.content.Intent) {
                    val action = intent.getStringExtra("action") ?: return
                    dispatchPip("vicio-pip-action", JSONObject().put("action", action))
                }
            }
            pipReceiver = receiver
            androidx.core.content.ContextCompat.registerReceiver(
                this, receiver, android.content.IntentFilter(PIP_ACTION), androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED,
            )
        } else {
            pipReceiver?.let { runCatching { unregisterReceiver(it) } }
            pipReceiver = null
            if (lifecycle.currentState == androidx.lifecycle.Lifecycle.State.CREATED) pauseClosedPip(close = true)
            else leftPip = true
        }
        dispatchPip("vicio-pip", JSONObject().put("on", isInPictureInPictureMode))
    }

    override fun onStop() {
        super.onStop()
        // Still in the window (the screen went off): pause only. Out of it without coming
        // back on screen: it was closed with its ✕.
        if (leftPip) pauseClosedPip(close = true)
        else if (inPipMode) pauseClosedPip(close = false)
    }

    /**
     * The window was closed with its ✕: the movie stops there instead of playing on,
     * unseen, and the app closes with it (as other video apps do). The page gets a
     * moment to pause and save where it was first.
     */
    private var closing = false
    private fun pauseClosedPip(close: Boolean) {
        leftPip = false
        dispatchPip("vicio-pip-action", JSONObject().put("action", "pause"))
        if (!close || closing) return
        closing = true
        root.postDelayed({ if (!isFinishing) finishAndRemoveTask() }, 700)
    }

    private fun dispatchPip(event: String, detail: JSONObject) {
        if (!::webView.isInitialized) return
        webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('$event',{detail:$detail}))", null)
    }

    private fun exitFullscreen() {
        val view = fullscreenView ?: return
        root.removeView(view)
        fullscreenView = null
        fullscreenCallback = null
        webView.visibility = View.VISIBLE
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        immersive(false)
    }

    private fun immersive(on: Boolean) {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        if (on) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun dispatch(detail: JSONObject) {
        if (!::webView.isInitialized) return
        webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('vicio-cast',{detail:$detail}))", null)
    }

    private fun askNotificationPermission() {
        // The cast audio's notification (lock-screen controls) needs it on Android 13+.
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
    }

    override fun onDestroy() {
        // Only our own: when a newer screen took over (opened from the notification), the
        // old one closing must not cut the new one's updates.
        if (Cast.listener === castListener) Cast.listener = null
        webView.destroy()
        super.onDestroy()
    }

    /** `window.VicioCast` (src/lib/cast/sender.ts). */
    private inner class Bridge {
        @JavascriptInterface
        fun snapshot(): String = Cast.snapshot().toString()

        @JavascriptInterface
        fun refresh() = Cast.refresh()

        @JavascriptInterface
        fun pair(tvId: String) = Cast.pair(tvId)

        @JavascriptInterface
        fun confirmPair(tvId: String, code: String) = Cast.confirmPair(tvId, code)

        @JavascriptInterface
        fun cancelPair() = Cast.cancelPair()

        @JavascriptInterface
        fun start(request: String) {
            runOnUiThread { askNotificationPermission() }
            runCatching { JSONObject(request) }.getOrNull()?.let(Cast::start)
        }

        @JavascriptInterface
        fun command(action: String, value: String) {
            val parsed: Any? = runCatching { JSONObject("{\"v\":$value}").opt("v") }.getOrNull()
            Cast.command(action, if (parsed == JSONObject.NULL) null else parsed)
        }

        @JavascriptInterface
        fun stop() = Cast.stop()

        @JavascriptInterface
        fun setOffset(ms: Int) = Cast.setOffset(ms)

        @JavascriptInterface
        fun setRoutePolicy(policy: String) = Cast.setRoutePolicy(policy)

        @JavascriptInterface
        fun sendToTv(request: String) {
            runCatching { JSONObject(request) }.getOrNull()?.let(Cast::sendToTv)
        }

        @JavascriptInterface
        fun handoffDone(result: String) {
            runCatching { JSONObject(result) }.getOrNull()?.let(Cast::handoffDone)
        }
    }

    private companion object {
        const val PIP_ACTION = "dev.vicio.mobile.PIP_ACTION"
        const val TAG = "VicioMobile"
        val BACKGROUND = Color.rgb(0x09, 0x09, 0x0B)

        /**
         * vicio://watch/movie/123-title (or series/anime, optionally /season-1/episode-2;
         * without "watch", the title's page) → "/watch/movie/123-title". Anything else is
         * ignored: the link only picks a page.
         */
        fun launchPathOf(intent: Intent?): String? {
            val uri = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.data ?: return null
            if (uri.scheme != "vicio") return null
            val path = "/" + listOfNotNull(uri.host, uri.path?.trim('/')?.takeIf { it.isNotEmpty() }).joinToString("/")
            return path.takeIf { LAUNCH_PATH.matches(it) }
        }

        private val LAUNCH_PATH = Regex("^/(watch/)?(movie|series|anime)/\\d+[a-z0-9-]*(/season-\\d+/episode-\\d+)?$")
    }
}
