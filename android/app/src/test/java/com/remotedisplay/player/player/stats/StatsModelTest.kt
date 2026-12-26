package com.remotedisplay.player.player.stats

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ref 38 (PR 1): the pure measurement model behind the stats overlay and logs. */
class StatsModelTest {

    // ---- hardware / software classification ----

    @Test fun api29FlagsAreAuthoritative() {
        assertEquals(HwStatus.HARDWARE, DecoderClassifier.classify("c2.qti.hevc.decoder", 29, true, false))
        assertEquals(HwStatus.SOFTWARE, DecoderClassifier.classify("c2.android.hevc.decoder", 33, false, true))
        // Neither flag set (e.g. a vendor decoder that is not accelerated but not software-only).
        assertEquals(HwStatus.UNKNOWN, DecoderClassifier.classify("c2.vendor.x.decoder", 30, false, false))
    }

    @Test fun belowApi29_knownGoogleDecodersAreSoftware_restUnknown() {
        assertEquals(HwStatus.SOFTWARE, DecoderClassifier.classify("OMX.google.h264.decoder", 22, null, null))
        assertEquals(HwStatus.SOFTWARE, DecoderClassifier.classify("c2.android.avc.decoder", 28, null, null))
        assertEquals(HwStatus.SOFTWARE, DecoderClassifier.classify("libvpx", 24, null, null))
        // A vendor name below API 29 is never guessed: UNKNOWN (treated as hardware later).
        assertEquals(HwStatus.UNKNOWN, DecoderClassifier.classify("OMX.amlogic.hevc.decoder.awesome", 25, null, null))
        assertEquals(HwStatus.UNKNOWN, DecoderClassifier.classify("OMX.MTK.VIDEO.DECODER.HEVC", 28, null, null))
    }

    @Test fun api29WithoutFlagsFallsBackToNames() {
        assertEquals(HwStatus.SOFTWARE, DecoderClassifier.classify("c2.android.vp9.decoder", 30, null, null))
    }

    @Test fun unknownIsLabelledAsAssumedHardware() {
        assertEquals("HW?", DecoderClassifier.label(HwStatus.UNKNOWN))
        assertEquals("HW", DecoderClassifier.label(HwStatus.HARDWARE))
        assertEquals("SW", DecoderClassifier.label(HwStatus.SOFTWARE))
    }

    // ---- frame counts ----

    @Test fun resolveUsesNameOnlyUntilScanFinishes_thenScanResult() {
        // Before the background scan: name-only (a vendor name is unknown below API 29).
        assertEquals(HwStatus.UNKNOWN, DecoderClassifier.resolve("OMX.MTK.VIDEO.DECODER.HEVC", 28, null))
        assertEquals(HwStatus.SOFTWARE, DecoderClassifier.resolve("OMX.google.h264.decoder", 28, null))
        // After the scan: its answer wins.
        val scanned = mapOf("OMX.MTK.VIDEO.DECODER.HEVC" to HwStatus.HARDWARE)
        assertEquals(HwStatus.HARDWARE, DecoderClassifier.resolve("OMX.MTK.VIDEO.DECODER.HEVC", 28, scanned))
        // A decoder the scan didn't list still gets the name-only result.
        assertEquals(HwStatus.SOFTWARE, DecoderClassifier.resolve("c2.android.avc.decoder", 28, scanned))
    }

    @Test fun hwStatusForNeverProbes() {
        // onVideoDecoderInitialized runs on the main thread: hwStatusFor must not start
        // the MediaCodecList scan. (On the JVM a scan would also throw from the stubs.)
        assertNull(DecoderCapabilities.cachedOrNull())
        assertEquals(HwStatus.SOFTWARE, DecoderCapabilities.hwStatusFor("OMX.google.hevc.decoder"))
        assertEquals(HwStatus.UNKNOWN, DecoderCapabilities.hwStatusFor("OMX.qcom.video.decoder.hevc"))
        assertNull(DecoderCapabilities.cachedOrNull())
    }

    @Test fun dropPercentUsesDueFramesOnly() {
        // 1 dropped out of 1000 due = 0.1%; skipped frames are not "due".
        assertEquals(0.1, FrameCounts(999, 1, 500).dropPercent(), 1e-9)
        assertEquals(0.0, FrameCounts(0, 0, 0).dropPercent(), 0.0)
        assertEquals(100.0, FrameCounts(0, 5, 0).dropPercent(), 0.0)
    }

    @Test fun frameCountsSubtract() {
        assertEquals(FrameCounts(10, 1, 2), FrameCounts(110, 4, 7) - FrameCounts(100, 3, 5))
    }

    @Test fun observedFps() {
        assertEquals(60.0, observedFps(60, 1000), 1e-9)
        assertEquals(59.5, observedFps(119, 2000), 1e-9)
        assertEquals(0.0, observedFps(10, 0), 0.0)
        assertEquals(0.0, observedFps(-1, 1000), 0.0)
    }

    // ---- snapshot formatting ----

    private fun snap(fr: Float = 59.94f, w: Int = 3840, h: Int = 2160, screen: String = "portrait") = VideoSnapshot(
        label = "main", item = "h265_4k60.mp4", decoder = "c2.qti.hevc.decoder", hw = HwStatus.HARDWARE,
        mime = "video/hevc", codecs = "hvc1.1.6.L153.B0", width = w, height = h, frameRate = fr,
        surfaceWidth = 1080, surfaceHeight = 1920, counts = FrameCounts(3597, 3, 0), fps = 59.9,
        screen = screen, renderPath = "texture_view", support = "handled"
    )

    @Test fun summaryLineHasEveryField() {
        val line = snap().summaryLine("end")
        listOf(
            "VIDEO_STATS end", "player=main", "item=h265_4k60.mp4", "format=hevc 3840x2160@59.94",
            "codecs=hvc1.1.6.L153.B0", "decoder=c2.qti.hevc.decoder", "hw=HW", "support=handled", "surface=1080x1920",
            "rendered=3597", "dropped=3", "skipped=0", "drop%=0.083", "fps=59.90",
            "screen=portrait", "render=texture_view"
        ).forEach { assertTrue("missing '$it' in: $line", line.contains(it)) }
    }

    @Test fun unknownFormatValuesPrintAsQuestionMarks() {
        assertEquals("hevc ?x?@?", snap(fr = -1f, w = -1, h = -1).formatLabel())
    }

    @Test fun overlayLinesAreTwo() {
        val lines = snap().overlayLines()
        assertEquals(2, lines.size)
        assertTrue(lines[1].contains("dropped 3/3600"))
        assertTrue(!lines[0].contains("["))
        assertTrue(snap().copy(support = "exceeds").overlayLines()[0].endsWith(" [exceeds]"))
    }

    @Test fun formatSupportLabels() {
        assertEquals("handled", formatSupportLabel(4))
        assertEquals("exceeds", formatSupportLabel(3))
        assertEquals("unsupported-type", formatSupportLabel(0))
        assertEquals("code9", formatSupportLabel(9))
        // Pin the hardcoded codes to Media3's constants.
        assertEquals("handled", formatSupportLabel(androidx.media3.common.C.FORMAT_HANDLED))
        assertEquals("exceeds", formatSupportLabel(androidx.media3.common.C.FORMAT_EXCEEDS_CAPABILITIES))
        assertEquals("unsupported-drm", formatSupportLabel(androidx.media3.common.C.FORMAT_UNSUPPORTED_DRM))
        assertEquals("unsupported-subtype", formatSupportLabel(androidx.media3.common.C.FORMAT_UNSUPPORTED_SUBTYPE))
        assertEquals("unsupported-type", formatSupportLabel(androidx.media3.common.C.FORMAT_UNSUPPORTED_TYPE))
    }

    // ---- display ----

    @Test fun displayLineShowsOutputVsUi() {
        val d = DisplaySnapshot(
            current = DisplayModeInfo(2, 3840, 2160, 60f), uiWidth = 1920, uiHeight = 1080, refreshHz = 60f,
            realWidth = 1920, realHeight = 1080,
            supported = listOf(DisplayModeInfo(1, 1920, 1080, 60f), DisplayModeInfo(2, 3840, 2160, 60f)), sdkInt = 30
        )
        assertEquals("display 3840x2160@60.00 (ui 1920x1080) modes=[1920x1080@60.00 3840x2160@60.00]", d.line())
    }

    @Test fun displayBelowApi23UsesRealSize() {
        val d = DisplaySnapshot(null, 1280, 720, 59.94f, 1280, 720, emptyList(), 22)
        assertEquals("1280x720@59.94", d.outputLabel())
        assertTrue(d.line().endsWith("modes=n/a(api22)"))
    }

    // ---- capability report ----

    /** A fake decoder that supports up to maxW x maxH at up to maxFps (any size within). */
    private fun codec(
        name: String, mime: String, hw: HwStatus, maxW: Int, maxH: Int, maxFps: Double,
        ppMaxFps4k: Double? = null, instances: Int? = 4
    ) = CodecCaps(
        name = name, mime = mime, hw = hw, maxWidth = maxW, maxHeight = maxH, maxInstances = instances,
        performancePoints = ppMaxFps4k?.let { listOf("3840x2160@${it.toInt()}") },
        sizeAndRate = { w, h, fps -> w <= maxW && h <= maxH && fps <= maxFps },
        ppCovers = ppMaxFps4k?.let { lim -> { w: Int, h: Int, fps: Double -> w * h <= 3840 * 2160 && fps <= lim } },
        achievable = null
    )

    private val l2160p60 = CapabilityReport.LEVELS.first { it.key == "2160p60" }
    private val l2160p30 = CapabilityReport.LEVELS.first { it.key == "2160p30" }

    @Test fun verdictCombinesSizeRateAndPerformancePoints() {
        val c = codec("hw.hevc", "video/hevc", HwStatus.HARDWARE, 4096, 2304, 60.0, ppMaxFps4k = 30.0)
        assertEquals(Verdict.YES, CapabilityReport.verdict(c, l2160p30))
        assertEquals(Verdict.RATE_ONLY_PP_NO, CapabilityReport.verdict(c, l2160p60))
        val noPp = codec("hw.hevc", "video/hevc", HwStatus.HARDWARE, 4096, 2304, 60.0)
        assertEquals(Verdict.YES, CapabilityReport.verdict(noPp, l2160p60))
        val small = codec("hw.avc", "video/avc", HwStatus.HARDWARE, 1920, 1088, 60.0)
        assertEquals(Verdict.NO, CapabilityReport.verdict(small, l2160p30))
    }

    @Test fun throwingCapabilityCallsCountAsNo() {
        val c = CodecCaps("x", "video/avc", HwStatus.HARDWARE, 0, 0, null, null,
            sizeAndRate = { _, _, _ -> throw IllegalArgumentException("bad") }, ppCovers = null, achievable = null)
        assertEquals(Verdict.NO, CapabilityReport.verdict(c, l2160p30))
    }

    @Test fun portraitEncodedSizeIsCheckedSeparately() {
        // Supports 3840 wide but only 2160 tall: landscape 4K yes, portrait-encoded 2160x3840 no.
        val c = codec("hw.hevc", "video/hevc", HwStatus.HARDWARE, 3840, 2160, 60.0)
        val portrait = CapabilityReport.LEVELS.first { it.key == "portrait2160x3840p60" }
        assertEquals(Verdict.YES, CapabilityReport.verdict(c, l2160p60))
        assertEquals(Verdict.NO, CapabilityReport.verdict(c, portrait))
    }

    @Test fun bestPrefersHardwareAndUnknownOverSoftware() {
        val sw = codec("c2.android.hevc.decoder", "video/hevc", HwStatus.SOFTWARE, 4096, 2304, 60.0)
        val unknown = codec("OMX.vendor.hevc", "video/hevc", HwStatus.UNKNOWN, 4096, 2304, 60.0)
        val best = CapabilityReport.bestFor(listOf(sw, unknown), "video/hevc", l2160p60)!!
        assertEquals("OMX.vendor.hevc", best.first.name)
        assertEquals(Verdict.YES, best.second)
    }

    @Test fun bestFallsBackToSoftwareOnlyWhenHardwareCannot() {
        val hw = codec("hw.vp9", "video/x-vnd.on2.vp9", HwStatus.HARDWARE, 1920, 1080, 60.0)
        val sw = codec("c2.android.vp9.decoder", "video/x-vnd.on2.vp9", HwStatus.SOFTWARE, 4096, 2304, 60.0)
        val best = CapabilityReport.bestFor(listOf(hw, sw), "video/x-vnd.on2.vp9", l2160p60)!!
        assertEquals(HwStatus.SOFTWARE, best.first.hw)
        assertNull(CapabilityReport.bestFor(listOf(hw, sw), "video/av01", l2160p60))
    }

    @Test fun reportHasHeaderPerCodecLinesAndSummary() {
        val codecs = listOf(
            codec("hw.hevc", "video/hevc", HwStatus.HARDWARE, 4096, 2304, 60.0, ppMaxFps4k = 60.0, instances = 2),
            codec("OMX.google.h264.decoder", "video/avc", HwStatus.SOFTWARE, 2048, 2048, 60.0, instances = null)
        )
        val lines = CapabilityReport.build(codecs, 28)
        assertTrue(lines[0].startsWith("DECODER_CAPS sdk=28 decoders=2"))
        assertTrue(lines[0].contains("by name only"))
        assertTrue(lines.any { it.startsWith("DECODER hw.hevc video/hevc hw=HW max=4096x2304 instances=2 pp=[3840x2160@60]") })
        assertTrue(lines.any { it.startsWith("DECODER OMX.google.h264.decoder video/avc hw=SW") && it.contains("instances=n/a pp=n/a") })
        val hevc = lines.first { it.startsWith("DECODE_SUMMARY hevc") }
        assertTrue(hevc, hevc.contains("2160p60=yes(HW)"))
        val avc = lines.first { it.startsWith("DECODE_SUMMARY avc") }
        assertTrue(avc, avc.contains("2160p30=no(SW)") && avc.contains("1080p60=yes(SW)"))
        assertTrue(lines.any { it.startsWith("DECODE_SUMMARY av01") && it.contains("2160p60=none") })
    }

    @Test fun overlayLinesUseShortCodecNames() {
        val codecs = listOf(codec("hw.vp9", "video/x-vnd.on2.vp9", HwStatus.HARDWARE, 4096, 2304, 60.0))
        val line = CapabilityReport.overlayLines(codecs, listOf("2160p60")).single()
        assertEquals("2160p60 avc=none hevc=none vp9=yes(HW) av01=none", line)
    }

    // ---- which item a line belongs to ----

    @Test fun endLineUsesTheVideoThatEnded_notTheNextItem() {
        val l = ItemLabel()
        l.started("first.mp4", "first.mp4")
        assertEquals("first.mp4", l.forLine("first.mp4"))
        // setMediaItem(second) already swapped the player's current item when the
        // first video's renderer is disabled.
        assertEquals("first.mp4", l.ended("second.mp4"))
        l.started("second.mp4", "second.mp4")
        assertEquals("second.mp4", l.ended("third.jpg"))
    }

    @Test fun nameFallsBackToCurrentItem() {
        val l = ItemLabel()
        assertEquals("x.mp4", l.forLine("x.mp4")) // nothing started yet
        l.started(null, "a.mp4")
        assertEquals("a.mp4", l.ended("b.mp4"))
        assertEquals("b.mp4", l.forLine("b.mp4")) // after the end: current item again
        l.started(null, null)
        assertEquals("c.mp4", l.ended("c.mp4"))
    }
}
