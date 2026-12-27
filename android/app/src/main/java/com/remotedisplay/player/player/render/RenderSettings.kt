package com.remotedisplay.player.player.render

import android.content.Context
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.Build
import android.util.Log
import com.remotedisplay.player.player.stats.DecoderCapabilities
import com.remotedisplay.player.player.stats.HwStatus
import com.remotedisplay.player.util.DebugLog
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * Ref 38 (rendering): the device's render_mode and the session state of the new path.
 *
 * render_mode lives in the app's plain preferences ("remote_display", key "render_mode"),
 * read once at launch: a change takes effect at the next app start, so a running
 * screen never switches renderers mid-playlist. Missing or unknown = legacy.
 */
object RenderSettings {
    private const val TAG = "RenderSettings"
    const val PREFS = "remote_display"
    const val KEY = "render_mode"

    @Volatile var mode: RenderMode = RenderMode.LEGACY
        private set

    val auto: Boolean get() = mode == RenderMode.AUTO

    /** Session fallback to TextureView after repeated SurfaceView / PixelCopy errors. */
    val fallback = SurfaceFallback()

    /** Unsupported videos: one device:report-event per content item per day. */
    val reported = OncePerDay()

    fun load(context: Context) {
        val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
        mode = RenderMode.parse(raw)
        Log.i(TAG, "render_mode=${mode.wire} (stored=${raw ?: "none"})")
    }

    /** Stores a new mode for the next app start. True when it differs from the stored one. */
    fun store(context: Context, newMode: RenderMode): Boolean {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val was = RenderMode.parse(prefs.getString(KEY, null))
        if (was == newMode && prefs.contains(KEY)) return false
        prefs.edit().putString(KEY, newMode.wire).apply()
        return was != newMode
    }

    fun today(): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
}

/**
 * Reads a local video file's format (codec, coded size, frame rate) before it plays,
 * with MediaExtractor. Cached per file (path + size + modified time). Frame rate is
 * often missing from the container: then fps = -1 (unknown).
 */
object VideoProbe {
    private const val TAG = "VideoProbe"
    private val cache = ConcurrentHashMap<String, VideoFormat>()
    private val failed = ConcurrentHashMap.newKeySet<String>()

    private fun key(f: File) = "${f.absolutePath}|${f.length()}|${f.lastModified()}"

    fun cached(file: File): VideoFormat? = cache[key(file)]

    fun probe(file: File): VideoFormat? {
        if (!file.isFile) return null
        val k = key(file)
        cache[k]?.let { return it }
        if (failed.contains(k)) return null
        val ex = MediaExtractor()
        try {
            ex.setDataSource(file.absolutePath)
            for (i in 0 until ex.trackCount) {
                val f = ex.getTrackFormat(i)
                val mime = f.getString(MediaFormat.KEY_MIME) ?: continue
                if (!mime.startsWith("video/")) continue
                val w = if (f.containsKey(MediaFormat.KEY_WIDTH)) f.getInteger(MediaFormat.KEY_WIDTH) else -1
                val h = if (f.containsKey(MediaFormat.KEY_HEIGHT)) f.getInteger(MediaFormat.KEY_HEIGHT) else -1
                val fps = frameRate(f)
                val out = VideoFormat(mime, w, h, fps)
                cache[k] = out
                return out
            }
            failed.add(k)
        } catch (t: Throwable) {
            Log.w(TAG, "probe failed for ${file.name}: ${t.message}")
            failed.add(k)
        } finally {
            try { ex.release() } catch (_: Throwable) {}
        }
        return null
    }

    private fun frameRate(f: MediaFormat): Float {
        if (!f.containsKey(MediaFormat.KEY_FRAME_RATE)) return -1f
        return try { f.getInteger(MediaFormat.KEY_FRAME_RATE).toFloat() }
        catch (_: Throwable) { try { f.getFloat(MediaFormat.KEY_FRAME_RATE) } catch (_: Throwable) { -1f } }
    }
}

/**
 * Decode checks for the auto path: the gate result per file (cached for the session),
 * the once-per-day report of unsupported videos, and the video-zone decoder limit.
 */
object PlaybackGate {
    private const val TAG = "PlaybackGate"
    private val results = ConcurrentHashMap<String, GateResult>()

    /**
     * The gate result for a local video file, or Play when it can't be judged yet (not
     * stored, decoder scan not finished, no format). Logs a warning or skip the first time.
     */
    fun check(file: File?, label: String): GateResult {
        if (file == null) return GateResult.Play
        val codecs = DecoderCapabilities.cachedOrNull() ?: return GateResult.Play
        val key = "${file.absolutePath}|${file.length()}|${file.lastModified()}"
        results[key]?.let { return it }
        val fmt = VideoProbe.probe(file) ?: return GateResult.Play
        val r = DecodeGate.check(fmt, codecs)
        results[key] = r
        when (r) {
            is GateResult.Skip -> DebugLog.w(TAG, "UNSUPPORTED $label: ${r.reason}")
            is GateResult.PlayWithWarning -> DebugLog.w(TAG, "WARNING $label: ${r.reason}")
            GateResult.Play -> Log.i(TAG, "OK $label: ${fmt.label()}")
        }
        return r
    }

    /**
     * Sends content_unsupported for [contentId] at most once per day. [send] returns false
     * when it couldn't go out (offline): then it is tried again on the next skip.
     */
    fun reportOnce(contentId: String, message: String, send: (String, String) -> Boolean) {
        if (!RenderSettings.reported.shouldSend(contentId, RenderSettings.today())) return
        val sent = try { send("content_unsupported", message) } catch (t: Throwable) { Log.w(TAG, "report failed: ${t.message}"); false }
        if (!sent) RenderSettings.reported.forget(contentId)
    }

    /**
     * How many video zones may decode at once, for the largest known format among the
     * zone videos (default 1920x1080@30, H.264). null = unknown (no limit).
     */
    fun videoZoneLimit(largest: VideoFormat?): Int? {
        val codecs = DecoderCapabilities.cachedOrNull() ?: return null
        val f = largest ?: VideoFormat("video/avc", 1920, 1080, 30f)
        val hw = codecs.filter { it.mime.equals(f.mime, ignoreCase = true) && it.hw != HwStatus.SOFTWARE }
        if (hw.isEmpty()) return null
        val instances = if (Build.VERSION.SDK_INT >= 23) hw.mapNotNull { it.maxInstances }.maxOrNull() else null
        val fps = if (f.fps > 0f) f.fps.toDouble() else 30.0
        // Performance points (Android 10+): n streams ~ one stream n times as tall.
        val pp = hw.mapNotNull { c ->
            val covers = c.ppCovers ?: return@mapNotNull null
            (8 downTo 1).firstOrNull { n -> try { covers(f.width, f.height * n, fps) } catch (_: Throwable) { false } } ?: 0
        }.maxOrNull()
        return DecoderBudget.limit(instances, pp?.coerceAtLeast(1))
    }
}
