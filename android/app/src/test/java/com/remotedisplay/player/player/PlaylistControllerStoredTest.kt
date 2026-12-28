package com.remotedisplay.player.player

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ref 39: full screen skips items that aren't stored while others can play. */
class PlaylistControllerStoredTest {
    private val stored = mutableSetOf<String>()
    private val played = mutableListOf<String>()
    private var idle = 0
    private val c = PlaylistController(
        onItemChanged = { played += it!!.contentId },
        onPlaylistEmpty = { idle++ },
        isStored = { it.contentId in stored }
    )
    private fun items(vararg ids: String) = JSONArray(ids.map { JSONObject().put("content_id", it).put("mime_type", "video/mp4") })

    @Test fun startsOnTheFirstStoredItem_andSkipsTheOthers() {
        stored += setOf("b", "d")
        c.updatePlaylist(items("a", "b", "c", "d")); c.startIfNeeded()
        c.onVideoComplete(); c.onVideoComplete()
        assertEquals(listOf("b", "d", "b"), played)
        stored += "c"
        c.onVideoComplete()
        assertEquals("c", played.last())
    }

    @Test fun nothingStored_waitsForTheFirst_andLeavesItWhenAnotherIsReady() {
        c.updatePlaylist(items("a", "b", "c")); c.startIfNeeded()
        assertEquals(listOf("a"), played)
        c.leaveUnstoredItem()
        assertEquals(listOf("a"), played)
        stored += "c"
        c.leaveUnstoredItem()
        assertEquals(listOf("a", "c"), played)
        stored += "a"
        c.leaveUnstoredItem() // c is stored: stays
        assertEquals(listOf("a", "c"), played)
    }

    @Test fun removedAndEmptied() {
        stored += setOf("a", "b")
        c.updatePlaylist(items("a", "b")); c.startIfNeeded()
        c.updatePlaylist(items("b"))
        assertEquals(listOf("a", "b"), played)
        c.updatePlaylist(items())
        assertEquals(1, idle)
        assertFalse(c.isPlaying)
    }

    @Test fun wallFollowerStaysOnItsItemUntilTheLeadersIsStored() {
        stored += "a"
        c.setWallFollower(true)
        c.updatePlaylist(items("a", "b")); c.startIfNeeded()
        assertFalse(c.gotoIndex(1))
        assertEquals(0, c.getIndex())
        stored += "b"
        assertTrue(c.gotoIndex(1))
        assertEquals(listOf("a", "b"), played)
    }
}
