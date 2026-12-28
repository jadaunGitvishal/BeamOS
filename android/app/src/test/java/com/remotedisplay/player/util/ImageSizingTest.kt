package com.remotedisplay.player.util

import com.remotedisplay.player.util.ImageSizing.Limits
import com.remotedisplay.player.util.ImageSizing.Plan
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.max
import kotlin.math.min

/** Ref 46: images are decoded at the size they are shown, never smaller. */
class ImageSizingTest {
    private val roomy = Limits(96L * 1024 * 1024, 8192)
    private fun plan(sw: Int, sh: Int, vw: Int, vh: Int, fit: Fit, l: Limits = roomy) = ImageSizing.plan(sw, sh, vw, vh, fit, l)

    @Test fun portraitImageOnARotatedFullHdScreen() {
        // Stage 1080x1920 (swapped). It used to be halved against the 1920x1080 panel.
        for (fit in Fit.values()) assertEquals(Plan(1, 1080, 1920), plan(1080, 1920, 1080, 1920, fit))
    }

    @Test fun slightlyTallerThanTheScreen() {
        assertEquals(Plan(1, 1728, 1080), plan(1920, 1200, 1920, 1080, Fit.CONTAIN)) // was 960x600
        assertEquals(Plan(1, 1920, 1200), plan(1920, 1200, 1920, 1080, Fit.COVER))
        assertEquals(Plan(1, 1920, 1200), plan(1920, 1200, 1920, 1080, Fit.FILL))
    }

    @Test fun photo4000x3000() {
        assertEquals(Plan(2, 1440, 1080), plan(4000, 3000, 1920, 1080, Fit.CONTAIN)) // was 1000x750
        assertEquals(Plan(2, 1920, 1440), plan(4000, 3000, 1920, 1080, Fit.COVER))
        assertEquals(Plan(2, 1080, 810), plan(4000, 3000, 1080, 1920, Fit.CONTAIN))
    }

    @Test fun wall2x2OfFullHdScreens() {
        // Stage 3840x2160, stretched: enough pixels for the whole wall, not for one screen.
        assertEquals(Plan(1, 3840, 2880), plan(4000, 3000, 3840, 2160, Fit.FILL))
        assertEquals(Plan(1, 3840, 2160), plan(3840, 2160, 3840, 2160, Fit.FILL))
    }

    @Test fun neverBelowTheShownPixelsUnlessTheSourceIsSmaller() {
        val sizes = listOf(100 to 100, 1080 to 1920, 1920 to 1080, 1920 to 1200, 1921 to 1081, 3000 to 500, 4000 to 3000, 3000 to 4000, 7680 to 4320)
        val views = listOf(1920 to 1080, 1080 to 1920, 3840 to 2160, 640 to 1080, 333 to 777)
        val wide = Limits(Long.MAX_VALUE, Int.MAX_VALUE)
        for ((sw, sh) in sizes) for ((vw, vh) in views) for (fit in Fit.values()) {
            val p = plan(sw, sh, vw, vh, fit, wide)
            val sx = vw.toDouble() / sw
            val sy = vh.toDouble() / sh
            val (fx, fy) = when (fit) {
                Fit.CONTAIN -> min(sx, sy).let { it to it }
                Fit.COVER -> max(sx, sy).let { it to it }
                Fit.FILL -> sx to sy
            }
            val what = "$sw x $sh in $vw x $vh $fit -> $p"
            assertTrue(what, p.width >= min(sw.toDouble(), sw * fx) - 1e-3)
            assertTrue(what, p.height >= min(sh.toDouble(), sh * fy) - 1e-3)
            assertTrue(what, p.width <= sw && p.height <= sh)
            // The decoder reads at least the size it scales to, and less than twice that.
            assertTrue(what, sw / p.sample >= p.width && sh / p.sample >= p.height)
            assertTrue(what, sw / (p.sample * 2) < p.width || sh / (p.sample * 2) < p.height)
        }
    }

    @Test fun smallImagesAreNotEnlarged() {
        assertEquals(Plan(1, 640, 360), plan(640, 360, 1920, 1080, Fit.COVER))
    }

    @Test fun unknownAreaKeepsTheSource() {
        assertEquals(Plan(1, 1920, 1080), plan(1920, 1080, 0, 0, Fit.CONTAIN))
    }

    @Test fun memoryAndTextureLimitsHold() {
        val small = Limits(16L * 1024 * 1024, 4096)
        for ((sw, sh) in listOf(7680 to 4320, 12000 to 9000, 20000 to 1000)) for (fit in Fit.values()) {
            val p = plan(sw, sh, 7680, 4320, fit, small)
            assertTrue("$p", 4L * p.width * p.height <= small.maxBytes)
            assertTrue("$p", max(p.width, p.height) <= small.maxSide)
            assertEquals("$p shape", sw.toDouble() / sh, p.width.toDouble() / p.height, sw.toDouble() / sh * 0.01)
        }
        // A 1080p image still fits in full on such a device.
        assertEquals(Plan(1, 1920, 1080), plan(1920, 1080, 1920, 1080, Fit.CONTAIN, small))
    }

    @Test fun outOfMemoryUsesTheNextSmallerSize() {
        val tried = ArrayList<Plan>()
        val first = plan(4000, 3000, 3840, 2160, Fit.FILL)
        val got = ImageSizing.decode(first, 4000, 3000) { p ->
            tried.add(p)
            if (p.width > 2000) throw OutOfMemoryError("test")
            p
        }
        assertEquals(first, tried[0])
        assertEquals(got, tried.last())
        assertEquals(3, tried.size)
        assertTrue(tried.zipWithNext().all { (a, b) -> b.width < a.width && b.height < a.height })
        assertEquals(1881, got!!.width)
    }

    @Test fun anImageThatNeverDecodesIsGivenUp() {
        var n = 0
        assertNull(ImageSizing.decode(Plan(1, 1920, 1080), 1920, 1080) { n++; null })
        assertEquals(5, n)
    }

    @Test fun reloadOnlyWhenTheAreaGrows() {
        val landscape = plan(1080, 1920, 1920, 1080, Fit.CONTAIN)
        val portrait = plan(1080, 1920, 1080, 1920, Fit.CONTAIN)
        assertTrue("rotated to portrait", ImageSizing.needsLarger(landscape, portrait))
        assertFalse("rotated back", ImageSizing.needsLarger(portrait, landscape))
        assertFalse(ImageSizing.needsLarger(portrait, portrait))
        val half = plan(4000, 3000, 960, 1080, Fit.COVER)
        assertTrue("zone grew", ImageSizing.needsLarger(half, plan(4000, 3000, 1920, 1080, Fit.COVER)))
        assertTrue("whole image -> fill and crop", ImageSizing.needsLarger(
            plan(4000, 3000, 1920, 1080, Fit.CONTAIN), plan(4000, 3000, 1920, 1080, Fit.COVER)))
        val tiny = plan(640, 360, 960, 540, Fit.CONTAIN)
        assertFalse("already the full source", ImageSizing.needsLarger(tiny, plan(640, 360, 1920, 1080, Fit.CONTAIN)))
    }

    @Test fun fitNames() {
        assertEquals(Fit.COVER, Fit.parse("cover", Fit.CONTAIN))
        assertEquals(Fit.FILL, Fit.parse("fill", Fit.CONTAIN))
        assertEquals(Fit.CONTAIN, Fit.parse("contain", Fit.COVER))
        for (v in listOf(null, "", "null", "COVER")) assertEquals(Fit.CONTAIN, Fit.parse(v, Fit.CONTAIN))
        assertEquals("zones without a known fit", Fit.COVER, Fit.parse("", Fit.COVER))
    }

    @Test fun exifOrientations() {
        // Where the stored image's top-left corner ends up (EXIF: which corner row 0, column 0 is).
        val want = mapOf(1 to (-1 to -1), 2 to (1 to -1), 3 to (1 to 1), 4 to (-1 to 1),
            5 to (-1 to -1), 6 to (1 to -1), 7 to (1 to 1), 8 to (-1 to 1))
        // And its top-right corner, which tells mirrored from turned.
        val wantRight = mapOf(1 to (1 to -1), 2 to (-1 to -1), 3 to (-1 to 1), 4 to (1 to 1),
            5 to (-1 to 1), 6 to (1 to 1), 7 to (1 to -1), 8 to (-1 to -1))
        for (o in 1..8) {
            val t = ExifTurn.of(o)
            assertEquals("orientation $o", want[o], t.move(-1, -1))
            assertEquals("orientation $o", wantRight[o], t.move(1, -1))
            assertEquals("orientation $o", o >= 5, t.swapsSides)
        }
        assertTrue(ExifTurn.of(1).isNone && ExifTurn.of(0).isNone && ExifTurn.of(99).isNone)
    }

    // The same steps as ImageLoader's Matrix: turn clockwise (y points down), then mirror x.
    private fun ExifTurn.move(x: Int, y: Int): Pair<Int, Int> {
        var p = x to y
        repeat(degrees / 90) { p = -p.second to p.first }
        return if (mirror) -p.first to p.second else p
    }
}
