package dev.flick.mobile

import android.Manifest
import android.annotation.SuppressLint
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
    /** This screen's channel for cast updates; a newer screen replaces it (see onDestroy). */
    private val castListener: (JSONObject) -> Unit = { detail -> runOnUiThread { dispatch(detail) } }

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
                else -> finish()
            }
        }
        findServer()
    }

    override fun onResume() {
        super.onResume()
        // The latest state, in case anything was missed while in the background.
        Cast.listener = castListener
        if (::webView.isInitialized) dispatch(JSONObject().put("snapshot", Cast.snapshot()))
    }

    private fun findServer() {
        message.text = getString(R.string.searching)
        message.visibility = View.GONE
        // Only if the search takes a while (it usually takes well under a second).
        root.postDelayed({ if (server == null) message.visibility = View.VISIBLE }, 1500)
        ServerFinder(this).find { found ->
            if (found == null) {
                message.text = getString(R.string.not_found)
                return@find
            }
            server = found
            Cast.connect(found)
            message.visibility = View.GONE
            webView.loadUrl(found)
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
        if (splash.visibility == View.GONE) return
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
    }

    private companion object {
        const val TAG = "VicioMobile"
        val BACKGROUND = Color.rgb(0x09, 0x09, 0x0B)
    }
}
