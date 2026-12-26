package com.remotedisplay.player.player.stats

import java.util.Locale

/**
 * Ref 38 (PR 1, measurement only): pure, Android-free model for playback and decoder
 * measurement. Everything here is unit-tested; the Android shells (VideoStatsTracker,
 * DecoderCapabilities, DisplayProbe, StatsOverlay) only gather raw values and format
 * them through these functions. Nothing here changes playback.
 */

/** Whether a decoder runs in hardware. Only reliable on Android 10+ (API 29). */
enum class HwStatus { HARDWARE, SOFTWARE, UNKNOWN }

object DecoderClassifier {
    // Decoders that are software on every device: the platform's own Google/AOSP
    // codecs and Media3's extension decoders. Used below API 29 (where the platform
    // exposes no flag) and as a sanity override when the API 29 flags are missing.
    private val SOFTWARE_PREFIXES = listOf("omx.google.", "c2.android.", "omx.ffmpeg.", "c2.ffmpeg.")
    private val SOFTWARE_EXACT = setOf("libvpx", "libdav1d", "libgav1", "ffmpeg")

    /**
     * @param api29Hardware MediaCodecInfo.isHardwareAccelerated (API 29+), else null.
     * @param api29SoftwareOnly MediaCodecInfo.isSoftwareOnly (API 29+), else null.
     *
     * Below API 29 a name we don't know is UNKNOWN, never guessed as software: later
     * policy treats UNKNOWN as hardware and tries to play.
     */
    fun classify(name: String, sdkInt: Int, api29Hardware: Boolean?, api29SoftwareOnly: Boolean?): HwStatus {
        val n = name.lowercase(Locale.US)
        if (sdkInt >= 29 && api29Hardware != null && api29SoftwareOnly != null) {
            return when {
                api29Hardware -> HwStatus.HARDWARE
                api29SoftwareOnly -> HwStatus.SOFTWARE
                else -> HwStatus.UNKNOWN
            }
        }
        if (SOFTWARE_EXACT.contains(n) || SOFTWARE_PREFIXES.any { n.startsWith(it) }) return HwStatus.SOFTWARE
        return HwStatus.UNKNOWN
    }

    fun label(s: HwStatus): String = when (s) {
        HwStatus.HARDWARE -> "HW"
        HwStatus.SOFTWARE -> "SW"
        HwStatus.UNKNOWN -> "HW?"   // unknown: older Android, treated as hardware
    }

    /**
     * Status for the decoder ExoPlayer picked. [scanned] is the background decoder
     * scan (name -> status), or null while it hasn't finished: then the name-only
     * result is used. Never triggers a scan, so it is safe on the main thread.
     */
    fun resolve(name: String, sdkInt: Int, scanned: Map<String, HwStatus>?): HwStatus =
        scanned?.get(name) ?: classify(name, sdkInt, null, null)
}

/** Decoder frame counters (Media3 DecoderCounters, copied). */
data class FrameCounts(val rendered: Int, val dropped: Int, val skipped: Int) {
    /**
     * Dropped share of frames that were due for display: dropped / (rendered + dropped).
     * Skipped frames (decode-only after a seek/loop) are excluded - they were never due.
     */
    fun dropPercent(): Double {
        val due = rendered.toLong() + dropped.toLong()
        return if (due <= 0) 0.0 else dropped * 100.0 / due
    }

    operator fun minus(o: FrameCounts) = FrameCounts(rendered - o.rendered, dropped - o.dropped, skipped - o.skipped)
}

/** Observed render rate between two samples. */
fun observedFps(renderedDelta: Int, elapsedMs: Long): Double =
    if (elapsedMs <= 0 || renderedDelta < 0) 0.0 else renderedDelta * 1000.0 / elapsedMs

/** One display mode (physical output, not the UI size). */
data class DisplayModeInfo(val id: Int, val width: Int, val height: Int, val refreshHz: Float) {
    fun label(): String = "${width}x${height}@${fmt2(refreshHz.toDouble())}"
}

/** What the display is doing right now. */
data class DisplaySnapshot(
    val current: DisplayModeInfo?,          // null below API 23 (no Display.Mode)
    val uiWidth: Int,
    val uiHeight: Int,
    val refreshHz: Float,                   // Display.getRefreshRate(), all API levels
    val realWidth: Int,
    val realHeight: Int,
    val supported: List<DisplayModeInfo>,   // empty below API 23
    val sdkInt: Int
) {
    fun outputLabel(): String = current?.label() ?: "${realWidth}x${realHeight}@${fmt2(refreshHz.toDouble())}"
    fun line(): String = "display ${outputLabel()} (ui ${uiWidth}x${uiHeight})" +
        if (supported.isNotEmpty()) " modes=[${supported.joinToString(" ") { it.label() }}]" else " modes=n/a(api$sdkInt)"
}

/** Everything known about the video in one player at one moment. */
data class VideoSnapshot(
    val label: String,             // "main" or "zone:'Left'"
    val item: String?,             // file name / URL tail
    val decoder: String?,
    val hw: HwStatus?,
    val mime: String?,             // video/hevc
    val codecs: String?,           // hvc1.2.4.L153.B0
    val width: Int,                // stream format size (-1 unknown)
    val height: Int,
    val frameRate: Float,          // stream format rate (-1 unknown)
    val surfaceWidth: Int,         // size of the view the video is drawn into (-1 unknown)
    val surfaceHeight: Int,
    val counts: FrameCounts,
    val fps: Double,               // observed render rate
    val screen: String,            // landscape / portrait / landscape-flipped / portrait-flipped / wall
    val renderPath: String,        // texture_view (PR 1: always)
    val support: String? = null    // Media3's verdict for the video track: handled / exceeds / unsupported-*
) {
    fun formatLabel(): String {
        val m = mime?.removePrefix("video/") ?: "?"
        val size = if (width > 0 && height > 0) "${width}x${height}" else "?x?"
        val rate = if (frameRate > 0) fmt2(frameRate.toDouble()) else "?"
        return "$m $size@$rate"
    }

    fun summaryLine(event: String): String = buildString {
        append("VIDEO_STATS ").append(event)
        append(" player=").append(label)
        append(" item=").append(item ?: "?")
        append(" format=").append(formatLabel())
        if (!codecs.isNullOrEmpty()) append(" codecs=").append(codecs)
        append(" decoder=").append(decoder ?: "?")
        append(" hw=").append(hw?.let { DecoderClassifier.label(it) } ?: "?")
        append(" support=").append(support ?: "?")
        append(" surface=").append(if (surfaceWidth > 0) "${surfaceWidth}x${surfaceHeight}" else "?")
        append(" rendered=").append(counts.rendered)
        append(" dropped=").append(counts.dropped)
        append(" skipped=").append(counts.skipped)
        append(" drop%=").append(fmt3(counts.dropPercent()))
        append(" fps=").append(fmt2(fps))
        append(" screen=").append(screen)
        append(" render=").append(renderPath)
    }

    fun overlayLines(): List<String> = listOf(
        ("$label: ${formatLabel()} ${decoder ?: "?"} ${hw?.let { DecoderClassifier.label(it) } ?: ""}".trimEnd() +
            if (support != null && support != "handled") " [$support]" else ""),
        "  out ${if (surfaceWidth > 0) "${surfaceWidth}x${surfaceHeight}" else "?"}  fps ${fmt2(fps)}  " +
            "dropped ${counts.dropped}/${counts.rendered + counts.dropped} (${fmt3(counts.dropPercent())}%)"
    )
}

/** Decoder capability as gathered from MediaCodecList, behind Android version guards. */
data class CodecCaps(
    val name: String,
    val mime: String,
    val hw: HwStatus,
    val maxWidth: Int,
    val maxHeight: Int,
    val maxInstances: Int?,                 // API 23+
    val performancePoints: List<String>?,   // API 29+, null = not reported
    /** VideoCapabilities.areSizeAndRateSupported (API 21). */
    val sizeAndRate: (Int, Int, Double) -> Boolean,
    /** Any performance point covers (w, h, fps). null = no performance points (below API 29 or none). */
    val ppCovers: ((Int, Int, Double) -> Boolean)?,
    /** Achievable (measured) frame-rate range at a size, API 23+, often not reported. */
    val achievable: ((Int, Int) -> String?)?
)

/** A size/rate a signage player must be able to decode. */
data class Level(val key: String, val width: Int, val height: Int, val fps: Double)

enum class Verdict { YES, NO, RATE_ONLY_PP_NO }

object CapabilityReport {
    /** Landscape levels plus portrait-encoded ones (signage portrait content is often encoded tall). */
    val LEVELS = listOf(
        Level("1080p60", 1920, 1080, 60.0),
        Level("2160p24", 3840, 2160, 24.0),
        Level("2160p30", 3840, 2160, 30.0),
        Level("2160p50", 3840, 2160, 50.0),
        Level("2160p60", 3840, 2160, 60.0),
        Level("portrait1080x1920p60", 1080, 1920, 60.0),
        Level("portrait2160x3840p30", 2160, 3840, 30.0),
        Level("portrait2160x3840p60", 2160, 3840, 60.0)
    )

    val MIMES = listOf("video/avc", "video/hevc", "video/x-vnd.on2.vp9", "video/av01")

    /**
     * YES when areSizeAndRateSupported says so and, if the decoder publishes performance
     * points, one of them covers the level too. RATE_ONLY_PP_NO = the size/rate check
     * passes but the published performance points don't cover it (common on devices
     * whose size/rate tables are optimistic).
     */
    fun verdict(c: CodecCaps, l: Level): Verdict {
        val sr = safe { c.sizeAndRate(l.width, l.height, l.fps) }
        if (!sr) return Verdict.NO
        val pp = c.ppCovers ?: return Verdict.YES
        return if (safe { pp(l.width, l.height, l.fps) }) Verdict.YES else Verdict.RATE_ONLY_PP_NO
    }

    fun verdictLabel(v: Verdict): String = when (v) {
        Verdict.YES -> "yes"
        Verdict.NO -> "no"
        Verdict.RATE_ONLY_PP_NO -> "sizeRate-yes/pp-no"
    }

    /** Hardware first (UNKNOWN counts as hardware - older Android), software last. */
    fun bestFor(codecs: List<CodecCaps>, mime: String, l: Level): Pair<CodecCaps, Verdict>? {
        val forMime = codecs.filter { it.mime.equals(mime, ignoreCase = true) }
        if (forMime.isEmpty()) return null
        val ordered = forMime.sortedBy { if (it.hw == HwStatus.SOFTWARE) 1 else 0 }
        val rank = mapOf(Verdict.YES to 0, Verdict.RATE_ONLY_PP_NO to 1, Verdict.NO to 2)
        return ordered.map { it to verdict(it, l) }.minByOrNull { (c, v) -> rank.getValue(v) * 2 + (if (c.hw == HwStatus.SOFTWARE) 1 else 0) }
    }

    fun codecLines(c: CodecCaps): List<String> {
        val head = "DECODER ${c.name} ${c.mime} hw=${DecoderClassifier.label(c.hw)} max=${c.maxWidth}x${c.maxHeight}" +
            " instances=${c.maxInstances?.toString() ?: "n/a"}" +
            " pp=${c.performancePoints?.let { if (it.isEmpty()) "[]" else it.joinToString(",", "[", "]") } ?: "n/a"}"
        val levels = "  " + LEVELS.joinToString(" ") { "${it.key}=${verdictLabel(verdict(c, it))}" }
        val ach = c.achievable?.let { f ->
            val a1080 = safeStr { f(1920, 1080) }
            val a2160 = safeStr { f(3840, 2160) }
            if (a1080 == null && a2160 == null) null else "  achievable 1080p=${a1080 ?: "n/a"} 2160p=${a2160 ?: "n/a"}"
        }
        return listOfNotNull(head, levels, ach)
    }

    fun summaryLines(codecs: List<CodecCaps>): List<String> = MIMES.map { mime ->
        val parts = LEVELS.map { l ->
            val best = bestFor(codecs, mime, l)
            if (best == null) "${l.key}=none" else "${l.key}=${verdictLabel(best.second)}(${DecoderClassifier.label(best.first.hw)})"
        }
        "DECODE_SUMMARY ${mime.removePrefix("video/")} " + parts.joinToString(" ")
    }

    /** Short per-level lines for the on-screen panel, e.g. "2160p60 avc=no hevc=yes(HW) vp9=yes(HW) av01=none". */
    fun overlayLines(codecs: List<CodecCaps>, keys: List<String> = listOf("1080p60", "2160p30", "2160p60", "portrait2160x3840p60")): List<String> =
        LEVELS.filter { it.key in keys }.map { l ->
            l.key + " " + MIMES.joinToString(" ") { mime ->
                val short = mime.removePrefix("video/").removePrefix("x-vnd.on2.")
                val best = bestFor(codecs, mime, l)
                if (best == null) "$short=none" else "$short=${verdictLabel(best.second)}(${DecoderClassifier.label(best.first.hw)})"
            }
        }

    fun build(codecs: List<CodecCaps>, sdkInt: Int): List<String> {
        val head = "DECODER_CAPS sdk=$sdkInt decoders=${codecs.size} (hw detection ${if (sdkInt >= 29) "reliable" else "by name only; HW? = unknown, treated as hardware"})"
        return listOf(head) + codecs.flatMap { codecLines(it) } + summaryLines(codecs)
    }

    private inline fun safe(f: () -> Boolean): Boolean = try { f() } catch (_: Throwable) { false }
    private inline fun safeStr(f: () -> String?): String? = try { f() } catch (_: Throwable) { null }
}

/** Media3 C.FORMAT_* track support codes -> short labels (values are stable public constants). */
fun formatSupportLabel(code: Int): String = when (code) {
    4 -> "handled"
    3 -> "exceeds"            // C.FORMAT_EXCEEDS_CAPABILITIES: decoder reports size/rate/profile beyond its limits
    2 -> "unsupported-drm"
    1 -> "unsupported-subtype"
    0 -> "unsupported-type"
    else -> "code$code"
}

internal fun fmt2(v: Double): String = String.format(Locale.US, "%.2f", v)
internal fun fmt3(v: Double): String = String.format(Locale.US, "%.3f", v)

/**
 * Which item a stats line belongs to. The player's current item can already be the
 * next one when a video's renderer is disabled (setMediaItem swaps the timeline
 * first), so the name is fixed when the video starts and kept until it ends.
 */
class ItemLabel {
    private var name: String? = null
    private var playing = false

    /** A video started: remember its name ([fallback] = the player's current item). */
    fun started(name: String?, fallback: String?) { this.name = name ?: fallback; playing = true }

    /** The name for a line now: the started video's while it plays, else [current]. */
    fun forLine(current: String?): String? = if (playing) (name ?: current) else current

    /** The name for the end line; afterwards lines use the current item again. */
    fun ended(current: String?): String? = forLine(current).also { playing = false; name = null }
}
