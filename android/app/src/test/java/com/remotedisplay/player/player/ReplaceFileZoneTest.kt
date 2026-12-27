package com.remotedisplay.player.player

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/** Ref 38 (PR D): zones keep the old copy until the new file is stored, never blank. */
class ReplaceFileZoneTest {
    private val cur = File("new.mp4")
    private val old = File("old.mp4")

    @Test fun currentFileWins() {
        assertEquals(cur to ZoneSource.Kind.STORED, ZoneSource.pick(cur, old))
    }

    @Test fun oldCopyBeforeStreaming() {
        assertEquals(old to ZoneSource.Kind.OLD_COPY, ZoneSource.pick(null, old))
    }

    @Test fun streamOnlyWithNoCopyAtAll() {
        assertEquals(null to ZoneSource.Kind.STREAM, ZoneSource.pick(null, null))
    }
}
