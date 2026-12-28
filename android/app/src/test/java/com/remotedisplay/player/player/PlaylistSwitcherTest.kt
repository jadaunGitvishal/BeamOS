package com.remotedisplay.player.player

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ref 39: which payload is on screen while a new playlist downloads, also across a restart. */
class PlaylistSwitcherTest {
    private val stored = mutableSetOf<String>()
    private val outOfSchedule = mutableSetOf<String>()
    private var saved = "" to ""
    private var sw = create()

    private fun create() = PlaylistSwitcher(
        state = { p ->
            PayloadState.of(PlaylistItem.listOf(p.getJSONArray("assignments")),
                active = { it.contentId !in outOfSchedule }, stored = { !it.needsFile || it.contentId in stored }, decodable = { true })
        },
        save = { l, p -> saved = l to p }
    )
    private fun restart(): JSONObject? { sw = create(); return sw.restore(saved.first, saved.second) }

    private fun payload(name: String, vararg ids: String) = JSONObject()
        .put("name", name).put("orientation", "portrait").put("timezone", "Asia/Kolkata").put("fit_mode", "cover")
        .put("layout", JSONObject().put("id", "layout-$name").put("zones", JSONArray().put(JSONObject().put("id", "z1")).put(JSONObject().put("id", "z2"))))
        .put("wall_config", JSONObject.NULL)
        .put("assignments", JSONArray(ids.map { JSONObject().put("content_id", it).put("mime_type", "video/mp4").put("remote_url", JSONObject.NULL) }))
    private fun ids(p: JSONObject?) = PlaylistItem.listOf(p!!.getJSONArray("assignments")).map { it.contentId }
    private fun name(p: JSONObject?) = p?.getString("name")

    private fun holdAForB() {
        stored += "a1"
        sw.receive(payload("A", "a1", "a2"))
        assertEquals("A", name(sw.receive(payload("B", "b1", "b2"))))
        assertTrue(sw.isHolding)
    }

    @Test fun nothingStored_previousStays_untilOneItemIsReady() {
        holdAForB()
        assertNull(sw.recheck())
        stored += "b2"
        assertEquals("B", name(sw.recheck()))
        assertFalse(sw.isHolding)
        assertEquals("", saved.second)
    }

    @Test fun oneItemStored_switchesAtOnce() {
        stored += setOf("a1", "b2")
        sw.receive(payload("A", "a1"))
        assertEquals("B", name(sw.receive(payload("B", "b1", "b2"))))
    }

    @Test fun widgetsAndUrlsNeedNoDownload() {
        stored += "a1"
        sw.receive(payload("A", "a1"))
        val b = payload("B", "b1")
        b.getJSONArray("assignments").put(JSONObject().put("content_id", JSONObject.NULL).put("widget_id", "w"))
        assertEquals("B", name(sw.receive(b)))
    }

    @Test fun restartOffline_keepsPreviousWithItsWholePayload_thenSwitches() {
        holdAForB()
        val shown = restart()!!
        assertEquals("A", name(shown))
        assertEquals("layout-A", shown.getJSONObject("layout").getString("id"))
        assertEquals("portrait", shown.getString("orientation"))
        assertEquals("cover", shown.getString("fit_mode"))
        assertEquals("Asia/Kolkata", shown.getString("timezone"))
        assertTrue(sw.isHolding)
        stored += "b1"
        assertEquals("B", name(sw.recheck()))
        assertEquals("B", name(restart()))
    }

    @Test fun repeatedRefreshesAndANewerPlaylistKeepThePreviousOne() {
        holdAForB()
        assertEquals("A", name(sw.receive(payload("B", "b1", "b2"))))
        assertEquals("A", name(sw.receive(payload("C", "c1"))))
        stored += "b1"
        assertNull("B is no longer wanted", sw.recheck())
        stored += "c1"
        assertEquals("C", name(sw.recheck()))
    }

    @Test fun emptiedPlaylistAppliesAtOnce_alsoAfterARestart() {
        holdAForB()
        assertEquals("empty", name(sw.receive(payload("empty"))))
        assertFalse(sw.isHolding)
        assertEquals("empty", name(restart()))
    }

    @Test fun suspensionAppliesAtOnce_andIsNeverKeptInsteadOfANewerPlaylist() {
        holdAForB()
        val s = JSONObject().put("name", "S").put("suspended", true).put("assignments", JSONArray())
        assertEquals("S", name(sw.receive(s)))
        assertEquals("S", name(restart()))
        assertEquals("B", name(sw.receive(payload("B", "b1"))))
    }

    @Test fun deletedContentLeavesTheKeptPlaylistAtOnce() {
        stored += setOf("a1", "a2")
        sw.receive(payload("A", "a1", "a2"))
        sw.receive(payload("B", "b1"))
        assertEquals(listOf("a2"), ids(sw.removeContent("a1")))
        assertTrue(sw.isHolding)
        assertEquals(listOf("a2"), ids(restart()))
        // The last one goes too: the new playlist takes over although nothing is stored yet.
        assertEquals("B", name(sw.removeContent("a2")))
        assertFalse(sw.isHolding)
        assertNull(sw.removeContent("unknown"))
    }

    @Test fun deletionOfTheWholeNewPlaylist_blanksTheScreen() {
        holdAForB()
        sw.removeContent("b1")
        assertEquals(0, sw.removeContent("b2")!!.getJSONArray("assignments").length())
        assertFalse(sw.isHolding)
    }

    @Test fun previousThatCanNoLongerPlayIsNotKept() {
        holdAForB()
        outOfSchedule += "a1"
        assertEquals("B", name(sw.recheck()))
    }

    @Test fun nothingScheduledInTheNewPlaylist_appliesAtOnce() {
        stored += "a1"; outOfSchedule += "b1"
        sw.receive(payload("A", "a1"))
        assertEquals("B", name(sw.receive(payload("B", "b1"))))
    }

    @Test fun filesOfBothPlaylistsAreProtected() {
        holdAForB()
        assertEquals(setOf("a1", "a2", "b1", "b2"), sw.contentIds())
        assertEquals(setOf("a1", "a2"), sw.heldOnlyIds())
        restart()
        assertEquals(setOf("a1", "a2", "b1", "b2"), sw.contentIds())
        stored += "b1"; sw.recheck()
        assertEquals(setOf("b1", "b2"), sw.contentIds())
    }

    @Test fun corruptCacheNeverThrows() {
        stored += "a1"
        val good = payload("A", "a1").toString()
        val bad = listOf("", "{", "[]", "null", "{}", "{\"assignments\":5}", "{\"assignments\":[1]}",
            "{\"assignments\":[{\"schedules\":[{}]}]}", good.dropLast(20))
        for (l in bad) for (p in bad) assertNull("$l / $p", create().restore(l, p))
        for (b in bad) {
            assertEquals("A", name(create().restore(good, b)))
            assertEquals("A", name(create().restore(b, good)))
        }
    }

    @Test fun malformedLivePayloadIsNotSaved() {
        stored += "a1"
        sw.receive(payload("A", "a1"))
        val before = saved
        try { sw.receive(JSONObject("{\"name\":\"x\"}")); throw AssertionError("accepted") } catch (e: org.json.JSONException) { /* expected */ }
        assertEquals(before, saved)
        assertEquals("A", name(sw.showing))
    }
}
