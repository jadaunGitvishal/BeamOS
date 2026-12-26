package com.remotedisplay.player.player.stats

import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import com.remotedisplay.player.util.DebugLog

/**
 * Ref 38 (PR 1, measurement only): on-screen stats panel, visible only while the
 * dashboard debug toggle (`set_debug`) is on. A 1 Hz tick also drives the trackers'
 * live log lines (visible or not) and re-logs the decoder report each time debug is
 * switched on, so it reaches the dashboard device log without adb.
 *
 * The panel lives in its own layer ([layer]); MainActivity mirrors the stage
 * transform (portrait / wall) onto that layer, so it reads the right way up.
 */
class StatsOverlay(private val activity: Activity, val layer: FrameLayout) {

    private val handler = Handler(Looper.getMainLooper())
    private val text = TextView(activity).apply {
        typeface = Typeface.MONOSPACE
        setTextColor(Color.WHITE)
        setBackgroundColor(0xB0000000.toInt())
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
        val pad = (6 * activity.resources.displayMetrics.density).toInt()
        setPadding(pad, pad, pad, pad)
        visibility = View.GONE
    }
    private var running = false
    private var debugWasOn = false

    init {
        layer.addView(text, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.TOP or Gravity.START
        ))
    }

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            try { update() } catch (_: Throwable) {}
            handler.postDelayed(this, 1000)
        }
    }

    fun start() {
        if (running) return
        running = true
        handler.post(tick)
    }

    fun stop() {
        running = false
        handler.removeCallbacks(tick)
    }

    private fun update() {
        val trackers = StatsRegistry.trackers.toList()
        trackers.forEach { it.maybeLogLive() }

        val debugOn = DebugLog.enabled
        if (debugOn && !debugWasOn) {
            // Debug just switched on: send the decoder + display report to the dashboard log.
            Thread {
                try { DecoderCapabilities.logReport(toDebugLog = true) } catch (_: Throwable) {}
            }.start()
            DisplayProbe.snapshot(activity)?.let { DebugLog.i("DisplayProbe", "DISPLAY ${it.line()}") }
        }
        debugWasOn = debugOn

        if (!debugOn) {
            if (text.visibility != View.GONE) text.visibility = View.GONE
            return
        }
        val lines = ArrayList<String>()
        lines.add("BeamOS stats  [${StatsRegistry.screen} · ${StatsRegistry.RENDER_PATH}]")
        DisplayProbe.snapshot(activity)?.let { lines.add("display ${it.outputLabel()} (ui ${it.uiWidth}x${it.uiHeight})") }
        DecoderCapabilities.cachedOrNull()?.let { caps -> CapabilityReport.overlayLines(caps).forEach { lines.add("decode $it") } }
        val active = trackers.filter { it.isActive() }
        if (active.isEmpty()) lines.add("no video playing")
        active.forEach { lines.addAll(it.snapshot().overlayLines()) }
        text.text = lines.joinToString("\n")
        if (text.visibility != View.VISIBLE) text.visibility = View.VISIBLE
    }
}
