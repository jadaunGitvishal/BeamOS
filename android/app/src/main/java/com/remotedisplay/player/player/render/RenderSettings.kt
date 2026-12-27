package com.remotedisplay.player.player.render

import android.content.Context
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.Build
import android.os.Looper
import android.util.Log
import com.remotedisplay.player.player.stats.CodecCaps
import com.remotedisplay.player.player.stats.DecoderCapabilities
import com.remotedisplay.player.player.stats.HwStatus
import com.remotedisplay.player.util.DebugLog
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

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

/** A probe result: the video's format, or null when the file has no readable video track. */
data class ProbeResult(val format: VideoFormat?)

/**
 * Reads a local video file's format (codec, coded size, frame rate) before it plays, with
 * MediaExtractor. Frame rate is often missing from the container: then fps = -1 (unknown).
 *
 * The file is only ever read on a background thread ([request], or [probe] off the main
 * thread); on the main thread callers get the cached result or nothing. Results are kept in
 * a size-limited cache keyed by path, size and stored server filepath ([probeKey]).
 */
object VideoProbe {
    private const val TAG = "VideoProbe"
    const val MAX_ENTRIES = 256
    private val cache = BoundedCache<String, ProbeResult>(MAX_ENTRIES)
    private val inFlight = ConcurrentHashMap.newKeySet<String>()
    private val worker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "video-probe").apply { isDaemon = true; priority = Thread.MIN_PRIORITY }
    }

    fun key(file: File, serverFilepath: String?) = probeKey(file.absolutePath, file.length(), serverFilepath)

    private fun onMainThread() = Looper.myLooper() == Looper.getMainLooper()

    /** The cached result, or null when this file hasn't been probed yet. Never reads the file. */
    fun cached(file: File, serverFilepath: String?): ProbeResult? = cache.get(key(file, serverFilepath))

    /**
     * Reads the file's format (blocking). On the main thread it never reads: it returns the
     * cached format, or null and queues a background read.
     */
    fun probe(file: File, serverFilepath: String?): VideoFormat? {
        if (onMainThread()) {
            cached(file, serverFilepath)?.let { return it.format }
            request(file, serverFilepath)
            return null
        }
        if (!file.isFile) return null
        val k = key(file, serverFilepath)
        cache.get(k)?.let { return it.format }
        val r = ProbeResult(read(file))
        cache.put(k, r)
        return r.format
    }

    /**
     * Probes the file on the background thread (once at a time per file). [onDone] runs on
     * that thread after a new result is stored.
     */
    fun request(file: File, serverFilepath: String?, onDone: (() -> Unit)? = null) {
        val k = key(file, serverFilepath)
        if (cache.containsKey(k) || !inFlight.add(k)) return
        try {
            worker.execute {
                try {
                    if (file.isFile && !cache.containsKey(k)) {
                        cache.put(k, ProbeResult(read(file)))
                        onDone?.invoke()
                    }
                } catch (t: Throwable) {
                    Log.w(TAG, "background probe failed for ${file.name}: ${t.message}")
                } finally {
                    inFlight.remove(k)
                }
            }
        } catch (t: Throwable) {
            inFlight.remove(k)
        }
    }

    private fun read(file: File): VideoFormat? {
        val ex = MediaExtractor()
        try {
            ex.setDataSource(file.absolutePath)
            for (i in 0 until ex.trackCount) {
                val f = ex.getTrackFormat(i)
                val mime = f.getString(MediaFormat.KEY_MIME) ?: continue
                if (!mime.startsWith("video/")) continue
                val w = if (f.containsKey(MediaFormat.KEY_WIDTH)) f.getInteger(MediaFormat.KEY_WIDTH) else -1
                val h = if (f.containsKey(MediaFormat.KEY_HEIGHT)) f.getInteger(MediaFormat.KEY_HEIGHT) else -1
                return VideoFormat(mime, w, h, frameRate(f))
            }
        } catch (t: Throwable) {
            Log.w(TAG, "probe failed for ${file.name}: ${t.message}")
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
 * Decode checks for the auto path: the gate result per file (size-limited cache, same key
 * as [VideoProbe]), the once-per-day report of unsupported videos, and the video-zone budget.
 */
object PlaybackGate {
    private const val TAG = "PlaybackGate"
    private val results = BoundedCache<String, GateResult>(VideoProbe.MAX_ENTRIES)
    private val capacityCache = ConcurrentHashMap<String, Double>()

    /**
     * The gate result for a local video file, or Play when it can't be judged yet (not
     * stored, decoder scan not finished, not probed yet - then a background probe is
     * queued and a later play is judged). Never reads the file on the calling thread when
     * that is the main thread. Logs a warning or skip the first time.
     */
    fun check(file: File?, serverFilepath: String?, label: String): GateResult {
        if (file == null) return GateResult.Play
        val codecs = DecoderCapabilities.cachedOrNull() ?: return GateResult.Play
        val key = VideoProbe.key(file, serverFilepath)
        results.get(key)?.let { return it }
        val probed = VideoProbe.cached(file, serverFilepath)
        if (probed == null) { VideoProbe.request(file, serverFilepath); return GateResult.Play }
        val fmt = probed.format
        if (fmt == null) { results.put(key, GateResult.Play); return GateResult.Play }
        val r = DecodeGate.check(fmt, codecs)
        results.put(key, r)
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
     * The video zones that may decode at once, from each zone's own video ([demand]: zone id
     * to its heaviest video's format, null = unknown) and the hardware decoders' capacity.
     * null = no limit (decoder scan not finished).
     */
    fun allowedVideoZones(zones: List<ZoneBox>, demand: Map<String, VideoFormat?>): Set<String>? {
        val codecs = DecoderCapabilities.cachedOrNull() ?: return null
        return DecoderBudget.allowedVideoZones(zones, demand,
            capacity = { mime -> capacityFor(codecs, mime) },
            maxInstances = { mime -> instancesFor(codecs, mime) })
    }

    private val SIZES = listOf(3840 to 2160, 2560 to 1440, 1920 to 1080, 1280 to 720)
    private val RATES = listOf(120.0, 60.0, 50.0, 30.0, 25.0, 24.0)

    // The hardware decoders' pixels per second for a codec: the best covered standard
    // size x rate (performance points where reported, else the declared size/rate limits).
    // null = no hardware decoder for the codec, or nothing reported.
    private fun capacityFor(codecs: List<CodecCaps>, mime: String): Double? {
        capacityCache[mime]?.let { return it.takeIf { c -> c > 0.0 } }
        val hw = codecs.filter { it.mime.equals(mime, ignoreCase = true) && it.hw != HwStatus.SOFTWARE }
        var best = 0.0
        for (c in hw) for ((w, h) in SIZES) for (fps in RATES) {
            val ok = try { c.ppCovers?.invoke(w, h, fps) ?: c.sizeAndRate(w, h, fps) } catch (_: Throwable) { false }
            if (ok) { best = maxOf(best, w.toDouble() * h * fps); break }
        }
        capacityCache[mime] = best
        return best.takeIf { it > 0.0 }
    }

    private fun instancesFor(codecs: List<CodecCaps>, mime: String): Int? {
        if (Build.VERSION.SDK_INT < 23) return null
        return codecs.filter { it.mime.equals(mime, ignoreCase = true) && it.hw != HwStatus.SOFTWARE }
            .mapNotNull { it.maxInstances }.maxOrNull()
    }
}
