package com.remotedisplay.player.player

import androidx.media3.common.C
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ref 38 (Android fix b): live streams and newly assigned playlists. */
class LiveStreamPlaylistTest {

    private fun item(contentId: String, assignmentId: Int = 0, name: String = contentId) =
        PlaylistItem(assignmentId, contentId, name, "video/mp4", "", 10, 0, 0)

    @Test fun newPlaylistWithoutTheCurrentItem_isNotKept() {
        // The published snapshot has no row ids: every item parses with assignmentId 0.
        val newList = listOf(item("b"), item("img"))
        assertEquals(-1, PlaylistMatch.keptIndex("rtsp", 0, newList))
    }

    @Test fun currentItemStillInNewPlaylist_isKeptAtItsNewIndex() {
        val newList = listOf(item("b"), item("rtsp"), item("img"))
        assertEquals(1, PlaylistMatch.keptIndex("rtsp", 0, newList))
    }

    @Test fun realRowIdStillRecoversAMismatchedContentId() {
        val newList = listOf(item("b", 11), item("x", 42))
        assertEquals(1, PlaylistMatch.keptIndex("a", 42, newList))
        assertEquals(-1, PlaylistMatch.keptIndex("a", 7, newList))
        assertEquals(-1, PlaylistMatch.keptIndex(null, null, newList))
        assertEquals(-1, PlaylistMatch.keptIndex("", 0, listOf(item("", 0))))
    }

    @Test fun liveMeansLiveOrNoKnownDuration() {
        assertTrue(LiveStream.isLive(true, 30_000))
        assertTrue(LiveStream.isLive(false, C.TIME_UNSET))
        assertFalse(LiveStream.isLive(false, 30_000)) // a VOD file or VOD HLS plays to its end
    }
}
