package com.remotedisplay.player.player

import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import com.remotedisplay.player.util.WebViewSupport

/**
 * The one view each zone shows. Ref 53: every removal goes through here, so a zone's WebView
 * is always stopped and destroyed with it. Only touches views it added: the activity's own
 * views live in the same container.
 */
class ZoneViews(
    private val container: ViewGroup,
    private val release: (WebView) -> Unit = WebViewSupport::release
) {
    private val views = mutableMapOf<String, View>()

    val size: Int get() = views.size
    operator fun get(zoneId: String): View? = views[zoneId]
    operator fun contains(zoneId: String): Boolean = views.containsKey(zoneId)

    fun show(zoneId: String, view: View) {
        remove(zoneId)
        container.addView(view)
        views[zoneId] = view
    }

    fun remove(zoneId: String) {
        val view = views.remove(zoneId) ?: return
        container.removeView(view)
        if (view is WebView) release(view)
    }

    fun clear() = views.keys.toList().forEach { remove(it) }
}
