package com.remotedisplay.player.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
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
            onEnd = { p, at, completed -> events += "end ${p.zoneId} ${p.name} ${p.sessionId} @$at" + (if (completed) "" else " incomplete") },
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

    @Test fun aPreparedItemIsOnlyLoggedOnceItShows() {
        val l = Log()
        val t = l.tracker.prepare("L", "a", "a.mp4", 8, 0)
        assertEquals(emptyList<String>(), l.events)          // not on screen yet: nothing logged
        l.tracker.showing("L", t, 1_500)                      // first frame drawn
        l.tracker.showing("L", t, 2_000)                      // later frames: ignored
        l.tracker.prepare("L", "b", "b.mp4", 6, 9_500)
        assertEquals(listOf("start L a.mp4 s1 @1500", "end L a.mp4 s1 @9500"), l.events)
    }

    @Test fun anItemThatFailsBeforeItShowsLogsNothing() {
        val l = Log()
        l.tracker.prepare("L", "bad", "bad.mp4", 8, 0)
        l.tracker.end("L", 1_000, completed = false)          // decoder error before the first frame
        l.tracker.prepare("L", "img", "broken.png", 10, 1_000) // image that never loads
        l.tracker.endAll(5_000, completed = false)
        assertEquals(emptyList<String>(), l.events)
    }

    @Test fun aPlayThatFailsPartwayIsNotCompleted() {
        val l = Log()
        val t = l.tracker.prepare("L", "a", "a.mp4", 30, 0)
        l.tracker.showing("L", t, 500)
        l.tracker.end("L", 12_000, completed = false)
        assertEquals(listOf("start L a.mp4 s1 @500", "end L a.mp4 s1 @12000 incomplete"), l.events)
    }

    @Test fun aLateLoadOfAReplacedItemIsIgnored() {
        val l = Log()
        val slow = l.tracker.prepare("L", "img", "slow.png", 10, 0)
        val next = l.tracker.prepare("L", "b", "b.mp4", 8, 10_000) // zone moved on before it loaded
        l.tracker.showing("L", slow, 11_000)                       // the slow image lands late
        assertNull(l.tracker.openPlay("L"))
        l.tracker.showing("L", next, 11_200)
        assertEquals(listOf("start L b.mp4 s1 @11200"), l.events)
    }

    @Test fun cutShortPreviousPlayIsNotCompleted() {
        val l = Log()
        l.tracker.start("L", "a", "a.mp4", 8, 0)
        l.tracker.prepare("L", "a", "a.mp4", 8, 3_000, prevCompleted = false) // new file stored, switched
        assertEquals("end L a.mp4 s1 @3000 incomplete", l.events[1])
    }

    @Test fun pendingCountsAsActive_soALoneItemTickKeepsWaiting() {
        val l = Log()
        l.tracker.prepare("R", "img", "slow.png", 10, 0)
        assertNull(l.tracker.restart("R", 10_000))            // nothing logged yet to restart
        assertTrue(l.tracker.active("R"))
        l.tracker.end("R", 11_000)
        assertFalse(l.tracker.active("R"))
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
