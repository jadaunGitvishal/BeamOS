package com.remotedisplay.player.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ref 46: when the image on screen is loaded again. Sizes are plain numbers here. */
class ReloadPlannerTest {
    private val p = ReloadPlanner<Int> { a, b -> b > a }

    @Test fun onlyAGrowingAreaReloads() {
        p.shown(100)
        assertNull(p.next())
        p.wanted(80); assertNull(p.next())
        p.wanted(100); assertNull(p.next())
        p.wanted(200)
        assertEquals(200, p.next()!!.first)
    }

    @Test fun changesInARowAreOneLoadAndOnlyOneRuns() {
        p.shown(100)
        p.wanted(200); p.wanted(300)
        val (size, token) = p.next()!!
        assertEquals(300, size)
        p.wanted(400)
        assertNull("one at a time", p.next())
        assertTrue(p.finished(size, token))
        assertEquals("the size asked for meanwhile", 400, p.next()!!.first)
    }

    @Test fun aFailedSizeIsNotTriedAgain() {
        p.shown(100)
        p.wanted(200)
        val (size, token) = p.next()!!
        p.finished(size, token)
        p.wanted(200) // the next payload, a minute later
        assertNull(p.next())
    }

    @Test fun aLoadForAnEarlierImageIsDropped() {
        p.shown(100)
        p.wanted(200)
        val (size, token) = p.next()!!
        p.shown(50) // the next item
        p.wanted(200)
        assertFalse(p.finished(size, token))
        assertEquals("the new image still needs it", 200, p.next()!!.first)
    }

    @Test fun nothingWithoutAnImage() {
        p.wanted(200); assertNull(p.next())
        p.shown(100); p.wanted(200); p.shown(null)
        assertNull(p.next())
    }
}
