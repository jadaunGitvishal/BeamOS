package com.remotedisplay.player.data

import com.remotedisplay.player.player.FileReplace
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ref 38 (PR D): a replaced file (same content id, new filepath) must not be served from cache. */
class CacheValidityTest {

    @Test fun sameFilepathIsFresh() {
        assertTrue(CacheValidity.isFresh("content/a.mp4", 100, "content/a.mp4", 100))
    }

    @Test fun replacedFilepathIsStale() {
        assertFalse(CacheValidity.isFresh("content/a.mp4", 100, "content/b.mp4", 100))
    }

    @Test fun emptyCopyIsNeverFresh() {
        assertFalse(CacheValidity.isFresh("content/a.mp4", 0, "content/a.mp4", 0))
    }

    @Test fun callerWithoutFilepathKeepsOldBehaviour() {
        assertTrue(CacheValidity.isFresh("content/a.mp4", 100, null, 0))
        assertTrue(CacheValidity.isFresh(null, 100, "", 0))
    }

    @Test fun olderAppCopyAdoptedOnlyWhenSizeMatches() {
        assertTrue(CacheValidity.isFresh(null, 100, "content/a.mp4", 100))
        assertFalse(CacheValidity.isFresh(null, 100, "content/b.mp4", 250))
        // Size unknown: fetch again rather than guess.
        assertFalse(CacheValidity.isFresh(null, 100, "content/a.mp4", 0))
    }

    @Test fun fileReplaceDetectsPathOrUrlChange() {
        assertFalse(FileReplace.replaced("content/a.mp4", null, "content/a.mp4", null))
        assertTrue(FileReplace.replaced("content/a.mp4", null, "content/b.mp4", null))
        assertTrue(FileReplace.replaced("", "http://x/1.m3u8", "", "http://x/2.m3u8"))
    }
}
