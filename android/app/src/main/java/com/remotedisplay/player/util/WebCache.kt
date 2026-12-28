package com.remotedisplay.player.util

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import java.io.File

/**
 * Ref 53: keeps the WebView's own disk cache (files of widgets and web pages) bounded. Android
 * limits it itself, but the limit depends on the WebView version. Pages keep running while it
 * is emptied, and their saved data (local storage, cookies) is not touched.
 */
object WebCache {
    const val MAX_BYTES = 100L * 1024 * 1024
    private const val CHECK_EVERY_MS = 60 * 60_000L
    // Where Chromium keeps it, by WebView version.
    private val DIRS = listOf("WebView", "org.chromium.android_webview")
    private var lastCheckAt: Long? = null

    fun sizeBytes(cacheDir: File): Long =
        DIRS.sumOf { d -> File(cacheDir, d).walkTopDown().filter { it.isFile }.sumOf { it.length() } }

    /** Empty the cache if it is too large. Looks at most once an hour; call off the main thread. */
    fun keepBounded(context: Context) {
        val now = System.nanoTime() / 1_000_000
        synchronized(this) {
            lastCheckAt?.let { if (now - it < CHECK_EVERY_MS) return }
            lastCheckAt = now
        }
        val size = sizeBytes(context.cacheDir ?: return)
        if (size <= MAX_BYTES) return
        Log.i("WebCache", "WebView cache is ${size / (1024 * 1024)}MB, emptying it")
        Handler(Looper.getMainLooper()).post {
            // clearCache works on the whole app's cache, but needs some WebView to call it on.
            try { WebView(context).apply { clearCache(true); destroy() } }
            catch (e: Throwable) { Log.w("WebCache", "clearCache: ${e.message}") }
        }
    }
}
