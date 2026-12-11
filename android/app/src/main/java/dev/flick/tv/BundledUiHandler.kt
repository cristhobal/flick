package dev.flick.tv

import android.content.res.AssetManager
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.IOException

/**
 * Serves the Astro build copied to `assets/web` by `pnpm android:web`, the
 * way vercel.json does: real files as they are, every other path (client
 * routes such as /movie/123-title) gets index.html so the SPA boots there.
 */
class BundledUiHandler(private val assets: AssetManager) : WebViewAssetLoader.PathHandler {

    override fun handle(path: String): WebResourceResponse? {
        val clean = path.substringBefore('?').trimStart('/')
        val file = when {
            clean.isEmpty() || clean.endsWith("/") -> "${clean}index.html"
            else -> clean
        }
        open(file)?.let { return it }
        // A missing asset stays a 404; anything else is a client route.
        if ('.' in clean.substringAfterLast('/')) return null
        return open("index.html")
    }

    private fun open(file: String): WebResourceResponse? {
        val stream = try {
            assets.open("$ROOT/$file")
        } catch (_: IOException) {
            return null
        }
        return WebResourceResponse(mimeType(file), "utf-8", stream)
    }

    companion object {
        const val ROOT = "web"
        const val ORIGIN = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/"

        private val MIME_TYPES = mapOf(
            "html" to "text/html",
            "js" to "text/javascript",
            "mjs" to "text/javascript",
            "css" to "text/css",
            "json" to "application/json",
            "txt" to "text/plain",
            "xml" to "application/xml",
            "svg" to "image/svg+xml",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "webp" to "image/webp",
            "ico" to "image/x-icon",
            "woff" to "font/woff",
            "woff2" to "font/woff2",
            "ttf" to "font/ttf",
            "wasm" to "application/wasm",
        )

        private fun mimeType(path: String) =
            MIME_TYPES[path.substringAfterLast('.', "").lowercase()] ?: "application/octet-stream"
    }
}
