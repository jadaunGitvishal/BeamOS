package com.remotedisplay.player.data

import android.content.ContextWrapper
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Ref 53: unfinished downloads, the space check before a download, and "Clear cache". */
class StorageLimitTest {
    @get:Rule val tmp = TemporaryFolder()

    private val dir by lazy { File(tmp.root, "content_cache").also { it.mkdirs() } }
    private val context = object : ContextWrapper(null) { override fun getFilesDir(): File = tmp.root }
    private var disk = 1000L

    // A disk of [disk] bytes holding only the cache; 100 bytes must stay free.
    private fun cache() = ContentCache(context, minFreeBytes = 100, usableSpace = { disk - ContentCache.usedBytes(context) })
    private fun put(name: String, bytes: Int, usedAt: Long = 1_000_000) = File(dir, name).run { writeBytes(ByteArray(bytes)); setLastModified(usedAt) }
    private fun names() = dir.list()!!.toSet()

    private val requests = CopyOnWriteArrayList<String>()
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val url = "http://127.0.0.1:${server.localPort}"
    private fun serve(reply: (String, Socket) -> Unit) {
        thread(isDaemon = true) {
            try {
                while (true) {
                    val s = server.accept()
                    thread(isDaemon = true) {
                        try {
                            s.use {
                                val r = it.getInputStream().bufferedReader()
                                val id = r.readLine().split("/")[3] // GET /api/content/<id>/file
                                while (!r.readLine().isNullOrEmpty()) { /* headers */ }
                                requests.add(id)
                                reply(id, it)
                            }
                        } catch (e: java.io.IOException) { /* the client stopped reading */ }
                    }
                }
            } catch (e: java.io.IOException) { /* closed */ }
        }
    }
    private fun Socket.headers(length: Int?) = getOutputStream().write(
        ("HTTP/1.1 200 OK\r\n" + (length?.let { "Content-Length: $it\r\n" } ?: "") + "Connection: close\r\n\r\n").toByteArray())
    private fun serveBytes(bytes: Int) = serve { _, s -> s.headers(bytes); s.getOutputStream().write(ByteArray(bytes)) }
    @After fun stop() = server.close()

    @Test fun leftoversOfInterruptedDownloadsAreRemoved_storedFilesAreNot() {
        put(".partial-a", 50); put(".src-gone", 5); put("b.mp4", 10); put(".src-b", 5)
        cache().removeLeftovers()
        assertEquals(setOf("b.mp4", ".src-b"), names())
    }

    @Test fun aRunningDownloadIsNeverTouched_alsoByANewPlayerScreen() {
        val half = CountDownLatch(1); val go = CountDownLatch(1)
        serve { _, s ->
            s.headers(200); s.getOutputStream().run { write(ByteArray(100)); flush() }
            half.countDown(); go.await(10, TimeUnit.SECONDS)
            s.getOutputStream().write(ByteArray(100))
        }
        var file: File? = null
        val download = thread { file = cache().downloadContent(url, "a", "a.mp4", "p1", 200) }
        assertTrue(half.await(10, TimeUnit.SECONDS))
        val deadline = System.nanoTime() + 10_000_000_000
        while (".partial-a" !in names() && System.nanoTime() < deadline) Thread.sleep(5)
        val other = cache()
        other.removeLeftovers()
        other.clearUnused()
        assertTrue(".partial-a" in names())
        go.countDown(); download.join(10_000)
        assertEquals(200L, file?.length())
        assertEquals(setOf("a.mp4", ".src-a"), names())
    }

    @Test fun unusedFilesMakeRoom_leastRecentlyUsedFirst() {
        disk = 1010 // with a little room for the .src record
        serveBytes(400)
        put("needed.mp4", 300, 1_000); put("older.mp4", 200, 2_000); put("newer.mp4", 200, 3_000)
        val c = cache().apply { protectedIds = setOf("needed", "fresh") } // 310 free, 500 wanted
        assertNotNull(c.downloadContent(url, "fresh", "fresh.mp4", "p", 400))
        assertEquals(setOf("needed.mp4", "newer.mp4", "fresh.mp4", ".src-fresh"), names())
    }

    @Test fun aFileThatDoesntFitIsNotDownloaded_nothingIsDeleted_andItIsReportedOnce() {
        serveBytes(900)
        put("needed.mp4", 300); put("unused.mp4", 100)
        val reports = ArrayList<String>()
        var online = false
        val c = cache().apply {
            protectedIds = setOf("needed", "big")
            onNoRoom = { name, need, free -> if (online) reports.add("$name $need $free"); online }
        }
        assertNull(c.downloadContent(url, "big", "big.mp4", "p", 900))
        assertTrue(c.isOutOfRoom("big"))
        online = true // the first report didn't get out
        repeat(3) { assertNull(c.downloadContent(url, "big", "big.mp4", "p", 900)) }
        assertEquals(listOf("big.mp4 900 600"), reports)
        assertEquals("the server isn't asked", 0, requests.size)
        assertEquals(setOf("needed.mp4", "unused.mp4"), names())

        disk = 2000 // room again: the next try downloads it
        assertNotNull(c.downloadContent(url, "big", "big.mp4", "p", 900))
        assertFalse(c.isOutOfRoom("big"))
    }

    @Test fun theSizeTheServerSendsCounts_andIsRememberedForTheNextTry() {
        serveBytes(950)
        val c = cache()
        repeat(3) { assertNull(c.downloadContent(url, "a", "a.mp4", "p")) } // the playlist has no size
        assertTrue(c.isOutOfRoom("a"))
        assertEquals(1, requests.size)
        assertEquals(emptySet<String>(), names())
    }

    @Test fun withoutAnySizeTheDownloadStopsAtTheLimit() {
        disk = 10L * 1024 * 1024
        serve { _, s -> s.headers(null); while (true) s.getOutputStream().write(ByteArray(64 * 1024)) }
        val c = cache()
        repeat(2) { assertNull(c.downloadContent(url, "a", "a.mp4", "p")) }
        assertTrue(c.isOutOfRoom("a"))
        assertEquals("not downloaded again to find out", 1, requests.size)
        assertEquals(emptySet<String>(), names())
    }

    @Test fun parallelDownloadsDontCountOnTheSameSpace() {
        val started = CountDownLatch(1); val go = CountDownLatch(1)
        serve { _, s ->
            s.headers(500); s.getOutputStream().run { write(ByteArray(10)); flush() }
            started.countDown(); go.await(10, TimeUnit.SECONDS)
            s.getOutputStream().write(ByteArray(490))
        }
        val c = cache()
        val first = thread { c.downloadContent(url, "a", "a.mp4", "p", 500) }
        assertTrue(started.await(10, TimeUnit.SECONDS))
        assertNull(c.downloadContent(url, "b", "b.mp4", "p", 500))
        assertTrue(c.isOutOfRoom("b"))
        go.countDown(); first.join(10_000)
        assertTrue(c.hasStoredCopy("a"))
    }

    // The default limits: unused files are deleted below 500 MB, needed files may go down to 200 MB.
    private val mb = 1024L * 1024
    private fun defaultCache(needed: Set<String>, minFree: Long = CacheEviction.DEFAULT_MIN_FREE_BYTES) =
        ContentCache(context, minFree, { disk - ContentCache.usedBytes(context) }).apply { protectedIds = needed }

    @Test fun aNeededFileDownloadsWith400MbFree_afterUnusedFilesAreDeleted() {
        serveBytes(1000)
        put("unused.mp4", 500); put("needed.mp4", 500)
        disk = 400 * mb
        assertNotNull(defaultCache(setOf("needed", "small")).downloadContent(url, "small", "small.mp4", "p", 1000))
        assertEquals(setOf("needed.mp4", "small.mp4", ".src-small"), names())
    }

    @Test fun aFileNoPlaylistNeedsStaysAbove500Mb() {
        disk = 400 * mb
        val c = defaultCache(emptySet())
        assertNull(c.downloadContent(url, "small", "small.mp4", "p", 1000))
        assertTrue(c.isOutOfRoom("small"))
        assertEquals(0, requests.size)
    }

    @Test fun a50MbFileIsRefusedWith210MbFree() {
        put("needed.mp4", 500); put("unused.mp4", 500)
        disk = 210 * mb
        val reports = ArrayList<String>()
        val c = defaultCache(setOf("needed", "big")).apply { onNoRoom = { name, _, _ -> reports.add(name) } }
        repeat(2) { assertNull(c.downloadContent(url, "big", "big.mp4", "p", 50 * mb)) }
        assertTrue(c.isOutOfRoom("big"))
        assertEquals(listOf("big.mp4"), reports)
        assertEquals(0, requests.size)
        assertEquals(setOf("needed.mp4", "unused.mp4"), names())
    }

    @Test fun aReplacedFileOnANearlyFullDisplay_theOldOnePlaysUntilTheNewOneFits() {
        serveBytes(3000)
        put("ad.jpg", 2000); File(dir, ".src-ad").writeText("old")
        val c = defaultCache(setOf("ad"))
        disk = 200 * mb + 4000 // 1997 above the limit, 3000 wanted
        assertNull(c.downloadContent(url, "ad", "ad.png", "new", 3000))
        assertEquals("the old file stays", 2000L, c.getStoredCopy("ad")?.length())
        assertEquals(0, requests.size)

        disk = 200 * mb + 6000 // fits next to the old file
        assertNotNull(c.downloadContent(url, "ad", "ad.png", "new", 3000))
        assertEquals(setOf("ad.png", ".src-ad"), names())
        assertEquals("new", File(dir, ".src-ad").readText())
    }

    @Test fun runningDownloadsCountForTheLowerLimitToo() {
        val started = CountDownLatch(1); val go = CountDownLatch(1)
        serve { _, s ->
            s.headers(5000); s.getOutputStream().run { write(ByteArray(10)); flush() }
            started.countDown(); go.await(10, TimeUnit.SECONDS)
            s.getOutputStream().write(ByteArray(4990))
        }
        disk = 200 * mb + 9000
        val c = defaultCache(setOf("a", "b"))
        val first = thread { c.downloadContent(url, "a", "a.mp4", "p", 5000) }
        assertTrue(started.await(10, TimeUnit.SECONDS))
        assertNull(c.downloadContent(url, "b", "b.mp4", "p", 5000))
        assertTrue(c.isOutOfRoom("b"))
        go.countDown(); first.join(10_000)
        assertTrue(c.hasStoredCopy("a"))
    }

    @Test fun anOverrideBelow200MbAppliesToBothLimits() {
        serveBytes(1000)
        disk = 100 * mb + 1500
        assertNotNull(defaultCache(setOf("a"), 100 * mb).downloadContent(url, "a", "a.mp4", "p", 1000))
        assertNull(defaultCache(setOf("a", "b"), 100 * mb).downloadContent(url, "b", "b.mp4", "p", 1000))
        disk = 100 * mb + 5000 // and for a file no playlist needs
        assertNotNull(defaultCache(setOf("a"), 100 * mb).downloadContent(url, "c", "c.mp4", "p", 1000))
    }

    @Test fun clearCacheKeepsWhatThePlaylistsNeed() {
        put("current.mp4", 10); put(".src-current", 5); put("kept.jpg", 10)
        put("unused.mp4", 30); put(".src-unused", 5); put(".partial-x", 7)
        val c = cache().apply { protectedIds = setOf("current", "kept") }
        assertEquals(37L, c.clearUnused())
        assertEquals(setOf("current.mp4", ".src-current", "kept.jpg"), names())
    }
}
