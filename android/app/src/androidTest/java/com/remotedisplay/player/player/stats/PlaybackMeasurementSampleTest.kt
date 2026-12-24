package com.remotedisplay.player.player.stats

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.util.Log
import android.view.LayoutInflater
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.remotedisplay.player.R
import com.remotedisplay.player.util.DebugLog
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Ref 38 (PR 1): drives the measurement code on a device - NOT a performance test.
 *
 * Hosts a real `zone_player` PlayerView (texture_view, as the app uses) plus the real
 * StatsOverlay in an on-screen window, plays each clip found in the app's external
 * files dir under `ref38/`, and lets VideoStatsTracker / DecoderCapabilities /
 * DisplayProbe log as they do in the app (tags VideoStats, DecoderCaps, DisplayProbe).
 * A screenshot of the overlay is saved per clip to `ref38/shots/`.
 *
 * Skipped when no clips are present, so it never fails CI or a device without them.
 * Copy clips into the app's internal files first (debug build, any Android version):
 *   adb push h265_4k60.mp4 /data/local/tmp/
 *   adb shell run-as com.remotedisplay.player mkdir -p files/ref38
 *   adb shell run-as com.remotedisplay.player cp /data/local/tmp/h265_4k60.mp4 files/ref38/
 * (Android 10 and older also accept: adb push <clip> /sdcard/Android/data/com.remotedisplay.player/files/ref38/)
 * Optional args: -Pandroid.testInstrumentationRunnerArguments.clips=h265_4k60.mp4,vp9_4k30.webm
 *                -Pandroid.testInstrumentationRunnerArguments.seconds=10
 */
@RunWith(AndroidJUnit4::class)
@OptIn(UnstableApi::class)
class PlaybackMeasurementSampleTest {

    private val instr get() = InstrumentationRegistry.getInstrumentation()
    private val args get() = InstrumentationRegistry.getArguments()

    @Test
    fun playClipsWithOverlay() {
        // App-internal first (filled via run-as; readable on every Android version), then
        // app-specific external storage (adb-pushable on Android 10 and older).
        val dir = listOf(File(instr.targetContext.filesDir, "ref38"), File(instr.targetContext.getExternalFilesDir(null), "ref38"))
            .firstOrNull { (it.listFiles()?.isNotEmpty()) == true } ?: File(instr.targetContext.filesDir, "ref38")
        val wanted = args.getString("clips")?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() }
        val clips = (dir.listFiles() ?: emptyArray())
            .filter { it.isFile && (it.name.endsWith(".mp4") || it.name.endsWith(".webm")) }
            .filter { wanted == null || it.name in wanted }
            .sortedBy { it.name }
        assumeTrue("no clips in $dir", clips.isNotEmpty())
        val seconds = args.getString("seconds")?.toLongOrNull() ?: 10L
        val shots = File(dir, "shots").apply { mkdirs() }

        Log.i(TAG, "SAMPLE_RUN sdk=${android.os.Build.VERSION.SDK_INT} model=${android.os.Build.MODEL} clips=${clips.map { it.name }}")
        DecoderCapabilities.logReport(toDebugLog = false)

        DebugLog.enabled = true   // shows the overlay; sink is null, so nothing leaves the device
        val scenario = ActivityScenario.launch(MeasurementHostActivity::class.java)
        try {
            for (portrait in listOf(false, true)) {
                for (clip in clips) playOne(scenario, clip, seconds, portrait, shots)
            }
        } finally {
            DebugLog.enabled = false
            scenario.close()
        }
    }

    private class Host(val stage: FrameLayout, val stats: FrameLayout, val player: ExoPlayer, val overlay: StatsOverlay)

    private fun playOne(scenario: ActivityScenario<MeasurementHostActivity>, clip: File, seconds: Long, portrait: Boolean, shots: File) {
        var host: Host? = null
        val done = CountDownLatch(1)
        scenario.onActivity { a ->
            val root = a.findViewById<ViewGroup>(android.R.id.content)
            val w = a.resources.displayMetrics.widthPixels
            val h = a.resources.displayMetrics.heightPixels
            fun layer() = FrameLayout(a).also { l ->
                // Same software rotation MainActivity.applyOrientation uses for portrait.
                l.layoutParams = FrameLayout.LayoutParams(if (portrait) h else w, if (portrait) w else h)
                if (portrait) { l.translationX = (w - h) / 2f; l.translationY = (h - w) / 2f; l.rotation = 90f }
            }
            val stage = layer().apply { setBackgroundColor(Color.BLACK) }
            val stats = layer()
            root.addView(stage); root.addView(stats)
            val pv = LayoutInflater.from(a).inflate(R.layout.zone_player, stage, false) as PlayerView
            stage.addView(pv, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            StatsRegistry.screen = if (portrait) "portrait" else "landscape"
            val player = ExoPlayer.Builder(a, DefaultRenderersFactory(a).setEnableDecoderFallback(true)).build()
            player.addAnalyticsListener(VideoStatsTracker("main", player))
            player.addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(state: Int) { if (state == Player.STATE_ENDED) done.countDown() }
                override fun onPlayerError(error: PlaybackException) {
                    Log.w(TAG, "SAMPLE_ERROR clip=${clip.name} ${error.errorCodeName}: ${error.message}")
                    done.countDown()
                }
            })
            pv.player = player
            player.volume = 0f
            player.setMediaItem(MediaItem.fromUri(Uri.fromFile(clip)))
            player.prepare()
            player.playWhenReady = true
            host = Host(stage, stats, player, StatsOverlay(a, stats).also { it.start() })
        }
        // Screenshot mid-clip, then wait for the end (or the time limit).
        Thread.sleep(minOf(seconds, 6L) * 1000)
        saveShot(File(shots, "${clip.nameWithoutExtension}_${if (portrait) "portrait" else "landscape"}.png"))
        done.await(seconds + 20, TimeUnit.SECONDS)
        scenario.onActivity { a ->
            host?.let { h ->
                h.overlay.stop()
                h.player.release()   // logs the VIDEO_STATS end line
                val root = a.findViewById<ViewGroup>(android.R.id.content)
                root.removeView(h.stage); root.removeView(h.stats)
            }
        }
        instr.waitForIdleSync()
        Thread.sleep(300)   // onPlayerReleased is posted to the main looper
        instr.waitForIdleSync()
        Log.i(TAG, "SAMPLE_REGISTRY trackers=${StatsRegistry.trackers.size} (expect 0 after release)")
    }

    private fun saveShot(f: File) {
        try {
            val bmp: Bitmap = instr.uiAutomation.takeScreenshot() ?: return
            FileOutputStream(f).use { bmp.compress(Bitmap.CompressFormat.PNG, 100, it) }
            Log.i(TAG, "SAMPLE_SHOT ${f.absolutePath}")
        } catch (t: Throwable) {
            Log.w(TAG, "screenshot failed: ${t.message}")
        }
    }

    companion object { private const val TAG = "Ref38Sample" }
}
