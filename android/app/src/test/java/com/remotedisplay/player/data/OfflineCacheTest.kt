package com.remotedisplay.player.data

import android.content.ContextWrapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket

/** Ref 39: files of the playlist on screen survive cache cleanup; restores can't crash-loop. */
class OfflineCacheTest {
    @get:Rule val tmp = TemporaryFolder()

    // A free-space floor no disk reaches: every cleanup evicts whatever it may.
    private fun cache() = ContentCache(object : ContextWrapper(null) {
        override fun getFilesDir(): File = tmp.root
    }, minFreeBytes = Long.MAX_VALUE)

    private fun put(name: String, bytes: Int = 4) = File(tmp.root, "content_cache").also { it.mkdirs() }.resolve(name).writeBytes(ByteArray(bytes))

    @Test fun protectedContentIsNeverEvicted_evenByADownloadOfAnotherFile() {
        val c = cache()
        listOf("old.mp4", "new.mp4", "unused.mp4").forEach { put(it) }
        c.protectedIds = setOf("old", "new")
        c.enforceStorageLimit(keepIds = setOf("downloading")) // what a finished download calls
        assertTrue(c.hasStoredCopy("old"))
        assertTrue(c.hasStoredCopy("new"))
        assertFalse(c.hasStoredCopy("unused"))
    }

    @Test fun hasStoredCopy_ignoresPartialAndEmptyFiles() {
        val c = cache()
        put(".partial-x"); put("y.mp4", 0)
        assertFalse(c.hasStoredCopy("x"))
        assertFalse(c.hasStoredCopy("y"))
        assertFalse(c.hasStoredCopy(""))
    }

    @Test fun deletedOnServer_onlyWhenTheServerSaysTheContentIsGone() {
        val replies = mapOf(
            "gone" to (404 to "{\"error\":\"Content not found\"}"),
            "nofile" to (404 to "{\"error\":\"Not Found\"}"),
            "unassigned" to (403 to "{}"),
            "there" to (200 to "data"),
            "busy" to (429 to "{}")
        )
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val serving = Thread {
            try {
                while (true) server.accept().use { s ->
                    val r = s.getInputStream().bufferedReader()
                    val id = r.readLine().split("/")[3] // GET /api/content/<id>/file
                    while (!r.readLine().isNullOrEmpty()) { /* headers */ }
                    val (code, body) = replies.getValue(id)
                    s.getOutputStream().write("HTTP/1.1 $code X\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray())
                }
            } catch (e: java.io.IOException) { /* closed */ }
        }.apply { isDaemon = true; start() }
        val url = "http://127.0.0.1:${server.localPort}"
        try {
            val c = cache()
            assertEquals(true, c.isDeletedOnServer(url, "gone"))
            for (id in listOf("nofile", "unassigned", "there")) assertEquals(id, false, c.isDeletedOnServer(url, id))
            assertNull(c.isDeletedOnServer(url, "busy"))
        } finally { server.close() }
        // On Linux a closed listener can still take one connection while a thread waits in
        // accept(): the server is only gone once that thread has ended.
        serving.join(10_000)
        assertFalse("test server stopped", serving.isAlive)
        assertNull("offline: unknown", cache().isDeletedOnServer(url, "gone"))
    }

    @Test fun aRestoreThatKeepsCrashingIsSkipped() {
        var saved = 0
        fun launch() = RestoreGuard({ saved }, { saved = it })
        repeat(RestoreGuard.MAX_ATTEMPTS) { assertTrue(launch().begin()) } // crashes each time
        assertFalse("comes up without the cache", launch().begin())
        assertTrue("the next launch tries it again", launch().begin())
    }

    @Test fun normalLaunchesAlwaysRestore() {
        var saved = 0
        repeat(10) { RestoreGuard({ saved }, { saved = it }).let { g -> assertTrue(g.begin()); g.survived() } }
    }
}
