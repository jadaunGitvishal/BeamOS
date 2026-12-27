package com.remotedisplay.player.player.stats

import android.os.SystemClock
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.Timeline
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DecoderCounters
import androidx.media3.exoplayer.DecoderReuseEvaluation
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import com.remotedisplay.player.util.DebugLog
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Ref 38 (PR 1, measurement only): what the main player and each zone player are
 * rendering. Shared state read by the overlay; written only on the main thread.
 */
object StatsRegistry {
    /** landscape / portrait / landscape-flipped / portrait-flipped / wall. Set by MainActivity. */
    @Volatile var screen: String = "landscape"
    /** Legacy renders through TextureView everywhere. */
    const val RENDER_PATH = "texture_view"
    /** Ref 38 (rendering, auto only): render path per player label ("main", "zone:'X'"). */
    val renderPaths = java.util.concurrent.ConcurrentHashMap<String, String>()

    val trackers = CopyOnWriteArrayList<VideoStatsTracker>()

    /** Insurance against a missed onPlayerReleased: never hold more than this many trackers. */
    const val MAX_TRACKERS = 16

    fun register(t: VideoStatsTracker) {
        trackers.add(t)
        while (trackers.size > MAX_TRACKERS) {
            val victim = trackers.firstOrNull { !it.isActive() } ?: trackers.first()
            trackers.remove(victim)
        }
    }
}

/**
 * Passive AnalyticsListener: dropped/rendered frames, decoder name, hardware or software,
 * stream size/rate/codec, and the size of the surface it draws into. Logs one
 * VIDEO_STATS line when a video ends (renderer disabled) and a live line every
 * [LIVE_LOG_INTERVAL_MS] while one plays. Does not touch playback.
 *
 * Callbacks arrive on the player's application looper (main thread here).
 */
@OptIn(UnstableApi::class)
class VideoStatsTracker(val label: String, private val player: ExoPlayer) : AnalyticsListener {

    companion object {
        private const val TAG = "VideoStats"
        const val LIVE_LOG_INTERVAL_MS = 30_000L
    }

    private var counters: DecoderCounters? = null
    private var decoder: String? = null
    private var hw: HwStatus? = null
    private var format: Format? = null
    private var surfaceW = -1
    private var surfaceH = -1
    private var support: String? = null
    private var active = false
    private val itemLabel = ItemLabel()

    // Observed fps: sampled between overlay refreshes / live logs.
    private var lastSampleAt = 0L
    private var lastSampleRendered = 0
    private var lastFps = 0.0
    private var lastLiveLogAt = 0L

    init { StatsRegistry.register(this) }

    fun isActive(): Boolean = active

    private fun counts(): FrameCounts {
        val c = counters ?: return FrameCounts(0, 0, 0)
        c.ensureUpdated()
        return FrameCounts(c.renderedOutputBufferCount, c.droppedBufferCount, c.skippedOutputBufferCount)
    }

    private fun itemName(): String? = try {
        player.currentMediaItem?.localConfiguration?.uri?.let { it.lastPathSegment ?: it.toString() }
    } catch (_: Throwable) { null }

    /** The item the event belongs to, from the event's own timeline position. */
    private fun itemNameAt(eventTime: AnalyticsListener.EventTime): String? = try {
        if (eventTime.timeline.isEmpty) null
        else eventTime.timeline.getWindow(eventTime.windowIndex, Timeline.Window())
            .mediaItem.localConfiguration?.uri?.let { it.lastPathSegment ?: it.toString() }
    } catch (_: Throwable) { null }

    /** Current state; also advances the observed-fps sample. Main thread. */
    fun snapshot(): VideoSnapshot = snapshot(itemLabel.forLine(itemName()))

    /** End line: named after the video that ended, then back to the current item. */
    private fun endLine(): String = snapshot(itemLabel.ended(itemName())).summaryLine("end")

    private fun snapshot(item: String?): VideoSnapshot {
        val c = counts()
        val now = SystemClock.elapsedRealtime()
        if (lastSampleAt > 0 && now - lastSampleAt >= 500) {
            lastFps = observedFps(c.rendered - lastSampleRendered, now - lastSampleAt)
            lastSampleAt = now; lastSampleRendered = c.rendered
        } else if (lastSampleAt == 0L) {
            lastSampleAt = now; lastSampleRendered = c.rendered
        }
        // Re-read each time: picks up the background decoder scan once it finishes
        // (onVideoDecoderInitialized only has the name-only result if it ran first).
        decoder?.let { d -> runCatching { DecoderCapabilities.hwStatusFor(d) }.getOrNull()?.let { hw = it } }
        val f = format
        return VideoSnapshot(
            label = label,
            item = item,
            decoder = decoder,
            hw = hw,
            mime = f?.sampleMimeType,
            codecs = f?.codecs,
            width = f?.width ?: -1,
            height = f?.height ?: -1,
            frameRate = f?.frameRate ?: -1f,
            surfaceWidth = surfaceW,
            surfaceHeight = surfaceH,
            counts = c,
            fps = lastFps,
            screen = StatsRegistry.screen,
            renderPath = StatsRegistry.renderPaths[label] ?: StatsRegistry.RENDER_PATH,
            support = support
        )
    }

    /** Called by the overlay tick (1 Hz) whether or not the overlay is visible. */
    fun maybeLogLive() {
        if (!active) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastLiveLogAt < LIVE_LOG_INTERVAL_MS) return
        lastLiveLogAt = now
        DebugLog.i(TAG, snapshot().summaryLine("live"))
    }

    override fun onVideoEnabled(eventTime: AnalyticsListener.EventTime, decoderCounters: DecoderCounters) {
        counters = decoderCounters
        active = true
        lastSampleAt = 0L; lastSampleRendered = 0; lastFps = 0.0
        lastLiveLogAt = SystemClock.elapsedRealtime()
        itemLabel.started(itemNameAt(eventTime), itemName())
    }

    override fun onVideoDisabled(eventTime: AnalyticsListener.EventTime, decoderCounters: DecoderCounters) {
        counters = decoderCounters
        if (active) DebugLog.i(TAG, endLine())
        active = false
    }

    override fun onVideoDecoderInitialized(
        eventTime: AnalyticsListener.EventTime,
        decoderName: String,
        initializedTimestampMs: Long,
        initializationDurationMs: Long
    ) {
        decoder = decoderName
        hw = runCatching { DecoderCapabilities.hwStatusFor(decoderName) }.getOrNull()
        Log.i(TAG, "decoder player=$label name=$decoderName hw=${hw?.let { DecoderClassifier.label(it) } ?: "?"} init=${initializationDurationMs}ms")
    }

    override fun onVideoInputFormatChanged(
        eventTime: AnalyticsListener.EventTime,
        format: Format,
        decoderReuseEvaluation: DecoderReuseEvaluation?
    ) {
        this.format = format
    }

    override fun onTracksChanged(eventTime: AnalyticsListener.EventTime, tracks: Tracks) {
        // Media3's own verdict for the video track (includes profile/level, which the
        // capability table's size/rate check does not).
        for (g in tracks.groups) {
            if (g.type != C.TRACK_TYPE_VIDEO || g.length == 0) continue
            val idx = (0 until g.length).firstOrNull { g.isTrackSelected(it) } ?: 0
            support = formatSupportLabel(g.getTrackSupport(idx))
            if (support != "handled") DebugLog.w(TAG, "trackSupport player=$label item=${itemName() ?: "?"} support=$support format=${g.getTrackFormat(idx).let { "${it.sampleMimeType} ${it.width}x${it.height}@${it.frameRate} ${it.codecs ?: ""}" }}")
            return
        }
    }

    override fun onVideoSizeChanged(eventTime: AnalyticsListener.EventTime, videoSize: VideoSize) {
        Log.d(TAG, "videoSize player=$label ${videoSize.width}x${videoSize.height}")
    }

    override fun onSurfaceSizeChanged(eventTime: AnalyticsListener.EventTime, width: Int, height: Int) {
        surfaceW = width; surfaceH = height
    }

    override fun onDroppedVideoFrames(eventTime: AnalyticsListener.EventTime, droppedFrames: Int, elapsedMs: Long) {
        // Media3 batches these (every 50 dropped frames or on pause/stop).
        Log.w(TAG, "dropped player=$label frames=$droppedFrames in ${elapsedMs}ms")
    }

    override fun onVideoCodecError(eventTime: AnalyticsListener.EventTime, videoCodecError: Exception) {
        DebugLog.w(TAG, "codecError player=$label decoder=${decoder ?: "?"} ${videoCodecError.javaClass.simpleName}: ${videoCodecError.message}")
    }

    override fun onPlayerReleased(eventTime: AnalyticsListener.EventTime) {
        if (active) DebugLog.i(TAG, endLine())
        active = false
        StatsRegistry.trackers.remove(this)
    }
}
