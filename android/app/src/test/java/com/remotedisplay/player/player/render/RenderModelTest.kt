package com.remotedisplay.player.player.render

import com.remotedisplay.player.player.stats.CodecCaps
import com.remotedisplay.player.player.stats.DisplayModeInfo
import com.remotedisplay.player.player.stats.HwStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class RenderModelTest {

    // ---- render_mode: legacy unless explicitly auto ------------------------------------

    @Test fun renderModeDefaultsToLegacy() {
        for (s in listOf(null, "", " ", "legacy", "LEGACY", "Auto-ish", "surface", "1", "true")) {
            assertEquals("'$s'", RenderMode.LEGACY, RenderMode.parse(s))
        }
        assertEquals(RenderMode.AUTO, RenderMode.parse("auto"))
        assertEquals(RenderMode.AUTO, RenderMode.parse(" AUTO "))
    }

    @Test fun settingsStartInLegacy() {
        assertEquals(RenderMode.LEGACY, RenderSettings.mode)
        assertFalse(RenderSettings.auto)
    }

    // ---- RenderPolicy ---------------------------------------------------------------

    private val screens = listOf("landscape", "landscape-flipped", "portrait", "portrait-flipped", "wall")

    @Test fun legacyIsTextureViewEverywhere() {
        val zones = listOf(ZoneBox("a", 0f, 0f, 70f, 100f, true), ZoneBox("b", 70f, 0f, 30f, 100f, true))
        for (sdk in 21..37) for (screen in screens) for (fb in listOf(false, true)) {
            assertEquals(SurfaceKind.TEXTURE, RenderPolicy.fullScreen(RenderMode.LEGACY, sdk, screen, fb))
            assertTrue(RenderPolicy.zones(RenderMode.LEGACY, sdk, screen, fb, zones).values.all { it == SurfaceKind.TEXTURE })
        }
    }

    @Test fun autoFullScreenSurfaceOnlyLandscapeApi24() {
        assertEquals(SurfaceKind.SURFACE, RenderPolicy.fullScreen(RenderMode.AUTO, 24, "landscape", false))
        assertEquals(SurfaceKind.SURFACE, RenderPolicy.fullScreen(RenderMode.AUTO, 36, "landscape", false))
        assertEquals(SurfaceKind.TEXTURE, RenderPolicy.fullScreen(RenderMode.AUTO, 23, "landscape", false))
        assertEquals(SurfaceKind.TEXTURE, RenderPolicy.fullScreen(RenderMode.AUTO, 21, "landscape", false))
        for (s in listOf("landscape-flipped", "portrait", "portrait-flipped", "wall")) {
            assertEquals(s, SurfaceKind.TEXTURE, RenderPolicy.fullScreen(RenderMode.AUTO, 30, s, false))
        }
        assertEquals(SurfaceKind.TEXTURE, RenderPolicy.fullScreen(RenderMode.AUTO, 30, "landscape", true))
    }

    @Test fun autoZonesLargestVideoZoneOnlyWhenNoOverlap() {
        val zones = listOf(
            ZoneBox("big", 0f, 0f, 70f, 80f, true),
            ZoneBox("side", 70f, 0f, 30f, 80f, true),   // touches big's edge: not an overlap
            ZoneBox("ticker", 0f, 80f, 100f, 20f, false)
        )
        val r = RenderPolicy.zones(RenderMode.AUTO, 30, "landscape", false, zones)
        assertEquals(SurfaceKind.SURFACE, r["big"])
        assertEquals(SurfaceKind.TEXTURE, r["side"])
        assertEquals(SurfaceKind.TEXTURE, r["ticker"])
    }

    @Test fun autoZonesLargestZoneWithoutVideoIsSkipped() {
        val zones = listOf(ZoneBox("images", 0f, 0f, 80f, 100f, false), ZoneBox("video", 80f, 0f, 20f, 100f, true))
        val r = RenderPolicy.zones(RenderMode.AUTO, 30, "landscape", false, zones)
        assertEquals(SurfaceKind.TEXTURE, r["images"])
        assertEquals(SurfaceKind.SURFACE, r["video"])
    }

    @Test fun autoZonesOverlapMeansTextureEverywhere() {
        val zones = listOf(ZoneBox("main", 0f, 0f, 100f, 100f, true), ZoneBox("logo", 80f, 5f, 15f, 15f, false))
        val r = RenderPolicy.zones(RenderMode.AUTO, 30, "landscape", false, zones)
        assertTrue(r.values.all { it == SurfaceKind.TEXTURE })
    }

    @Test fun autoZonesNoVideoOrRotatedOrOldOrFallback() {
        val noVideo = listOf(ZoneBox("a", 0f, 0f, 50f, 100f, false), ZoneBox("b", 50f, 0f, 50f, 100f, false))
        assertTrue(RenderPolicy.zones(RenderMode.AUTO, 30, "landscape", false, noVideo).values.all { it == SurfaceKind.TEXTURE })
        val video = listOf(ZoneBox("a", 0f, 0f, 50f, 100f, true), ZoneBox("b", 50f, 0f, 50f, 100f, false))
        assertTrue(RenderPolicy.zones(RenderMode.AUTO, 30, "portrait", false, video).values.all { it == SurfaceKind.TEXTURE })
        assertTrue(RenderPolicy.zones(RenderMode.AUTO, 23, "landscape", false, video).values.all { it == SurfaceKind.TEXTURE })
        assertTrue(RenderPolicy.zones(RenderMode.AUTO, 30, "landscape", true, video).values.all { it == SurfaceKind.TEXTURE })
    }

    // ---- DisplayModeMatcher ------------------------------------------------------------

    private fun m(id: Int, w: Int, h: Int, hz: Float) = DisplayModeInfo(id, w, h, hz)
    private val tv = listOf(
        m(1, 1920, 1080, 60f), m(2, 1920, 1080, 50f), m(3, 1920, 1080, 24f), m(4, 1920, 1080, 59.94f),
        m(5, 3840, 2160, 60f), m(6, 3840, 2160, 50f), m(7, 3840, 2160, 30f)
    )

    @Test fun frameRateFamilies() {
        assertEquals(24f, DisplayModeMatcher.targetHz(23.976f))
        assertEquals(24f, DisplayModeMatcher.targetHz(24f))
        assertEquals(50f, DisplayModeMatcher.targetHz(25f))
        assertEquals(50f, DisplayModeMatcher.targetHz(50f))
        assertEquals(59.94f, DisplayModeMatcher.targetHz(29.97f))
        assertEquals(59.94f, DisplayModeMatcher.targetHz(59.94f))
        assertEquals(60f, DisplayModeMatcher.targetHz(30f))
        assertEquals(60f, DisplayModeMatcher.targetHz(60f))
        assertNull(DisplayModeMatcher.targetHz(-1f))
        assertNull(DisplayModeMatcher.targetHz(15f))
    }

    @Test fun dominantRateIsWeightedByDuration() {
        val v = listOf(VideoInfo(1920, 1080, 25f, 10), VideoInfo(1920, 1080, 30f, 60), VideoInfo(1920, 1080, 50f, 20))
        assertEquals(60f, DisplayModeMatcher.dominantHz(v))
        assertNull(DisplayModeMatcher.dominantHz(listOf(VideoInfo(1920, 1080, -1f, 10))))
    }

    @Test fun picks50HzAtCurrentSizeFor25fps() {
        val pick = DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 25f, 30)), tv, tv[0])
        assertEquals(2, pick?.id)
    }

    @Test fun keepsModeWhenAlreadyRight() {
        assertNull(DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 60f, 30)), tv, tv[0]))
    }

    @Test fun film24UsesHz24ElseSixty() {
        assertEquals(3, DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 23.976f, 30)), tv, tv[1])?.id)
        val no24 = tv.filter { it.refreshHz != 24f }
        assertEquals(1, DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 24f, 30)), no24, tv[1])?.id)
    }

    @Test fun ntscPrefers5994() {
        assertEquals(4, DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 29.97f, 30)), tv, tv[0])?.id)
        val no5994 = tv.filter { it.refreshHz != 59.94f }
        assertNull(DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 29.97f, 30)), no5994, tv[0]))
    }

    @Test fun fourKPlaylistMovesTo2160pAtTheNeededRate() {
        assertEquals(5, DisplayModeMatcher.pick(listOf(VideoInfo(3840, 2160, 60f, 30)), tv, tv[0])?.id)
        assertEquals(6, DisplayModeMatcher.pick(listOf(VideoInfo(3840, 2160, 50f, 30)), tv, tv[0])?.id)
        // Portrait-encoded 4K counts too.
        assertEquals(5, DisplayModeMatcher.pick(listOf(VideoInfo(2160, 3840, 60f, 30)), tv, tv[0])?.id)
    }

    @Test fun fourKWithout2160pAtTheRateKeepsTheCurrentSize() {
        val only30 = tv.filter { !(it.width == 3840 && it.refreshHz != 30f) }
        assertNull(DisplayModeMatcher.pick(listOf(VideoInfo(3840, 2160, 60f, 30)), only30, tv[0]))
        val no4k = tv.filter { it.width == 1920 }
        assertEquals(2, DisplayModeMatcher.pick(listOf(VideoInfo(3840, 2160, 50f, 30)), no4k, tv[0])?.id)
    }

    @Test fun no50HzOfferedMeansNoChange() {
        val no50 = tv.filter { it.refreshHz != 50f }
        assertNull(DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 25f, 30)), no50, tv[0]))
    }

    @Test fun nothingKnownMeansNoChange() {
        assertNull(DisplayModeMatcher.pick(emptyList(), tv, tv[0]))
        assertNull(DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 25f, 30)), emptyList(), tv[0]))
        assertNull(DisplayModeMatcher.pick(listOf(VideoInfo(1920, 1080, 25f, 30)), tv, null))
    }

    @Test fun atMostOneSwitchPerTenMinutes() {
        val t = 1_000_000_000L
        assertTrue(DisplayModeMatcher.mayApply(t, 0L))
        assertFalse(DisplayModeMatcher.mayApply(t, t - 60_000L))
        assertTrue(DisplayModeMatcher.mayApply(t, t - DisplayModeMatcher.MIN_INTERVAL_MS))
        assertTrue("clock moved back", DisplayModeMatcher.mayApply(t, t + 60_000L))
    }

    // ---- DecodeGate ---------------------------------------------------------------------

    private fun caps(name: String, mime: String, hw: HwStatus, maxW: Int, maxH: Int, maxFps: Double) = CodecCaps(
        name = name, mime = mime, hw = hw, maxWidth = maxW, maxHeight = maxH, maxInstances = 4,
        performancePoints = null,
        sizeAndRate = { w, h, fps -> w <= maxW && h <= maxH && fps <= maxFps },
        ppCovers = null, achievable = null
    )

    private val hevc4k60 = VideoFormat("video/hevc", 3840, 2160, 60f)

    @Test fun hardwareThatFitsPlays() {
        val c = listOf(caps("c2.vendor.hevc", "video/hevc", HwStatus.HARDWARE, 3840, 2160, 60.0))
        assertEquals(GateResult.Play, DecodeGate.check(hevc4k60, c))
    }

    @Test fun hardwareRateTooLowPlaysWithWarning() {
        val c = listOf(caps("c2.vendor.hevc", "video/hevc", HwStatus.HARDWARE, 3840, 2160, 30.0))
        assertTrue(DecodeGate.check(hevc4k60, c) is GateResult.PlayWithWarning)
    }

    @Test fun unknownHardwareStatusCountsAsHardware() {
        val c = listOf(caps("OMX.vendor.hevc", "video/hevc", HwStatus.UNKNOWN, 3840, 2160, 60.0))
        assertEquals(GateResult.Play, DecodeGate.check(hevc4k60, c))
    }

    @Test fun softwareOnlyAbove1080pIsSkipped() {
        val c = listOf(
            caps("c2.vendor.hevc", "video/hevc", HwStatus.HARDWARE, 1920, 1080, 60.0),
            caps("c2.android.hevc", "video/hevc", HwStatus.SOFTWARE, 4096, 2304, 60.0)
        )
        val r = DecodeGate.check(hevc4k60, c)
        assertTrue(r is GateResult.Skip)
        assertTrue((r as GateResult.Skip).reason.contains("1920x1080"))
    }

    @Test fun softwareUpTo1080pPlays() {
        val c = listOf(caps("c2.android.avc", "video/avc", HwStatus.SOFTWARE, 1920, 1088, 60.0))
        assertEquals(GateResult.Play, DecodeGate.check(VideoFormat("video/avc", 1920, 1080, 30f), c))
        assertEquals(GateResult.Play, DecodeGate.check(VideoFormat("video/avc", 1080, 1920, 30f), listOf(
            caps("c2.android.avc", "video/avc", HwStatus.SOFTWARE, 1920, 1920, 60.0))))
    }

    @Test fun noDecoderForTheSizeIsSkipped() {
        val c = listOf(caps("c2.vendor.avc", "video/avc", HwStatus.HARDWARE, 1920, 1080, 60.0))
        assertTrue(DecodeGate.check(VideoFormat("video/avc", 3840, 2160, 30f), c) is GateResult.Skip)
        assertTrue(DecodeGate.check(VideoFormat("video/hevc", 1920, 1080, 30f), c) is GateResult.Skip)
    }

    @Test fun unknownInputsPlay() {
        val c = listOf(caps("c2.vendor.avc", "video/avc", HwStatus.HARDWARE, 1920, 1080, 60.0))
        assertEquals(GateResult.Play, DecodeGate.check(null, c))
        assertEquals(GateResult.Play, DecodeGate.check(hevc4k60, null))
        assertEquals(GateResult.Play, DecodeGate.check(hevc4k60, emptyList()))
        assertEquals(GateResult.Play, DecodeGate.check(VideoFormat("video/mp4v-es", 3840, 2160, 30f), c))
        assertEquals(GateResult.Play, DecodeGate.check(VideoFormat("video/avc", -1, -1, 30f), c))
    }

    @Test fun unknownFrameRateIsCheckedAt30() {
        val c = listOf(caps("c2.vendor.hevc", "video/hevc", HwStatus.HARDWARE, 3840, 2160, 30.0))
        assertEquals(GateResult.Play, DecodeGate.check(VideoFormat("video/hevc", 3840, 2160, -1f), c))
    }

    // ---- DecoderBudget / once per day / fallback / screenshots ------------------------

    private val budgetZones = listOf(
        ZoneBox("small", 0f, 0f, 10f, 10f, true), ZoneBox("big", 10f, 0f, 60f, 60f, true),
        ZoneBox("mid", 70f, 0f, 30f, 30f, true), ZoneBox("img", 0f, 60f, 100f, 40f, false)
    )
    private val avc4k60 = VideoFormat("video/avc", 3840, 2160, 60f)
    private val avc1080p30 = VideoFormat("video/avc", 1920, 1080, 30f)
    private val avc720p30 = VideoFormat("video/avc", 1280, 720, 30f)
    private val cap4k60 = 3840.0 * 2160 * 60   // a decoder that does one 4K60 stream

    @Test fun budgetJudgesEachZoneByItsOwnVideo_notTheLargestOnScreen() {
        // One 4K60 zone plus two small 1080p30/720p30 zones: well within a 4K60 decoder's
        // load in total (the old rule judged every zone as 4K60 and kept only one).
        val demand = mapOf("big" to avc4k60, "mid" to avc1080p30, "small" to avc720p30)
        val total = DecoderBudget.load(avc4k60)!! + DecoderBudget.load(avc1080p30)!! + DecoderBudget.load(avc720p30)!!
        assertTrue(total <= cap4k60 * DecoderBudget.CLEAR_MARGIN)
        assertEquals(setOf("big", "mid", "small"), DecoderBudget.allowedVideoZones(budgetZones, demand, { cap4k60 }))
    }

    @Test fun budgetSkipsOnlyWhenTheTotalIsClearlyOver_smallestZonesFirst() {
        val demand = mapOf("big" to avc4k60, "mid" to avc4k60, "small" to avc4k60)
        // Three 4K60 streams on a one-4K60 decoder: the largest zone plays, the others don't.
        assertEquals(setOf("big"), DecoderBudget.allowedVideoZones(budgetZones, demand, { cap4k60 }))
        // Slightly over (within the margin) is not "clearly over": both play.
        val two = mapOf("big" to avc4k60, "mid" to VideoFormat("video/avc", 1280, 720, 24f))
        assertEquals(setOf("big", "mid"), DecoderBudget.allowedVideoZones(budgetZones.filter { it.id != "small" }, two, { cap4k60 * 0.9 }))
    }

    @Test fun budgetPlaysWhenUnsure() {
        // Unknown format (not probed yet), unknown size, unknown capacity: play.
        val demand = mapOf("big" to avc4k60, "mid" to null, "small" to VideoFormat("video/avc", -1, -1, 30f))
        assertEquals(setOf("big", "mid", "small"), DecoderBudget.allowedVideoZones(budgetZones, demand, { cap4k60 }))
        val all4k = mapOf("big" to avc4k60, "mid" to avc4k60, "small" to avc4k60)
        assertEquals(setOf("big", "mid", "small"), DecoderBudget.allowedVideoZones(budgetZones, all4k, { null }))
        // Unknown frame rate counts as 30.
        assertEquals(3840.0 * 2160 * 30, DecoderBudget.load(VideoFormat("video/avc", 3840, 2160, -1f))!!, 0.0)
        assertNull(DecoderBudget.load(null))
    }

    @Test fun budgetAddsUpPerCodec_andRespectsInstanceCount() {
        val demand = mapOf("big" to avc4k60, "mid" to VideoFormat("video/hevc", 3840, 2160, 60f), "small" to avc720p30)
        // Separate decoders per codec: a 4K60 AVC and a 4K60 HEVC both fit.
        assertEquals(setOf("big", "mid", "small"), DecoderBudget.allowedVideoZones(budgetZones, demand, { cap4k60 }))
        // Two AVC decoder instances only: the third AVC zone (the smallest) is left out.
        val avcOnly = mapOf("big" to avc720p30, "mid" to avc720p30, "small" to avc720p30)
        assertEquals(setOf("big", "mid"), DecoderBudget.allowedVideoZones(budgetZones, avcOnly, { cap4k60 }, { 2 }))
    }

    @Test fun probeKeyIgnoresModifiedTime_andChangesWithSizeOrServerFile() {
        val k = probeKey("/cache/c1.mp4", 1000L, "uploads/a.mp4")
        assertEquals(k, probeKey("/cache/c1.mp4", 1000L, "uploads/a.mp4")) // a cache hit (new mtime) still matches
        assertNotEquals(k, probeKey("/cache/c1.mp4", 2000L, "uploads/a.mp4"))
        assertNotEquals(k, probeKey("/cache/c1.mp4", 1000L, "uploads/b.mp4")) // file replaced on the server
        assertNotEquals(k, probeKey("/cache/c2.mp4", 1000L, "uploads/a.mp4"))
        assertEquals(probeKey("/x", 1L, null), probeKey("/x", 1L, ""))
    }

    @Test fun replanGuardAllowsOneReplanPerUpdate() {
        val g = ReplanGuard()
        assertTrue(g.tryReplan())
        assertFalse(g.tryReplan())
        assertFalse(g.tryReplan())
        g.onUpdate()                      // a playlist or layout update
        assertTrue(g.tryReplan())
        assertFalse(g.tryReplan())
    }

    @Test fun moreZoneVideosThanTheProbeCacheHolds_doNotReplanForever() {
        // 300 videos, a 256-entry cache: every plan pass finds videos missing (evicted by the
        // previous pass's probes) and asks for a re-plan. Without the guard that never ends.
        val cache = BoundedCache<String, Int>(256)
        val videos = (1..300).map { "v$it" }
        val guard = ReplanGuard()
        var replans = 0
        fun planPass(): Boolean {           // true = some video was missing -> wants a re-plan
            var missing = false
            for (v in videos) if (cache.get(v) == null) { missing = true; cache.put(v, 1) }
            return missing
        }
        guard.onUpdate()
        var wants = planPass()
        var passes = 0
        while (wants && passes < 1000) {
            passes++
            if (!guard.tryReplan()) break
            replans++
            wants = planPass()
        }
        assertTrue("the cache really does evict here", wants)
        assertEquals(1, replans)
        // The next playlist update allows exactly one more.
        guard.onUpdate()
        assertTrue(guard.tryReplan()); assertFalse(guard.tryReplan())
    }

    @Test fun boundedCacheDropsTheLeastRecentlyUsed() {
        val c = BoundedCache<String, Int>(3)
        c.put("a", 1); c.put("b", 2); c.put("c", 3)
        assertEquals(1, c.get("a"))        // a is now the most recently used
        c.put("d", 4)                      // over the limit: b (least recent) goes
        assertEquals(3, c.size)
        assertNull(c.get("b"))
        assertEquals(1, c.get("a")); assertEquals(3, c.get("c")); assertEquals(4, c.get("d"))
        repeat(1000) { c.put("k$it", it) } // never grows past the limit
        assertEquals(3, c.size)
    }

    @Test fun reportOncePerContentPerDay() {
        val o = OncePerDay()
        assertTrue(o.shouldSend("c1", "2026-12-27"))
        assertFalse(o.shouldSend("c1", "2026-12-27"))
        assertTrue(o.shouldSend("c2", "2026-12-27"))
        assertTrue(o.shouldSend("c1", "2026-12-28"))
        o.forget("c2")
        assertTrue("an unsent report is retried", o.shouldSend("c2", "2026-12-27"))
    }

    @Test fun fallbackTripsAfterThreeErrorsAndStays() {
        val f = SurfaceFallback(3)
        assertFalse(f.record()); assertFalse(f.record())
        f.success()
        assertFalse(f.record()); assertFalse(f.record())
        assertTrue(f.record())
        assertTrue(f.tripped)
        assertFalse(f.record())
        f.success()
        assertTrue(f.tripped)
    }

    @Test fun onlyDecoderErrorsCountTowardsTheFallback() {
        assertTrue(SurfaceFallback.counts(4001))
        assertTrue(SurfaceFallback.counts(4003))
        for (code in listOf(1000, 2001, 2004, 3001, 4004, 4005)) assertFalse("$code", SurfaceFallback.counts(code))
    }

    @Test fun screenshotNeverBlack() {
        assertEquals(FrameSource.FRESH, FrameFallback.choose(true, null))
        assertEquals(FrameSource.LAST_GOOD, FrameFallback.choose(false, 5_000L))
        assertEquals(FrameSource.LAST_GOOD, FrameFallback.choose(false, 30_000L))
        assertEquals(FrameSource.CARD, FrameFallback.choose(false, 30_001L))
        assertEquals(FrameSource.CARD, FrameFallback.choose(false, null))
    }

    @Test fun screenshotIsAtMost960Wide() {
        assertEquals(960 to 540, FrameFallback.scaledSize(3840, 2160))
        assertEquals(960 to 1706, FrameFallback.scaledSize(2160, 3840))
        assertEquals(800 to 600, FrameFallback.scaledSize(800, 600))
        assertEquals(0 to 0, FrameFallback.scaledSize(0, 100))
    }

    // ---- legacy layouts are unchanged ---------------------------------------------------

    private fun layout(name: String): String {
        val candidates = listOf(File("src/main/res/layout/$name"), File("app/src/main/res/layout/$name"))
        return candidates.first { it.isFile }.readText()
    }

    @Test fun legacyLayoutsStayOnTextureView() {
        assertTrue(layout("activity_main.xml").contains("app:surface_type=\"texture_view\""))
        assertFalse(layout("activity_main.xml").contains("surface_view"))
        assertTrue(layout("zone_player.xml").contains("app:surface_type=\"texture_view\""))
        // The SurfaceView variants are separate files, inflated only in auto.
        assertTrue(layout("player_surface.xml").contains("app:surface_type=\"surface_view\""))
        assertTrue(layout("zone_player_surface.xml").contains("app:surface_type=\"surface_view\""))
    }
}
