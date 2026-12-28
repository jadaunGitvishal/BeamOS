package com.remotedisplay.player.util

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** How an image or video fills its area. */
enum class Fit {
    /** Whole image, bars where the shape differs. */
    CONTAIN,
    /** Fill the area, crop what sticks out. */
    COVER,
    /** Stretch to the area. */
    FILL;

    companion object {
        /** The server's fit_mode; [default] when missing or unknown. */
        fun parse(raw: String?, default: Fit): Fit = when (raw) {
            "contain" -> CONTAIN
            "cover" -> COVER
            "fill" -> FILL
            else -> default
        }
    }
}

/**
 * Ref 46: how large to decode an image for the area it is shown in: exactly the pixels it
 * covers there, or its own size if that is smaller. (Pure Kotlin: ImageLoader is the shell.)
 */
object ImageSizing {
    /** Largest bitmap this device should hold, in bytes (4 per pixel) and per side. */
    data class Limits(val maxBytes: Long, val maxSide: Int)

    /** Read every [sample]th pixel (a power of two), then scale down to [width] x [height]. */
    data class Plan(val sample: Int, val width: Int, val height: Int)

    /** [srcW] x [srcH] is the upright image (EXIF applied), [viewW] x [viewH] its area. */
    fun plan(srcW: Int, srcH: Int, viewW: Int, viewH: Int, fit: Fit, limits: Limits): Plan {
        val sx = viewW.toDouble() / srcW
        val sy = viewH.toDouble() / srcH
        val shown = when {
            viewW <= 0 || viewH <= 0 -> 1.0
            fit == Fit.CONTAIN -> min(sx, sy)
            // Stretch: one scale for both sides, so neither ends up below what is shown.
            else -> max(sx, sy)
        }
        val wanted = min(1.0, shown)
        val allowed = min(
            limits.maxSide.toDouble() / max(srcW, srcH),
            sqrt(limits.maxBytes / 4.0 / srcW / srcH)
        )
        return if (wanted <= allowed) at(srcW, srcH, wanted, roundUp = true)
        else at(srcW, srcH, allowed, roundUp = false)
    }

    /** The next smaller size to try when [p] didn't fit in memory: about half the pixels. */
    fun smaller(p: Plan, srcW: Int, srcH: Int): Plan =
        at(srcW, srcH, p.width.toDouble() / srcW * 0.7, roundUp = false)

    private fun at(srcW: Int, srcH: Int, scale: Double, roundUp: Boolean): Plan {
        fun side(src: Int): Int {
            val v = src * scale
            return (if (roundUp) ceil(v - 1e-6) else floor(v + 1e-6)).toInt().coerceIn(1, src)
        }
        val w = side(srcW)
        val h = side(srcH)
        var sample = 1
        while (srcW / (sample * 2) >= w && srcH / (sample * 2) >= h) sample *= 2
        return Plan(sample, w, h)
    }

    /**
     * Decode [first], and on running out of memory the next smaller sizes. A decoder may also
     * return null when its native memory runs out, so null is tried again too.
     */
    fun <T : Any> decode(first: Plan, srcW: Int, srcH: Int, tries: Int = 5, decoder: (Plan) -> T?): T? {
        var p = first
        repeat(tries) {
            val r = try { decoder(p) } catch (e: OutOfMemoryError) { null }
            if (r != null) return r
            if (p.width == 1 || p.height == 1) return null
            p = smaller(p, srcW, srcH)
        }
        return null
    }

    /** True if an image loaded as [loaded] would be enlarged when shown as [needed]. */
    fun needsLarger(loaded: Plan, needed: Plan): Boolean =
        needed.width > loaded.width || needed.height > loaded.height
}

/** An EXIF orientation as a clockwise turn, then a left-right mirror. */
data class ExifTurn(val degrees: Int, val mirror: Boolean) {
    /** Width and height change places. */
    val swapsSides: Boolean get() = degrees % 180 != 0
    val isNone: Boolean get() = degrees == 0 && !mirror

    companion object {
        fun of(orientation: Int): ExifTurn = when (orientation) {
            2 -> ExifTurn(0, true)
            3 -> ExifTurn(180, false)
            4 -> ExifTurn(180, true)
            5 -> ExifTurn(90, true)
            6 -> ExifTurn(90, false)
            7 -> ExifTurn(270, true)
            8 -> ExifTurn(270, false)
            else -> ExifTurn(0, false)
        }
    }
}
