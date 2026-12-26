package com.remotedisplay.player.player.stats

import android.app.Activity
import android.content.Context
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Display
import com.remotedisplay.player.util.DebugLog

/**
 * Ref 38 (PR 1, measurement only): the physical display mode (output size + refresh
 * rate, API 23+), the UI size the app draws at, and display-change logging. On many
 * TV boxes the UI is 1080p while the panel runs 2160p - "ui" vs "display" shows that.
 * Read-only: nothing here requests a mode.
 */
object DisplayProbe {
    private const val TAG = "DisplayProbe"

    @Suppress("DEPRECATION")
    private fun display(activity: Activity): Display? =
        if (Build.VERSION.SDK_INT >= 30) activity.display else activity.windowManager.defaultDisplay

    fun snapshot(activity: Activity): DisplaySnapshot? {
        val d = display(activity) ?: return null
        val metrics = activity.resources.displayMetrics
        val real = Point()
        @Suppress("DEPRECATION")
        runCatching { d.getRealSize(real) }
        val (current, supported) = if (Build.VERSION.SDK_INT >= 23) {
            val m = d.mode
            DisplayModeInfo(m.modeId, m.physicalWidth, m.physicalHeight, m.refreshRate) to
                d.supportedModes.map { DisplayModeInfo(it.modeId, it.physicalWidth, it.physicalHeight, it.refreshRate) }
                    .sortedWith(compareBy({ it.width * it.height }, { it.refreshHz }))
        } else null to emptyList()
        return DisplaySnapshot(
            current = current,
            uiWidth = metrics.widthPixels,
            uiHeight = metrics.heightPixels,
            refreshHz = d.refreshRate,
            realWidth = real.x,
            realHeight = real.y,
            supported = supported,
            sdkInt = Build.VERSION.SDK_INT
        )
    }

    /** Logs every display change (e.g. a mode switch by the system or by a later PR). */
    class ChangeLogger(private val activity: Activity) : DisplayManager.DisplayListener {
        private val dm = activity.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
        private var last: String? = null

        fun start() {
            last = snapshot(activity)?.line()
            Log.i(TAG, "DISPLAY start ${last ?: "unknown"}")
            dm?.registerDisplayListener(this, Handler(Looper.getMainLooper()))
        }

        fun stop() { runCatching { dm?.unregisterDisplayListener(this) } }

        override fun onDisplayChanged(displayId: Int) {
            val now = snapshot(activity)?.line() ?: return
            if (now == last) return
            DebugLog.i(TAG, "DISPLAY changed $now (was ${last ?: "?"})")
            last = now
        }

        override fun onDisplayAdded(displayId: Int) {}
        override fun onDisplayRemoved(displayId: Int) {}
    }
}
