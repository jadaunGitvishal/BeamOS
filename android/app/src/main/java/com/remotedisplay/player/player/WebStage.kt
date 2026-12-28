package com.remotedisplay.player.player

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import com.remotedisplay.player.util.WebViewSupport

/**
 * Ref 53: the full-screen WebView (widgets and YouTube), created when first needed. When
 * something else follows, its page is stopped but the WebView is kept for the next one;
 * [trim] releases it if it isn't showing anything. Main thread only.
 */
class WebStage(
    private val host: ViewGroup,
    private val create: () -> WebView,
    private val configure: (WebView, String, (WebView) -> Unit) -> Unit = WebViewSupport::configure,
    private val release: (WebView) -> Unit = WebViewSupport::release,
    private val later: (Long, () -> Unit) -> Unit = Handler(Looper.getMainLooper()).let { h -> { ms, run -> h.postDelayed(run, ms) } }
) {
    constructor(host: ViewGroup, context: Context) : this(host, { WebView(context) })

    private class Page(val tag: String, val load: (WebView) -> Unit)

    var webView: WebView? = null
        private set
    private var page: Page? = null
    private var closed = false

    /** Show a page: [load] starts it. False if there is no WebView (closed, or it can't be created). */
    fun show(tag: String, load: (WebView) -> Unit): Boolean = open(Page(tag, load))

    private fun open(p: Page): Boolean {
        if (closed) return false
        page = p
        host.visibility = View.VISIBLE
        val wv = try {
            webView ?: create().also {
                host.addView(it, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
                webView = it
            }
        } catch (e: Throwable) {
            Log.e("WebStage", "No WebView: ${e.message}")
            return false
        }
        configure(wv, p.tag, ::onGone)
        p.load(wv)
        return true
    }

    /** Something else is on screen: stop the page and its sound. */
    fun hide() {
        host.visibility = View.GONE
        if (page == null) return
        page = null
        webView?.let { it.stopLoading(); it.loadUrl("about:blank") }
    }

    /** Memory is low: give up the WebView unless it is on screen. */
    fun trim() { if (page == null) drop() }

    /** The player screen ends. */
    fun close() {
        closed = true
        hide()
        drop()
    }

    private fun drop() {
        webView?.let(release)
        webView = null
    }

    // Android ended the WebView's process (usually low memory): that WebView is dead. Load
    // the page in a new one if it is still the one to show.
    private fun onGone(gone: WebView) {
        if (gone !== webView) return
        drop()
        val lost = page ?: return
        later(WebViewSupport.RELOAD_DELAY_MS) { if (page === lost && webView == null) open(lost) }
    }
}
