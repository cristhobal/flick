package dev.vicio.tv

import android.accessibilityservice.AccessibilityServiceInfo
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.graphics.Color
import android.net.ConnectivityManager
import android.os.Bundle
import android.util.Log
import android.view.Choreographer
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeProvider
import android.view.inputmethod.InputMethodManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.webkit.WebViewAssetLoader
import java.net.Inet4Address

/**
 * VICIO for Android TV: the VICIO web UI in a full-screen WebView.
 *
 * Two sources, picked on every start:
 * - The VICIO dev server on the PC (`pnpm dev:host`, local mode), found on the
 *   home network: plays the movies on the PC's disk.
 * - The UI bundled in the APK (TMDB mode), when the PC isn't serving.
 *
 * The page knows it runs here by "VicioTV" in the user agent and switches to
 * its remote-control layout (src/lib/tv.ts).
 */
class MainActivity : ComponentActivity() {

    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var splash: View
    /** VICIO's opening, over everything until the page is ready. */
    private var opening: Opening? = null
    /** The page loaded now tells the opening how it goes (public/vicio-intro.js). */
    @Volatile private var openingFollowed = false
    private lateinit var servers: ServerFinder
    private lateinit var videoLayer: FrameLayout
    private lateinit var nativePlayer: NativePlayer
    private val artwork = Artwork()
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null

    /** The PC server in use, or null for the bundled UI. */
    private var server: String? = null

    /**
     * A title to open, from the launcher's vicio://movie/123-… link: the page takes
     * it once (Bridge.takeLaunchPath) when it starts, or on vicio:launch-path.
     */
    @Volatile private var launchPath: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        launchPath = launchPathOf(intent)
        servers = ServerFinder(this)
        // Loading the WebView's code, and most of the library's artwork, need nothing from
        // the screen: both start now, on their own threads.
        Thread({ runCatching { WebView.getWebViewClassLoader() } }, "webview").start()
        servers.last()?.let(artwork::begin)

        // The VICIO "V", on the app's background around it: exactly what the launcher
        // shows while it opens the app, and the first frame of the opening, so neither
        // hand-over can be seen.
        splash = FrameLayout(this).apply {
            setBackgroundColor(BACKGROUND)
            val size = Opening.isotypeSize(resources.displayMetrics.heightPixels)
            addView(android.widget.ImageView(this@MainActivity).apply {
                setImageResource(R.drawable.vicio_isotype)
                scaleType = android.widget.ImageView.ScaleType.FIT_CENTER
            }, FrameLayout.LayoutParams(size, size, Gravity.CENTER))
        }
        root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(splash)
        }
        // From the start in the window: adding a surface to it later makes Android
        // rebuild the window's own, a black frame.
        opening = Opening(this, ::openingOver).also(root::addView)
        setContentView(root)

        // The PC is looked for while the WebView starts, which takes about a second.
        servers.find { found ->
            sought = true
            soughtServer = found
            if (::webView.isInitialized) chooseSource()
        }

        // The system's launch screen is plain (values-v31/themes.xml): the V is
        // this one, on screen from the first frame. Everything else waits for that
        // frame — starting the WebView takes about a second on the box, and until
        // the first frame the system's screen stays up.
        Choreographer.getInstance().postFrameCallback {
            root.post { if (!isDestroyed) setUp() }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setUp() {
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and
            android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/", BundledUiHandler(assets))
            .build()

        screenReader = screenReaderOn()
        webView = PageView(this).apply {
            setBackgroundColor(BACKGROUND)
            overScrollMode = WebView.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            isFocusable = true
            isFocusableInTouchMode = true
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            // The page sets its own viewport width (1024 CSS px) on TV.
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.setSupportZoom(false)
            settings.textZoom = 100
            settings.setNeedInitialFocus(false)
            settings.userAgentString = "${settings.userAgentString} VicioTV/1"
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? = artwork.response(request.url) ?: assetLoader.shouldInterceptRequest(request.url)

                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                    // A new page owns no native playback.
                    stopNative()
                    openingFollowed = false
                }

                // The splash hands over to the page once the page's opening is on
                // screen (Bridge.introShown). Not at its first commit: that frame can
                // be the page before the opening's script ran — empty — and the V
                // blinked. Loaded without an opening (it plays once per start), the
                // loaded page takes over.
                override fun onPageFinished(view: WebView, url: String) {
                    hideSplash()
                    watchHydration()
                    // Not our page (or an old one): nobody will say when it's ready.
                    if (!openingFollowed) opening?.finish()
                }

                override fun onReceivedError(
                    view: WebView,
                    request: WebResourceRequest,
                    error: WebResourceError,
                ) {
                    // The PC went away: fall back to the bundled UI.
                    if (request.isForMainFrame && server != null) {
                        Log.w(TAG, "server unreachable (${error.description}), using bundled UI")
                        loadBundled()
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                // The player's own trace ("[player] …", src/lib/player-log.ts), for adb logcat.
                override fun onConsoleMessage(message: android.webkit.ConsoleMessage): Boolean {
                    val text = message.message()
                    if (text.startsWith("[player]")) Log.i(TAG, text)
                    return false
                }

                override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                    exitFullscreen()
                    fullscreenView = view
                    fullscreenCallback = callback
                    root.addView(view, FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT,
                    ))
                    webView.visibility = View.INVISIBLE
                }

                override fun onHideCustomView() = exitFullscreen()

                // No grey "play" poster on <video> elements without one: during
                // native playback the page's <video> is only a stand-in drawn over
                // the real picture (NativePlayer).
                override fun getDefaultVideoPoster(): android.graphics.Bitmap =
                    android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888)
            }
            addJavascriptInterface(Bridge(), "VicioTV")
        }

        // Under the WebView: the native video surface (see NativePlayer). The
        // page turns transparent over it while a local file plays.
        videoLayer = FrameLayout(this)
        nativePlayer = NativePlayer(this, videoLayer) { event ->
            webView.evaluateJavascript("window.__vicioNative&&window.__vicioNative($event)", null)
        }
        root.addView(videoLayer, 0)
        root.addView(webView, 1)
        webView.requestFocus()

        onBackPressedDispatcher.addCallback(this) {
            if (fullscreenView != null) {
                fullscreenCallback?.onCustomViewHidden()
                exitFullscreen()
                return@addCallback
            }
            // The page closes menus, leaves the player or goes back a page;
            // false means it is on its home screen.
            webView.evaluateJavascript(
                "(function(){try{return window.__vicioTvBack?window.__vicioTvBack():false}catch(e){return false}})()"
            ) { handled -> if (handled != "true") finish() }
        }

        chooseSource()
    }

    /** Someone listens to the screen (TalkBack, a braille display), or not. */
    private var screenReader = false

    private fun screenReaderOn(): Boolean =
        getSystemService(AccessibilityManager::class.java)
            ?.getEnabledAccessibilityServiceList(
                AccessibilityServiceInfo.FEEDBACK_SPOKEN or AccessibilityServiceInfo.FEEDBACK_BRAILLE,
            )?.isNotEmpty() == true

    /**
     * The WebView, describing its page to accessibility services only when one of them
     * reads the screen. Any service switches that on otherwise — also those that just
     * watch the remote's keys, like MyOS's Home button — and the page was then
     * described all over again on every press: ~100 ms of the box's time each.
     */
    private inner class PageView(context: Context) : WebView(context) {
        override fun getAccessibilityNodeProvider(): AccessibilityNodeProvider? =
            if (screenReader) super.getAccessibilityNodeProvider() else null
    }

    override fun onResume() {
        super.onResume()
        // It may have been switched on in Settings meanwhile.
        screenReader = screenReaderOn()
    }

    /** The opening has opened on the app: nothing is left of it. */
    private fun openingOver() {
        val view = opening ?: return
        opening = null
        splash.visibility = View.GONE
        root.removeView(view)
        NativePlayer.warmUp(this)
        if (::webView.isInitialized) webView.evaluateJavascript("window.__vicioOpened&&window.__vicioOpened()", null)
    }

    /** The remote can't reach the app under the opening: an OK would press Play. */
    @SuppressLint("RestrictedApi")
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val opening = opening ?: run {
            if (server == null) bundledKeys++
            return super.dispatchKeyEvent(event)
        }
        if (event.keyCode == KeyEvent.KEYCODE_BACK) {
            if (event.action == KeyEvent.ACTION_UP) finish()
            return true
        }
        if (event.isSystem) return super.dispatchKeyEvent(event) // volume…
        if (event.action == KeyEvent.ACTION_DOWN) opening.skip()
        return true
    }

    override fun onRestart() {
        super.onRestart()
        // Back from the background on the bundled UI: the PC may be up now.
        if (server == null && ::webView.isInitialized) {
            servers.findSaved { found ->
                if (found != null) loadServer(found) else main.postDelayed(lookAgain, LOOK_AGAIN_MS)
            }
        }
    }

    /** The PC has been looked for, and where it is (null: nowhere). */
    private var sought = false
    private var soughtServer: String? = null

    private fun chooseSource() {
        if (!sought) return // called again once it's known
        soughtServer?.let(::loadServer) ?: loadBundled()
    }

    private val main = android.os.Handler(android.os.Looper.getMainLooper())
    private var hydrationRetries = 0

    /**
     * The app is one React island; Astro drops its `ssr` attribute once it
     * has started. Still there after a while means the page failed to boot
     * (e.g. the dev server serving outdated dependencies): reload once, then
     * fall back to the bundled UI instead of a black screen.
     */
    private fun watchHydration() {
        main.removeCallbacksAndMessages(HYDRATION)
        main.postAtTime({
            webView.evaluateJavascript(
                "!!document.querySelector('astro-island[ssr]')"
            ) { stuck ->
                if (stuck != "true") {
                    hydrationRetries = 0
                    return@evaluateJavascript
                }
                Log.w(TAG, "page did not start (${server ?: "bundled"})")
                if (hydrationRetries++ == 0) webView.reload()
                else if (server != null) loadBundled()
            }
        }, HYDRATION, android.os.SystemClock.uptimeMillis() + HYDRATION_TIMEOUT_MS)
    }

    /**
     * On the bundled UI the PC is still looked for: it may be starting. It takes over (also
     * under the opening) only if the remote hasn't been touched, not to change the page
     * under whoever is using it.
     */
    private var bundledKeys = 0
    private val lookAgain = object : Runnable {
        override fun run() {
            if (server != null || bundledKeys > 0 || isDestroyed) return
            val answer = { found: String? ->
                if (server == null && bundledKeys == 0 && !isDestroyed) {
                    if (found == null) main.postDelayed(this, LOOK_AGAIN_MS)
                    else loadServer(found)
                }
            }
            // Where it was: one request. The whole network only if it has never been found.
            if (servers.last() != null) servers.findSaved(answer) else servers.find(answer)
        }
    }

    private fun loadServer(url: String) {
        if (isFinishing || isDestroyed) return
        Log.i(TAG, "using VICIO server $url")
        server = url
        hydrationRetries = 0
        webView.loadUrl(url)
    }

    private fun loadBundled() {
        if (isFinishing || isDestroyed) return
        server = null
        hydrationRetries = 1
        bundledKeys = 0
        webView.loadUrl(BundledUiHandler.ORIGIN)
        main.removeCallbacks(lookAgain)
        main.postDelayed(lookAgain, LOOK_AGAIN_MS)
    }

    private fun exitFullscreen() {
        fullscreenView?.let(root::removeView)
        fullscreenView = null
        fullscreenCallback = null
        webView.visibility = View.VISIBLE
        webView.requestFocus()
    }

    /** Brought back by the launcher on another title: the running page goes there. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val path = launchPathOf(intent) ?: return
        launchPath = path
        if (::webView.isInitialized) {
            stopNative()
            webView.evaluateJavascript("dispatchEvent(new Event('vicio:launch-path'))", null)
        }
    }

    override fun onStop() {
        main.removeCallbacks(lookAgain) // onRestart looks again.
        super.onStop()
        // Leaving the app (Home, another app): don't keep playing behind it.
        if (::nativePlayer.isInitialized && nativePlayer.active) nativePlayer.pause()
    }

    private fun stopNative() {
        if (!nativePlayer.active) return
        nativePlayer.release()
        webView.setBackgroundColor(BACKGROUND)
    }

    override fun onDestroy() {
        if (::nativePlayer.isInitialized) nativePlayer.release()
        servers.shutdown()
        artwork.shutdown()
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }

    /** `window.VicioTV` in the page. Kept to harmless calls only. */
    /** Hides the splash once the WebView has drawn what the page shows now. */
    private fun hideSplash() {
        if (splash.visibility == View.GONE) return
        webView.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                splash.visibility = View.GONE
            }
        })
    }

    private inner class Bridge {
        /** public/vicio-intro.js: the opening is painted (its first frame is this splash's V). */
        @JavascriptInterface
        fun introShown() = runOnUiThread { hideSplash() }

        /** The opening is the app's and it's on: this page is to tell it how it goes. */
        @JavascriptInterface
        fun openingActive(): Boolean {
            openingFollowed = opening != null
            return openingFollowed
        }

        /** How much of what the page loads is in (0–1). */
        @JavascriptInterface
        fun openingProgress(done: Double) {
            opening?.progress = done.toFloat()
        }

        /** The page's first screen is built: once it's also drawn, the opening ends on it. */
        @JavascriptInterface
        fun openingReady() = runOnUiThread {
            if (isDestroyed) return@runOnUiThread
            webView.postVisualStateCallback(1, object : WebView.VisualStateCallback() {
                override fun onComplete(requestId: Long) {
                    splash.visibility = View.GONE
                    opening?.finish()
                }
            })
        }

        @JavascriptInterface
        fun exitApp() = runOnUiThread { finish() }

        @JavascriptInterface
        fun showKeyboard() = runOnUiThread {
            webView.requestFocus()
            (getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager)
                .showSoftInput(webView, InputMethodManager.SHOW_IMPLICIT)
        }

        /** The title the launcher opened the app on ("/movie/123-…"), once; "" if none. */
        @JavascriptInterface
        fun takeLaunchPath(): String {
            val path = launchPath ?: return ""
            launchPath = null
            return path
        }

        /** Where the UI comes from: "pc" (local library) or "app" (TMDB). */
        @JavascriptInterface
        fun source(): String = if (server != null) "pc" else "app"

        /** The box's name in Android settings ("Sala"): how it shows up in VICIO Cast. */
        @JavascriptInterface
        fun deviceName(): String =
            android.provider.Settings.Global.getString(contentResolver, android.provider.Settings.Global.DEVICE_NAME)
                ?.takeIf { it.isNotBlank() } ?: android.os.Build.MODEL

        /**
         * Gets the artwork in [pathsJson] (["/w342/abc.jpg", …]) from the PC into memory
         * (see Artwork). [keep]: for as long as the app is open. The page hears how it goes
         * in `__vicioArtwork(id, settled, ended)`. False: there's no PC to ask.
         */
        @JavascriptInterface
        fun loadArtwork(id: Int, pathsJson: String, keep: Boolean): Boolean {
            val origin = server ?: return false
            val paths = try {
                org.json.JSONArray(pathsJson).let { list -> List(list.length()) { list.getString(it) } }
            } catch (_: org.json.JSONException) {
                return false
            }
            var told = 0L
            artwork.load(origin, paths, keep) { settled, ended ->
                val now = android.os.SystemClock.uptimeMillis()
                if (ended || now - told >= 200) {
                    told = now
                    runOnUiThread {
                        if (!isDestroyed) webView.evaluateJavascript(
                            "window.__vicioArtwork&&window.__vicioArtwork($id,$settled,$ended)", null)
                    }
                }
            }
            return true
        }

        // ---- Native playback (src/lib/native-video.ts) ----

        /** The device's decoders, as JSON (see NativePlayer.capabilities). */
        @JavascriptInterface
        fun nativeCapabilities(): String = NativePlayer.capabilities(this@MainActivity).toString()

        /** [subtitleIndex] < 0: no subtitles. [subtitleTrackId]: its Matroska track number. */
        @JavascriptInterface
        fun nativeLoad(
            url: String,
            startSeconds: Double,
            audioIndex: Int,
            subtitleIndex: Int,
            subtitleTrackId: String,
            play: Boolean,
        ) = runOnUiThread {
            // Only the VICIO server the page came from: never an arbitrary URL.
            val origin = server ?: return@runOnUiThread
            if (!url.startsWith(origin.trimEnd('/') + "/api/")) return@runOnUiThread
            webView.setBackgroundColor(Color.TRANSPARENT)
            Log.i(TAG, "bridge load start=${startSeconds}s audio=$audioIndex play=$play")
            val subtitle = if (subtitleIndex >= 0) NativePlayer.SubtitleChoice(subtitleIndex, subtitleTrackId) else null
            nativePlayer.load(url, (startSeconds * 1000).toLong(), audioIndex, subtitle, play)
        }

        @JavascriptInterface
        fun nativeSelectSubtitle(subtitleIndex: Int, subtitleTrackId: String) = runOnUiThread {
            nativePlayer.selectSubtitle(
                if (subtitleIndex >= 0) NativePlayer.SubtitleChoice(subtitleIndex, subtitleTrackId) else null
            )
        }

        @JavascriptInterface
        fun nativePlay() = runOnUiThread { Log.i(TAG, "bridge play"); nativePlayer.play() }

        @JavascriptInterface
        fun nativePause() = runOnUiThread { Log.i(TAG, "bridge pause"); nativePlayer.pause() }

        @JavascriptInterface
        fun nativeSeek(seconds: Double) = runOnUiThread { Log.i(TAG, "bridge seek ${seconds}s"); nativePlayer.seek((seconds * 1000).toLong()) }

        @JavascriptInterface
        fun nativeSetRate(rate: Double) = runOnUiThread { nativePlayer.setRate(rate.toFloat()) }

        @JavascriptInterface
        fun nativeSetVolume(volume: Double) = runOnUiThread { nativePlayer.setVolume(volume.toFloat()) }

        @JavascriptInterface
        fun nativeSelectAudio(index: Int) = runOnUiThread { nativePlayer.selectAudio(index) }

        /** The page's <video> box in CSS px, and the page's width in CSS px. */
        @JavascriptInterface
        fun nativeSetRect(x: Double, y: Double, width: Double, height: Double, viewportWidth: Double) = runOnUiThread {
            if (viewportWidth <= 0) return@runOnUiThread
            val ratio = webView.width / viewportWidth.toFloat()
            nativePlayer.setRect(x.toFloat(), y.toFloat(), width.toFloat(), height.toFloat(), ratio)
        }

        @JavascriptInterface
        fun nativeStop() = runOnUiThread { stopNative() }

        @JavascriptInterface
        fun nativePrewarm(url: String) {
            Log.i(TAG, "bridge prewarm")
            nativePlayer.prewarm(url)
        }
    }

    companion object {
        const val TAG = "VicioTV"

        /** The app's background, zinc-950 (res/values/colors.xml, the web theme's --background). */
        val BACKGROUND = Color.rgb(0x09, 0x09, 0x0B)

        /**
         * vicio://movie/123-title (or series/anime, optionally /season-1/episode-2)
         * → "/movie/123-title". Anything else is ignored: the link only picks a page.
         */
        fun launchPathOf(intent: Intent?): String? {
            val uri: Uri = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.data ?: return null
            if (uri.scheme != "vicio") return null
            val path = "/" + listOfNotNull(uri.host, uri.path?.trim('/')?.takeIf { it.isNotEmpty() }).joinToString("/")
            return path.takeIf { LAUNCH_PATH.matches(it) }
        }

        private val LAUNCH_PATH = Regex("^/(movie|series|anime)/\\d+[a-z0-9-]*(/season-\\d+/episode-\\d+)?$")
        private val HYDRATION = Any()
        /** The dev server compiles on demand; the box needs a few seconds. */
        private const val HYDRATION_TIMEOUT_MS = 12_000L
        private const val LOOK_AGAIN_MS = 5_000L

        /** IPv4 address of this device on the home network, if any. */
        fun localAddress(context: Context): Inet4Address? {
            val connectivity = context.getSystemService(ConnectivityManager::class.java)
            val link = connectivity.getLinkProperties(connectivity.activeNetwork) ?: return null
            return link.linkAddresses
                .map { it.address }
                .filterIsInstance<Inet4Address>()
                .firstOrNull { it.isSiteLocalAddress }
        }
    }
}
