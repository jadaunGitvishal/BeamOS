package com.remotedisplay.player.data

import android.content.Context
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Whether a cached copy is the file the playlist wants now. "Replace file" keeps the
 * content id but gives it a new server filepath, so the cache remembers, per content
 * id, the filepath its copy came from (a ".src-<id>" sidecar).
 */
object CacheValidity {
    /**
     * @param stored filepath recorded with the cached copy (null: cached by an older app)
     * @param length size of the cached copy in bytes
     * @param expected filepath the playlist names now (null/empty: caller doesn't know)
     * @param expectedSize file_size the playlist names now (<= 0: unknown)
     */
    fun isFresh(stored: String?, length: Long, expected: String?, expectedSize: Long): Boolean {
        if (length <= 0) return false
        if (expected.isNullOrEmpty()) return true
        if (stored != null) return stored == expected
        // Cached before filepaths were recorded: keep it only if it is the size the
        // playlist expects (then it is adopted as this filepath); otherwise fetch again.
        return expectedSize > 0 && length == expectedSize
    }
}

class ContentCache(
    private val context: Context,
    // Ref 39: free-space floor. When usableSpace drops below this, LRU cache entries are
    // evicted until back above it. Defaults to 500 MB; MainActivity can override it from
    // the "content_cache_min_free_mb" pref for field tuning.
    private val minFreeBytes: Long = CacheEviction.DEFAULT_MIN_FREE_BYTES,
    private val usableSpace: (File) -> Long = { it.usableSpace },
) {
    // Ref 53: a file that a playlist needs ([protectedIds]) may use the space down to this.
    private val neededMinFreeBytes = minOf(minFreeBytes, CacheEviction.NEEDED_MIN_FREE_BYTES)
    private fun limitFor(contentId: String) = if (contentId in protectedIds) neededMinFreeBytes else minFreeBytes

    companion object {
        private const val DIR = "content_cache"
        private const val PARTIAL = ".partial-"
        private const val SRC = ".src-"
        // While downloading a file of unknown size: how often the free space is checked.
        private const val CHECK_EVERY_BYTES = 4L * 1024 * 1024

        // Ref 53: shared by every instance, because downloads of a player screen that was
        // recreated go on while the new one starts. [lock] guards [running] and every deletion
        // that makes room; [running] is scratch file path -> size of the file being fetched
        // (0 = unknown), so parallel downloads don't count on the same free space.
        private val lock = Any()
        private val running = HashMap<String, Long>()

        // One lock per content file, so the proactive prefetch loop and the reactive "play now"
        // path never run two downloads of the SAME content at once (they used to race on the
        // scratch file - each FileOutputStream truncates it - so under a slow link neither ever
        // finished). Interned for the life of the process; the set is bounded by distinct
        // content ever fetched on this device (tens-hundreds), so it is not worth evicting.
        private val downloadLocks = ConcurrentHashMap<String, Any>()

        /** Bytes the stored content takes, downloads in progress included. */
        fun usedBytes(context: Context): Long = File(context.filesDir, DIR).listFiles()?.sumOf { it.length() } ?: 0L
    }

    // Ref 53: files that didn't fit. [need] is the size as far as it is known, [blocked] whether
    // the last try was refused for lack of space, [reported] whether the dashboard was told.
    private class NoRoom(val filepath: String?, var need: Long, var blocked: Boolean = false, var reported: Boolean = false)
    private class NoRoomException : java.io.IOException("not enough storage")
    private val noRoom = ConcurrentHashMap<String, NoRoom>()

    /**
     * Ref 53: called (on the download thread) when a file doesn't fit: filename, bytes needed,
     * bytes free. Returns whether the report went out; if not it is called again at the next
     * try. Once per file until it is stored.
     */
    @Volatile var onNoRoom: ((String, Long, Long) -> Boolean)? = null

    /** Whether the last download of [contentId] was refused because it doesn't fit. */
    fun isOutOfRoom(contentId: String): Boolean = noRoom[contentId]?.blocked == true

    /**
     * Ref 39: content ids that are never evicted, whoever asks for space: everything the
     * playlist on screen and the one being downloaded need. Set by MainActivity.
     */
    @Volatile var protectedIds: Set<String> = emptySet()

    private val cacheDir = File(context.filesDir, DIR).also { it.mkdirs() }

    private val client = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.MINUTES)
        .build()

    // Sidecar holding the server filepath a cached copy came from. Dot-prefixed and not
    // starting with the content id, so the startsWith(contentId) lookups never see it.
    private fun srcFile(contentId: String) = File(cacheDir, SRC + contentId)
    private fun storedSrc(contentId: String): String? =
        srcFile(contentId).takeIf { it.exists() }?.let { runCatching { it.readText() }.getOrNull() }

    /** The server filepath the stored copy of [contentId] came from (null if unknown). */
    fun storedFilepath(contentId: String): String? = storedSrc(contentId)

    /**
     * The cached copy of [contentId], or null if there is none - or, when [filepath] is
     * given, if the copy is of a different file than the playlist names now ("Replace
     * file": same content id, new filepath), so the caller fetches the new one.
     */
    fun getCachedFile(contentId: String, filepath: String? = null, fileSize: Long = 0): File? {
        // An empty contentId would make startsWith("") match every file in the cache
        // dir, silently handing back an unrelated (but real) cached file instead of
        // failing the lookup - e.g. two different playlist items would appear to play
        // the same content. Refuse the lookup outright instead.
        if (contentId.isEmpty()) return null
        val files = cacheDir.listFiles { _, name -> name.startsWith(contentId) }
        val file = files?.firstOrNull()?.takeIf { it.exists() && it.length() > 0 } ?: return null
        val stored = storedSrc(contentId)
        if (!CacheValidity.isFresh(stored, file.length(), filepath, fileSize)) {
            Log.i("ContentCache", "Cached copy of $contentId is not the current file (have ${stored ?: "unrecorded"}, want $filepath)")
            return null
        }
        // Adopt an older app's copy that passed the size check.
        if (stored == null && !filepath.isNullOrEmpty()) runCatching { srcFile(contentId).writeText(filepath) }
        // Ref 39: bump lastModified on every hit so eviction ordering is genuinely
        // least-recently-USED, not just least-recently-downloaded. Best-effort -
        // if the FS refuses the touch, we simply fall back to download-time order.
        file.setLastModified(System.currentTimeMillis())
        return file
    }

    /**
     * Any stored copy of [contentId], even one of an older file. Played while the new file
     * of a replaced item is still downloading (or can't be fetched), so the screen never
     * goes to "Downloading" or blank when there is something to show.
     */
    fun getStoredCopy(contentId: String): File? = getCachedFile(contentId)

    /** Whether any copy of [contentId] is stored. Unlike the lookups above it doesn't count as a use. */
    fun hasStoredCopy(contentId: String): Boolean =
        contentId.isNotEmpty() && cacheDir.listFiles { _, name -> name.startsWith(contentId) }?.any { it.length() > 0 } == true

    /** Whether the server no longer has this content; null if it couldn't be asked. Blocking. */
    fun isDeletedOnServer(serverUrl: String, contentId: String): Boolean? = try {
        client.newCall(Request.Builder().url("$serverUrl/api/content/$contentId/file").build()).execute().use { r ->
            when {
                // A 404 is also sent for a file missing on the server's disk: that isn't a deletion.
                r.code == 404 -> r.body?.string().orEmpty().contains("Content not found")
                r.code == 429 || r.code >= 500 -> null
                else -> false
            }
        }
    } catch (e: Exception) { null }

    /** Called (on the download thread) when a file has been fully stored: content id, filepath. */
    @Volatile var onStored: ((String, String?) -> Unit)? = null

    fun isContentCached(contentId: String, filepath: String? = null, fileSize: Long = 0): Boolean {
        return getCachedFile(contentId, filepath, fileSize) != null
    }

    fun downloadContent(serverUrl: String, contentId: String, filename: String, filepath: String? = null, fileSize: Long = 0): File? {
        // Serialize downloads of the same content (see downloadLocks). A caller that was
        // waiting behind another almost always finds the file already fetched.
        synchronized(downloadLocks.computeIfAbsent(File(cacheDir, contentId).path) { Any() }) {
            getCachedFile(contentId, filepath, fileSize)?.let { return it }
            return downloadContentLocked(serverUrl, contentId, filename, filepath, fileSize)
        }
    }

    private fun downloadContentLocked(serverUrl: String, contentId: String, filename: String, filepath: String?, fileSize: Long): File? {
        val ext = filename.substringAfterLast('.', "mp4")
        val finalFile = File(cacheDir, "${contentId}.${ext}")
        // Download into a scratch file in the SAME directory, then publish it with a single
        // atomic rename(2) once the transfer is verified-complete. The scratch name is
        // deliberately dot-prefixed and does NOT start with contentId, so the
        // startsWith(contentId) lookups in getCachedFile()/isContentCached()/deleteContent()
        // never see a half-written file. Before this, downloads wrote straight to finalFile:
        // a reader that hit the item mid-download got a truncated file, ExoPlayer played into
        // it and threw FileDataSourceException past the downloaded bytes, and PlaylistController
        // fell into a "Playback error, retry" loop instead of showing the clean
        // "Downloading <file>..." status (which only fires when getCachedFile() returns null).
        val partFile = File(cacheDir, PARTIAL + contentId)
        // Ref 53: what an earlier try learned about this same file, e.g. its size.
        val earlier = noRoom[contentId]?.takeIf { it.filepath == filepath }
        val size = if (fileSize > 0) fileSize else earlier?.need ?: 0L
        try {
            if (!reserve(partFile, contentId, size)) { refused(contentId, filename, filepath, size); return null }
            earlier?.blocked = false
            val url = "${serverUrl}/api/content/${contentId}/file"
            val request = Request.Builder().url(url).build()
            val response = client.newCall(request).execute()

            if (!response.isSuccessful) {
                Log.e("ContentCache", "Download failed: ${response.code}")
                response.close()
                return null
            }

            // Content-Length lets us detect a connection that drops mid-transfer -
            // without it, a truncated scratch file could still be renamed into place.
            val expectedLength = response.body?.contentLength()?.takeIf { it >= 0 }
            if (expectedLength != null && expectedLength > size && !reserve(partFile, contentId, expectedLength)) {
                response.close()
                refused(contentId, filename, filepath, expectedLength)
                return null
            }

            response.body?.byteStream()?.use { input ->
                FileOutputStream(partFile).use { output ->
                    if (expectedLength != null) input.copyTo(output)
                    else copyWhileRoom(input, output, partFile, contentId)
                }
            }

            // A null/empty body wrote nothing - treat as a failed fetch and leave any
            // existing cached copy of this content untouched.
            if (!partFile.exists()) {
                Log.e("ContentCache", "Download produced no data for $filename")
                return null
            }

            if (expectedLength != null && partFile.length() != expectedLength) {
                Log.e("ContentCache", "Download incomplete for $filename: got ${partFile.length()} of $expectedLength bytes")
                partFile.delete()
                return null
            }

            // The server sends the content's CURRENT file. If it was replaced again while
            // this was queued, these bytes are not [filepath]'s file: don't record them as
            // such (the next playlist names the newer file and fetches it).
            if (fileSize > 0 && partFile.length() != fileSize) {
                Log.w("ContentCache", "Download of $filename is ${partFile.length()} bytes, expected $fileSize: replaced again meanwhile, discarded")
                partFile.delete()
                return null
            }

            // Publish atomically. renameTo() within one directory is rename(2) - it either
            // fully replaces finalFile or does nothing, so getCachedFile() only ever sees a
            // whole, verified download. The delete+retry covers the (Linux: never) case of a
            // filesystem that refuses rename onto an existing target.
            if (!partFile.renameTo(finalFile)) {
                finalFile.delete()
                if (!partFile.renameTo(finalFile)) {
                    Log.e("ContentCache", "Failed to publish $filename (rename ${partFile.name})")
                    partFile.delete()
                    return null
                }
            }

            // A replacement may have another extension: drop any other copy of this
            // content (a player that still has it open keeps reading it until it closes).
            cacheDir.listFiles { _, name -> name.startsWith(contentId) && name != finalFile.name }?.forEach { it.delete() }
            // Record which server file this copy is ("Replace file" changes it).
            if (!filepath.isNullOrEmpty()) runCatching { srcFile(contentId).writeText(filepath) }
            else srcFile(contentId).delete()

            noRoom.remove(contentId)
            Log.i("ContentCache", "Stored $contentId (${filepath ?: "?"}, ${finalFile.length()} bytes)")
            // Ref 39: the cache just grew - reclaim space if we've dropped below the floor.
            // keepIds protects the file we just fetched from being the one evicted.
            enforceStorageLimit(keepIds = setOf(contentId))
            try { onStored?.invoke(contentId, filepath) } catch (t: Throwable) { Log.w("ContentCache", "onStored: ${t.message}") }
            return finalFile
        } catch (e: NoRoomException) {
            val got = partFile.length()
            partFile.delete()
            refused(contentId, filename, filepath, got + CHECK_EVERY_BYTES)
            return null
        } catch (e: Exception) {
            Log.e("ContentCache", "Download error: ${e.message}")
            // Interrupted / failed transfer: drop the scratch file so a retry starts clean
            // and the incomplete bytes don't sit against the Ref 39 free-space floor. There
            // is no resume logic that would reuse it.
            partFile.delete()
            return null
        } finally {
            synchronized(lock) { running.remove(partFile.path) }
        }
    }

    // For a server that doesn't send the size: stop at the free-space limit.
    private fun copyWhileRoom(input: InputStream, output: OutputStream, partFile: File, contentId: String) {
        val buffer = ByteArray(64 * 1024)
        var sinceCheck = 0L
        while (true) {
            val n = input.read(buffer)
            if (n < 0) return
            output.write(buffer, 0, n)
            sinceCheck += n
            if (sinceCheck < CHECK_EVERY_BYTES) continue
            sinceCheck = 0
            if (!reserve(partFile, contentId, 0)) throw NoRoomException()
        }
    }

    // Ref 53: register the download of [size] bytes (0 = unknown) into [partFile] if it fits
    // above its free-space limit ([limitFor]), next to what the other running downloads still have to write.
    private fun reserve(partFile: File, contentId: String, size: Long): Boolean = synchronized(lock) {
        val others = running.entries
            .filter { it.key != partFile.path && File(it.key).parentFile == cacheDir }
            .sumOf { (path, total) -> (total - File(path).length()).coerceAtLeast(0) }
        val fits = makeRoom(others + (size - partFile.length()).coerceAtLeast(0), contentId)
        if (fits) running[partFile.path] = size
        fits
    }

    // Free unused files until [need] bytes for [contentId] fit above [minFreeBytes]. If they
    // don't, its own limit decides. Nothing is deleted when even deleting every unused file
    // wouldn't be enough for that: the files may be wanted again.
    private fun makeRoom(need: Long, contentId: String): Boolean {
        fun above(limit: Long) = if (need > Long.MAX_VALUE - limit) Long.MAX_VALUE else limit + need
        val target = above(minFreeBytes)
        val required = above(limitFor(contentId))
        if (freeBytes() >= target) return true
        removeLeftovers()
        val free = freeBytes()
        val keep = protectedIds + contentId
        val unused = storedEntries().filter { it.contentId !in keep }
        if (free + unused.sumOf { it.sizeBytes } < required) return false
        CacheEviction.plan(unused, free, target).forEach { deleteStored(it) }
        return freeBytes() >= required
    }

    private fun refused(contentId: String, filename: String, filepath: String?, need: Long) {
        val entry = noRoom[contentId]?.takeIf { it.filepath == filepath } ?: NoRoom(filepath, need).also { noRoom[contentId] = it }
        entry.need = need
        entry.blocked = true
        val free = freeBytes()
        Log.w("ContentCache", "Not enough storage for $filename: needs ${mb(need)}MB, ${mb(free)}MB free, ${mb(limitFor(contentId))}MB kept free")
        if (entry.reported) return
        entry.reported = try { onNoRoom?.invoke(filename, need, free) == true } catch (t: Throwable) { false }
    }

    /**
     * Ref 53: delete what interrupted downloads left behind: scratch files, and the records of
     * content that isn't stored. Files of a running download are left alone. Returns the bytes freed.
     */
    fun removeLeftovers(): Long = synchronized(lock) {
        val names = cacheDir.list() ?: return 0L
        val stored = names.filter { !it.startsWith(".") }
        fun isRunning(contentId: String) = running.containsKey(File(cacheDir, PARTIAL + contentId).path)
        var freed = 0L
        for (name in names) {
            val leftover = when {
                name.startsWith(PARTIAL) -> !isRunning(name.removePrefix(PARTIAL))
                name.startsWith(SRC) -> name.removePrefix(SRC).let { id -> !isRunning(id) && stored.none { it.startsWith(id) } }
                else -> false
            }
            if (!leftover) continue
            val file = File(cacheDir, name)
            val bytes = file.length()
            if (file.delete()) freed += bytes
        }
        if (freed > 0) Log.i("ContentCache", "Removed ${mb(freed)}MB left by interrupted downloads")
        freed
    }

    /**
     * Ref 53: "Clear cache" from the dashboard. Deletes every stored file that neither the
     * current nor the kept playlist needs ([protectedIds]). Returns the bytes freed.
     */
    fun clearUnused(): Long = synchronized(lock) {
        var freed = removeLeftovers()
        for (e in storedEntries()) {
            // Read again for each file: a new playlist may arrive meanwhile.
            if (e.contentId in protectedIds) continue
            deleteStored(e.contentId)
            freed += e.sizeBytes
        }
        Log.i("ContentCache", "Cleared ${mb(freed)}MB of unused content")
        freed
    }

    private fun storedEntries(): List<CacheEviction.Entry> =
        cacheDir.listFiles()?.filter { it.isFile && !it.name.startsWith(".") }
            ?.map { CacheEviction.Entry(it.nameWithoutExtension, it.length(), it.lastModified()) } ?: emptyList()

    // Unlike [deleteContent] this leaves a running download of the content alone.
    private fun deleteStored(contentId: String) {
        if (contentId.isEmpty()) return
        cacheDir.listFiles { _, name -> name.startsWith(contentId) || name == SRC + contentId }?.forEach { it.delete() }
    }

    fun deleteContent(contentId: String) {
        noRoom.remove(contentId)
        cacheDir.listFiles { _, name -> name.startsWith(contentId) || name == PARTIAL + contentId || name == SRC + contentId }
            ?.forEach { it.delete() }
        Log.i("ContentCache", "Deleted cached content: $contentId")
    }

    fun clearAll() {
        cacheDir.listFiles()?.forEach { it.delete() }
    }

    /** Bytes free on the filesystem that holds the cache dir. */
    fun freeBytes(): Long = usableSpace(cacheDir)

    /**
     * Ref 39: storage/cache auto-clearing.
     *
     * If free storage has dropped below [minFreeBytes], delete cached content files in
     * least-recently-used order (via [deleteStored]) until free space is back above the
     * threshold, or nothing evictable is left. A no-op when there's headroom, so it's
     * cheap to call after every download and on every playlist sync.
     *
     * @param keepIds content ids that must not be evicted (the item currently downloading),
     *   in addition to [protectedIds].
     * @return number of cache entries purged.
     */
    fun enforceStorageLimit(keepIds: Set<String> = emptySet()): Int = synchronized(lock) {
        val free = freeBytes()
        if (free >= minFreeBytes) return 0

        // Finished files only: downloads in progress and their records are never evicted.
        val entries = storedEntries()
        val victims = CacheEviction.plan(
            entries,
            currentFreeBytes = free,
            minFreeBytes = minFreeBytes,
            keepIds = keepIds + protectedIds,
        )
        if (victims.isEmpty()) {
            Log.w("ContentCache", "Low storage (${mb(free)}MB free < ${mb(minFreeBytes)}MB) but no evictable cache entries")
            return 0
        }

        Log.w(
            "ContentCache",
            "Low storage: ${mb(free)}MB free < ${mb(minFreeBytes)}MB threshold — purging ${victims.size} LRU cache entr${if (victims.size == 1) "y" else "ies"}",
        )
        val sizeById = entries.associateBy({ it.contentId }, { it.sizeBytes })
        for (id in victims) {
            val kb = (sizeById[id] ?: 0L) / 1024
            deleteStored(id)
            Log.i("ContentCache", "Purged LRU cache entry: $id (~${kb}KB reclaimed)")
        }

        val after = freeBytes()
        if (after < minFreeBytes) {
            Log.w("ContentCache", "Storage still below threshold after purging ${victims.size}: ${mb(after)}MB free")
        } else {
            Log.i("ContentCache", "Storage recovered: ${mb(after)}MB free after purging ${victims.size} cache entr${if (victims.size == 1) "y" else "ies"}")
        }
        return victims.size
    }

    private fun mb(bytes: Long): Long = bytes / (1024 * 1024)
}
