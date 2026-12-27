package com.remotedisplay.player.player.render

import android.app.Activity
import android.content.Context
import android.os.Build
import android.util.Log
import com.remotedisplay.player.player.stats.DisplayProbe
import com.remotedisplay.player.util.DebugLog

/**
 * Ref 38 (rendering, auto only): asks the system for the display mode the playlist
 * needs (refresh rate, and 2160p when the playlist has 4K video), through the window's
 * preferredDisplayModeId (Android 6+). The choice is DisplayModeMatcher's. A switch
 * blanks HDMI for a moment, so it happens at most once per 10 minutes (persisted, so an
 * app restart doesn't reset it) and only when the target differs from the current mode.
 * Some boxes ignore the request; Android 12+ TVs may have a user setting that blocks it.
 */
class DisplayModeController(private val activity: Activity) {
    companion object {
        private const val TAG = "DisplayMode"
        private const val KEY_LAST = "display_mode_last_switch_at"
    }

    private val prefs = activity.getSharedPreferences(RenderSettings.PREFS, Context.MODE_PRIVATE)
    private var lastSignature: String? = null

    /** Main thread. [videos] = the playlist's videos whose format is known. */
    fun apply(videos: List<VideoInfo>) {
        if (!RenderSettings.auto || Build.VERSION.SDK_INT < 23) return
        val sig = videos.joinToString(",") { "${it.width}x${it.height}@${it.fps}/${it.weightSec}" }
        if (sig == lastSignature) return
        val snap = DisplayProbe.snapshot(activity) ?: return
        val target = DisplayModeMatcher.pick(videos, snap.supported, snap.current)
        lastSignature = sig
        if (target == null) {
            Log.i(TAG, "display mode kept: ${snap.outputLabel()}")
            return
        }
        val now = System.currentTimeMillis()
        val last = prefs.getLong(KEY_LAST, 0L)
        if (!DisplayModeMatcher.mayApply(now, last)) {
            DebugLog.i(TAG, "display mode ${target.label()} wanted, but the last switch was ${(now - last) / 1000}s ago (limit 10 min)")
            lastSignature = null   // try again on the next playlist check
            return
        }
        try {
            val attrs = activity.window.attributes
            if (attrs.preferredDisplayModeId == target.id) return
            attrs.preferredDisplayModeId = target.id
            activity.window.attributes = attrs
            prefs.edit().putLong(KEY_LAST, now).apply()
            DebugLog.i(TAG, "display mode requested: ${target.label()} (was ${snap.outputLabel()})")
        } catch (t: Throwable) {
            Log.w(TAG, "display mode request failed: ${t.message}")
        }
    }
}
