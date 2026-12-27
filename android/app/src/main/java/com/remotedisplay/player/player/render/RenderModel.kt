package com.remotedisplay.player.player.render

import com.remotedisplay.player.player.stats.CapabilityReport
import com.remotedisplay.player.player.stats.CodecCaps
import com.remotedisplay.player.player.stats.DisplayModeInfo
import com.remotedisplay.player.player.stats.HwStatus
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max

/**
 * Ref 38 (rendering): pure, Android-free rules for the new rendering path. Every rule
 * here is unit-tested; the Android code only gathers inputs and applies the answers.
 *
 * render_mode:
 *  - legacy (the default in every build): today's rendering, unchanged. TextureView
 *    everywhere, no display mode requests, no decoder checks, today's screenshots.
 *  - auto: only when switched on. SurfaceView where it is safe, refresh-rate and 2160p
 *    matching, decoder checks, PixelCopy screenshots.
 */
enum class RenderMode(val wire: String) {
    LEGACY("legacy"), AUTO("auto");

    companion object {
        /** Anything other than "auto" (missing, empty, unknown) is legacy. */
        fun parse(s: String?): RenderMode = if (s?.trim()?.lowercase(Locale.US) == "auto") AUTO else LEGACY
    }
}

enum class SurfaceKind(val label: String) { TEXTURE("texture_view"), SURFACE("surface_view") }

/** A zone's rectangle (any unit, the same for all zones) and whether it has video items. */
data class ZoneBox(val id: String, val x: Float, val y: Float, val w: Float, val h: Float, val hasVideo: Boolean) {
    val area: Float get() = w * h
    /** Touching edges do not overlap. */
    fun overlaps(o: ZoneBox): Boolean = x < o.x + o.w && o.x < x + w && y < o.y + o.h && o.y < y + h
}

/**
 * Which view type the video is drawn into.
 *  - Full screen: SurfaceView only on Android 7+ (API 24), unrotated landscape, not a
 *    video wall. Flipped/portrait rotate the stage and a wall shifts and enlarges it,
 *    which a SurfaceView can't follow.
 *  - Zones: the same conditions, no two zones overlapping, and then only the largest
 *    zone with video. Every other zone keeps TextureView.
 *  - legacy, Android 5-6, or the session fallback: TextureView everywhere.
 */
object RenderPolicy {
    const val MIN_SURFACE_SDK = 24

    private fun surfaceAllowed(mode: RenderMode, sdkInt: Int, screen: String, fallback: Boolean): Boolean =
        mode == RenderMode.AUTO && !fallback && sdkInt >= MIN_SURFACE_SDK && screen == "landscape"

    fun fullScreen(mode: RenderMode, sdkInt: Int, screen: String, fallback: Boolean): SurfaceKind =
        if (surfaceAllowed(mode, sdkInt, screen, fallback)) SurfaceKind.SURFACE else SurfaceKind.TEXTURE

    fun zones(mode: RenderMode, sdkInt: Int, screen: String, fallback: Boolean, zones: List<ZoneBox>): Map<String, SurfaceKind> {
        val all = zones.associate { it.id to SurfaceKind.TEXTURE }
        if (!surfaceAllowed(mode, sdkInt, screen, fallback)) return all
        for (i in zones.indices) for (j in i + 1 until zones.size) {
            if (zones[i].overlaps(zones[j])) return all
        }
        val largest = zones.filter { it.hasVideo && it.w > 0f && it.h > 0f }.maxByOrNull { it.area } ?: return all
        return all + (largest.id to SurfaceKind.SURFACE)
    }
}

/** A video's coded size and frame rate (fps <= 0 = unknown) and how long it plays. */
data class VideoInfo(val width: Int, val height: Int, val fps: Float, val weightSec: Int) {
    val is4k: Boolean get() = max(width, height) >= 3840
}

/**
 * Display mode matching (auto only, Android 6+). One target per playlist: the refresh
 * rate the playlist's videos need most, weighted by how long each plays.
 *   23.976/24 fps -> 24 Hz if offered, else 60 Hz
 *   25/50 fps     -> 50 Hz
 *   29.97/59.94   -> 59.94 Hz if offered, else 60 Hz
 *   30/60 fps     -> 60 Hz (59.94 if 60 isn't offered)
 * With 4K video in the playlist, a 2160p mode at that rate is preferred when the display
 * offers one; otherwise the current resolution is kept. Returns null when nothing should
 * change. At most one switch per [MIN_INTERVAL_MS].
 */
object DisplayModeMatcher {
    const val MIN_INTERVAL_MS = 10 * 60 * 1000L

    private fun near(a: Float, b: Float, tol: Float) = abs(a - b) < tol

    /** Refresh-rate family for one frame rate, or null for no preference. */
    fun targetHz(fps: Float): Float? = when {
        fps <= 0f -> null
        near(fps, 23.976f, 0.05f) || near(fps, 24f, 0.05f) -> 24f
        near(fps, 25f, 0.1f) || near(fps, 50f, 0.1f) -> 50f
        near(fps, 29.97f, 0.02f) || near(fps, 59.94f, 0.02f) -> 59.94f
        near(fps, 30f, 0.1f) || near(fps, 60f, 0.1f) -> 60f
        else -> null
    }

    /** The refresh family with the most play time. Ties go to the first video in the list. */
    fun dominantHz(videos: List<VideoInfo>): Float? {
        val weight = LinkedHashMap<Float, Long>()
        for (v in videos) {
            val hz = targetHz(v.fps) ?: continue
            weight[hz] = (weight[hz] ?: 0L) + v.weightSec.coerceAtLeast(1)
        }
        var best: Float? = null
        var bestW = -1L
        for ((hz, w) in weight) if (w > bestW) { best = hz; bestW = w }
        return best
    }

    /** Modes of [candidates] matching the family, best first. */
    private fun rateMatches(candidates: List<DisplayModeInfo>, hz: Float): List<DisplayModeInfo> {
        fun at(r: Float, tol: Float) = candidates.filter { near(it.refreshHz, r, tol) }
        return when (hz) {
            24f -> at(24f, 0.1f).ifEmpty { at(23.976f, 0.01f) }.ifEmpty { at(60f, 0.1f) }.ifEmpty { at(59.94f, 0.02f) }
            50f -> at(50f, 0.1f)
            59.94f -> at(59.94f, 0.02f).ifEmpty { at(60f, 0.05f) }
            60f -> at(60f, 0.05f).ifEmpty { at(59.94f, 0.02f) }
            else -> emptyList()
        }
    }

    private fun is2160(m: DisplayModeInfo) = max(m.width, m.height) >= 3840

    fun pick(videos: List<VideoInfo>, supported: List<DisplayModeInfo>, current: DisplayModeInfo?): DisplayModeInfo? {
        if (current == null || supported.isEmpty()) return null
        val hz = dominantHz(videos) ?: return null
        val sameSize = supported.filter { it.width == current.width && it.height == current.height }
        val groups = ArrayList<List<DisplayModeInfo>>()
        if (videos.any { it.is4k } && !is2160(current)) {
            // Largest 2160p size first (4096 before 3840), current size as the fallback.
            supported.filter { is2160(it) }.groupBy { it.width to it.height }
                .entries.sortedByDescending { it.key.first * it.key.second }
                .forEach { groups.add(it.value) }
        }
        groups.add(sameSize)
        for (g in groups) {
            val m = rateMatches(g, hz).firstOrNull() ?: continue
            return if (m.id == current.id) null else m
        }
        return null
    }

    fun mayApply(nowMs: Long, lastSwitchAtMs: Long): Boolean =
        lastSwitchAtMs <= 0L || nowMs - lastSwitchAtMs >= MIN_INTERVAL_MS || nowMs < lastSwitchAtMs
}

/** A video's format as read from its file, before it plays. */
data class VideoFormat(val mime: String, val width: Int, val height: Int, val fps: Float) {
    fun label(): String = "${mime.removePrefix("video/")} ${width}x$height@${if (fps > 0f) String.format(Locale.US, "%.2f", fps) else "?"}"
}

sealed class GateResult {
    object Play : GateResult()
    /** Plays on hardware; the decoder's rating is below the frame rate. Logged, not skipped. */
    data class PlayWithWarning(val reason: String) : GateResult()
    data class Skip(val reason: String) : GateResult()
}

/**
 * Whether a video can be decoded here (auto only).
 *  - A hardware decoder supports the size and rate -> play.
 *  - A hardware decoder supports the size, not the rate -> play and warn (device
 *    ratings are often too low; the stats show the real drop rate).
 *  - Only a software decoder supports it: play up to 1080p, skip above.
 *  - No decoder supports the size -> skip.
 * Unknown hardware status (Android 9 and older) counts as hardware. Codecs the decoder
 * scan doesn't cover, an unknown format or an empty scan -> play (nothing to judge by).
 */
object DecodeGate {
    private const val MAX_SOFTWARE_PIXELS = 1920L * 1088L

    fun check(f: VideoFormat?, codecs: List<CodecCaps>?): GateResult {
        if (f == null || codecs.isNullOrEmpty() || f.width <= 0 || f.height <= 0) return GateResult.Play
        if (CapabilityReport.MIMES.none { it.equals(f.mime, ignoreCase = true) }) return GateResult.Play
        val forMime = codecs.filter { it.mime.equals(f.mime, ignoreCase = true) }
        val size = "${f.width}x${f.height}"
        if (forMime.isEmpty()) return GateResult.Skip("no decoder for ${f.mime.removePrefix("video/")}")
        val fps = if (f.fps > 0f) f.fps.toDouble() else 30.0
        val hw = forMime.filter { it.hw != HwStatus.SOFTWARE }
        val sw = forMime.filter { it.hw == HwStatus.SOFTWARE }
        if (hw.any { ok { it.sizeAndRate(f.width, f.height, fps) } }) return GateResult.Play
        val hwSize = hw.firstOrNull { sizeOk(it, f.width, f.height) }
        if (hwSize != null) {
            return GateResult.PlayWithWarning("${f.label()}: frame rate above the rating of ${hwSize.name}, playing on hardware")
        }
        if (sw.any { sizeOk(it, f.width, f.height) }) {
            return if (f.width.toLong() * f.height > MAX_SOFTWARE_PIXELS) {
                val best = hw.maxByOrNull { it.maxWidth.toLong() * it.maxHeight }
                GateResult.Skip("${f.label()}: no hardware decoder for $size" +
                    (best?.let { " (largest hardware ${it.maxWidth}x${it.maxHeight}, ${it.name})" } ?: "") +
                    "; software decoding above 1080p is not used")
            } else GateResult.Play
        }
        return GateResult.Skip("${f.label()}: no decoder supports $size")
    }

    private fun sizeOk(c: CodecCaps, w: Int, h: Int): Boolean = ok { c.sizeAndRate(w, h, 1.0) }
    private inline fun ok(f: () -> Boolean): Boolean = try { f() } catch (_: Throwable) { false }
}

/**
 * How many video zones may decode at once (auto only): the lower of the decoder's
 * max instances (Android 6+) and what its performance points cover (Android 10+).
 * null = unknown, no limit. The largest zones keep their video; the smallest over the
 * limit skip their video items (images and widgets keep rotating).
 */
/**
 * Which video zones may decode at once. Each zone is judged by ITS OWN video (the heaviest
 * of the videos it rotates through), not by the largest video on screen: the decode loads
 * (width x height x frame rate) of the zones are added up per codec, largest zone first,
 * and a zone is only left out when adding it puts the total CLEARLY over what the device's
 * hardware decoder can do ([CLEAR_MARGIN]), or when there are more video zones than the
 * decoder has instances. Unknown format or unknown capacity: the zone plays.
 */
object DecoderBudget {
    /** "Clearly over": the known total must exceed the capacity by this factor. */
    const val CLEAR_MARGIN = 1.25

    /** Pixels per second to decode; frame rate unknown = 30. null when the size is unknown. */
    fun load(f: VideoFormat?): Double? {
        if (f == null || f.width <= 0 || f.height <= 0) return null
        val fps = if (f.fps > 0f) f.fps.toDouble() else 30.0
        return f.width.toDouble() * f.height * fps
    }

    /**
     * @param demand per zone id, its heaviest video's format (null = not probed yet / unknown)
     * @param capacity per codec mime, the hardware decoder's pixels per second (null = unknown)
     * @param maxInstances per codec mime, how many decoders can run at once (null = unknown)
     */
    fun allowedVideoZones(
        zones: List<ZoneBox>,
        demand: Map<String, VideoFormat?>,
        capacity: (String) -> Double?,
        maxInstances: (String) -> Int? = { null }
    ): Set<String> {
        val allowed = LinkedHashSet<String>()
        val used = HashMap<String, Double>()   // known load per mime
        val count = HashMap<String, Int>()     // zones per mime
        var unknownCount = 0
        for (z in zones.filter { it.hasVideo }.sortedByDescending { it.area }) {
            val f = demand[z.id]
            val mime = f?.mime?.lowercase(Locale.US)
            if (mime == null) { allowed += z.id; unknownCount++; continue }
            val n = (count[mime] ?: 0) + 1
            val instances = maxInstances(mime)
            if (instances != null && instances > 0 && n > instances) continue
            val l = load(f)
            val cap = capacity(mime)
            if (l != null && cap != null && cap > 0.0) {
                val total = (used[mime] ?: 0.0) + l
                // The largest zone always gets its turn (the gate judges a single video).
                if (allowed.isNotEmpty() && total > cap * CLEAR_MARGIN) continue
                used[mime] = total
            }
            count[mime] = n
            allowed += z.id
        }
        return allowed
    }
}

/**
 * The cache key for a stored video's probe and gate result: its path, its size and the
 * server filepath it was stored from. Never the file's modified time: ContentCache bumps
 * it on every cache hit (eviction order), so a key with it never matched twice.
 */
fun probeKey(path: String, size: Long, serverFilepath: String?): String =
    "$path|$size|${serverFilepath.orEmpty()}"

/**
 * Zones re-plan after background probes finish at most once per playlist or layout update.
 * Without the cap, more videos than the probe cache holds would evict each other, every
 * re-plan would queue new probes, and the zones would re-plan forever.
 */
class ReplanGuard {
    private var used = false

    /** A playlist or layout update arrived: one re-plan is allowed again. */
    @Synchronized fun onUpdate() { used = false }

    /** True for the first re-plan request since the last update, false after that. */
    @Synchronized fun tryReplan(): Boolean {
        if (used) return false
        used = true
        return true
    }
}

/** A size-limited map that drops its least recently used entry. Thread-safe. */
class BoundedCache<K, V>(private val maxEntries: Int) {
    private val map = object : LinkedHashMap<K, V>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<K, V>?): Boolean = size > maxEntries
    }

    @Synchronized fun get(key: K): V? = map[key]
    @Synchronized fun put(key: K, value: V) { map[key] = value }
    @Synchronized fun containsKey(key: K): Boolean = map.containsKey(key)
    @Synchronized fun remove(key: K) { map.remove(key) }
    val size: Int @Synchronized get() = map.size
}

/** True once per key per day: unsupported videos are reported at most daily. */
class OncePerDay {
    private val sent = HashMap<String, String>()

    @Synchronized
    fun shouldSend(key: String, day: String): Boolean {
        if (sent[key] == day) return false
        sent[key] = day
        return true
    }

    /** The send didn't go out (offline): allow another try today. */
    @Synchronized
    fun forget(key: String) { sent.remove(key) }
}

/**
 * Switches the session to TextureView after repeated SurfaceView playback errors or
 * screenshot copy failures. Once tripped it stays tripped until the app restarts.
 */
class SurfaceFallback(private val threshold: Int = 3) {
    var tripped = false
        private set
    private var errors = 0

    /** Records one error; true exactly when this error trips the fallback. */
    @Synchronized
    fun record(): Boolean {
        if (tripped) return false
        errors++
        if (errors >= threshold) { tripped = true; return true }
        return false
    }

    @Synchronized
    fun success() { if (!tripped) errors = 0 }

    companion object {
        /**
         * Player errors that may come from the SurfaceView output: decoder init (4001) and
         * decoding failed (4003). Format, source and network errors (a bad file, a server
         * error) are not the renderer's fault and don't count.
         */
        fun counts(errorCode: Int): Boolean = errorCode == 4001 || errorCode == 4003
    }
}

/** What a screenshot shows in a video area (auto only). Never a black rectangle. */
enum class FrameSource { FRESH, LAST_GOOD, CARD }

object FrameFallback {
    const val MAX_LAST_GOOD_AGE_MS = 30_000L

    fun choose(copied: Boolean, lastGoodAgeMs: Long?): FrameSource = when {
        copied -> FrameSource.FRESH
        lastGoodAgeMs != null && lastGoodAgeMs in 0..MAX_LAST_GOOD_AGE_MS -> FrameSource.LAST_GOOD
        else -> FrameSource.CARD
    }

    /** Width x height of the captured image: at most [maxWidth] wide, aspect kept. */
    fun scaledSize(w: Int, h: Int, maxWidth: Int = 960): Pair<Int, Int> {
        if (w <= 0 || h <= 0) return 0 to 0
        if (w <= maxWidth) return w to h
        return maxWidth to (h.toLong() * maxWidth / w).toInt().coerceAtLeast(1)
    }
}
