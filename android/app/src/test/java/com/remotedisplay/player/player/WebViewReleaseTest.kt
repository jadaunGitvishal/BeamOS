package com.remotedisplay.player.player

import android.content.Context
import android.content.ContextWrapper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import com.remotedisplay.player.util.WebCache
import com.remotedisplay.player.util.WebViewSupport
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** Ref 53: a WebView that leaves the screen is stopped, and destroyed when it isn't kept. */
class WebViewReleaseTest {
    @get:Rule val tmp = TemporaryFolder()
    private val context: Context = ContextWrapper(null)

    private inner class Web : WebView(context) {
        val calls = ArrayList<String>()
        override fun stopLoading() { calls.add("stop") }
        override fun loadUrl(url: String) { calls.add(url) }
        override fun destroy() { calls.add("destroy") }
    }

    private inner class Box : FrameLayout(context) {
        val views = ArrayList<View>()
        override fun addView(child: View) { views.add(child) }
        override fun addView(child: View, params: ViewGroup.LayoutParams?) { views.add(child) }
        override fun removeView(view: View) { views.remove(view) }
    }

    @Test fun releaseStopsBlanksAndDestroys() {
        val w = Web()
        WebViewSupport.release(w)
        assertEquals(listOf("stop", "about:blank", "destroy"), w.calls)
    }

    @Test fun everyRemovalOfAZoneViewDestroysItsWebView() {
        val box = Box(); val zones = ZoneViews(box)
        val next = Web(); val removed = Web(); val cleaned = Web(); val image = View(context)
        zones.show("a", next); zones.show("a", image) // next item
        zones.show("b", removed); zones.remove("b") // teardown, error
        zones.show("c", cleaned); zones.clear() // new layout, end
        for (w in listOf(next, removed, cleaned)) assertEquals(1, w.calls.count { it == "destroy" })
        assertTrue(box.views.isEmpty())
        assertEquals(0, zones.size)
    }

    private val made = ArrayList<Web>()
    private val pending = ArrayList<() -> Unit>()
    private var gone: ((WebView) -> Unit)? = null
    private fun stage(box: Box) = WebStage(box, { Web().also { made.add(it) } },
        configure = { _, _, onGone -> gone = onGone }, later = { _, run -> pending.add(run) })

    @Test fun fullScreen_thePageStopsWhenSomethingElseFollows() {
        val s = stage(Box())
        assertTrue("created only when needed", made.isEmpty())
        s.show("Widget") { it.loadUrl("page") }
        s.hide(); s.hide()
        assertEquals(listOf("page", "stop", "about:blank"), made[0].calls)
        s.show("Widget") { it.loadUrl("page2") }
        assertEquals("the WebView is used again", 1, made.size)
    }

    @Test fun fullScreen_lowMemoryReleasesItOnlyWhenHidden() {
        val box = Box(); val s = stage(box)
        s.show("Widget") { it.loadUrl("page") }
        s.trim()
        assertEquals(listOf("page"), made[0].calls)
        s.hide(); s.trim()
        assertEquals("destroy", made[0].calls.last())
        assertNull(s.webView)
        assertTrue(s.show("Widget") { it.loadUrl("page") })
        assertNotSame(made[0], s.webView)
    }

    @Test fun fullScreen_releasedWithTheScreen_andNotCreatedAgain() {
        val s = stage(Box())
        s.show("YouTube") { it.loadUrl("page") }
        s.close()
        assertEquals("destroy", made[0].calls.last())
        assertFalse(s.show("YouTube") { it.loadUrl("page") })
        assertEquals(1, made.size)
    }

    @Test fun fullScreen_thePageComesBackAfterItsProcessWasEnded() {
        val s = stage(Box())
        s.show("Widget") { it.loadUrl("page") }
        gone!!(made[0])
        assertNull(s.webView)
        pending.removeAt(0)()
        assertSame(made[1], s.webView)
        assertEquals(listOf("page"), made[1].calls)
        // Not if something else is showing by then.
        gone!!(made[1]); s.hide(); pending.removeAt(0)()
        assertEquals(2, made.size)
    }

    @Test fun webViewCacheSize_countsOnlyTheWebViewsFiles() {
        File(tmp.root, "WebView/Default/HTTP Cache").mkdirs()
        File(tmp.root, "WebView/Default/HTTP Cache/x").writeBytes(ByteArray(30))
        File(tmp.root, "update.apk").writeBytes(ByteArray(500))
        assertEquals(30L, WebCache.sizeBytes(tmp.root))
    }
}
