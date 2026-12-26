package com.remotedisplay.player.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Ref 38 (Android fix c): zone proof-of-play and zone change detection. */
class ZonePlaysTest {

    private class Log {
        val events = mutableListOf<String>()
        var n = 0
        val tracker = ZonePlayTracker(
            onStart = { p -> events += "start ${p.zoneId} ${p.name} ${p.sessionId} @${p.startedAtMs}" },
            onEnd = { p, at -> events += "end ${p.zoneId} ${p.name} ${p.sessionId} @$at" },
            newSessionId = { "s${++n}" }
        )
    }

    @Test fun eachItemIsOnePlay_previousClosedFirst() {
        val l = Log()
        l.tracker.start("L", "a", "a.mp4", 8, 0)
        l.tracker.start("L", "b", "b.mp4", 6, 8_000)
        assertEquals(listOf("start L a.mp4 s1 @0", "end L a.mp4 s1 @8000", "start L b.mp4 s2 @8000"), l.events)
    }

    @Test fun zonesAreIndependent_andEveryStartGetsExactlyOneEnd() {
        val l = Log()
        l.tracker.start("L", "a", "a.mp4", 8, 0)
        l.tracker.start("R", "img", "img.png", 10, 0)
        l.tracker.end("L", 5_000)
        l.tracker.end("L", 6_000)          // already closed: nothing
        l.tracker.endAll(9_000)
        assertEquals(listOf("start L a.mp4 s1 @0", "start R img.png s2 @0", "end L a.mp4 s1 @5000", "end R img.png s2 @9000"), l.events)
        val starts = l.events.count { it.startsWith("start") }
        val ends = l.events.count { it.startsWith("end") }
        assertEquals(starts, ends)
    }

    @Test fun loopOrLoneItemPeriod_restartsTheSameItem() {
        val l = Log()
        l.tracker.start("R", "img", "img.png", 10, 0)
        l.tracker.restart("R", 10_000)
        assertEquals("end R img.png s1 @10000", l.events[1])
        assertEquals("start R img.png s2 @10000", l.events[2])
        assertNull(l.tracker.restart("X", 1)) // nothing open in that zone
    }

    @Test fun widgetHasNoContentId() {
        val l = Log()
        assertNull(l.tracker.start("L", "", "Clock", 10, 0).contentId)
    }

    private fun sig(id: String = "a", muted: Boolean = false, dur: Int = 8, sched: String = "", zone: String = "L", file: String = "a.mp4") =
        ZoneSig.item(id, zone, "", dur, muted, sched, file, "")

    @Test fun signatureChangesWithMuteDurationOrderSchedulesZoneAndFile() {
        val base = sig()
        assertEquals(base, sig())
        assertNotEquals(base, sig(muted = true))
        assertNotEquals(base, sig(dur = 9))
        assertNotEquals(base, sig(sched = """[{"days":[1],"start":"09:00","end":"17:00"}]"""))
        assertNotEquals(base, sig(zone = "R"))
        assertNotEquals(base, sig(file = "a2.mp4")) // Replace file
    }

    @Test fun orderWithinAZoneCounts_notTheRawSortOrderNumber() {
        val a = sig("a"); val b = sig("b", file = "b.mp4")
        assertNotEquals(ZoneSig.zone(listOf(a, b)), ZoneSig.zone(listOf(b, a)))
        // Same items in the same order (sort_order renumbered elsewhere): same zone.
        assertEquals(ZoneSig.zone(listOf(a, b)), ZoneSig.zone(listOf(sig("a"), sig("b", file = "b.mp4"))))
    }
}
