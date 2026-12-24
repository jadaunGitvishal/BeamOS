package com.remotedisplay.player.player.stats

import android.app.Activity
import android.graphics.Color
import android.os.Bundle
import android.view.WindowManager
import android.widget.FrameLayout

/**
 * Ref 38 (PR 1), DEBUG BUILDS ONLY: an empty black full-screen window that the
 * instrumented PlaybackMeasurementSampleTest adds its PlayerView and stats layer to.
 * Starts no service and makes no network calls (unlike ProvisioningActivity).
 */
class MeasurementHostActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(FrameLayout(this).apply { setBackgroundColor(Color.BLACK) })
    }
}
