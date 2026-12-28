package com.remotedisplay.player.player

import android.os.Handler
import android.os.Looper
import android.util.Log
import com.remotedisplay.player.util.DebugLog
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class PlaylistItem(
    val assignmentId: Int,
    val contentId: String,
    val filename: String,
    val mimeType: String,
    val filepath: String,
    val durationSec: Int,
    val fileSize: Long,
    val sortOrder: Int,
    val enabled: Boolean = true,
    val remoteUrl: String? = null,
    val muted: Boolean = false,
    val widgetId: String? = null,
    val widgetType: String? = null,
    val schedules: List<ScheduleEval.Block> = emptyList()
) {
    val isRemote: Boolean get() = !remoteUrl.isNullOrEmpty()
    // Widget assignments have a widget_id and no downloadable content file.
    val isWidget: Boolean get() = !widgetId.isNullOrEmpty()
    // Plays from a file downloaded to this display (widgets and remote URLs don't).
    val needsFile: Boolean get() = !isWidget && !isRemote

    companion object {
        /** The items of a payload's "assignments". */
        fun listOf(assignments: JSONArray): List<PlaylistItem> = (0 until assignments.length()).map { i ->
            val obj = assignments.getJSONObject(i)
            PlaylistItem(
                assignmentId = obj.optInt("id", 0),
                // Tolerant: widget assignments have no content_id (getString threw).
                contentId = if (obj.isNull("content_id")) "" else obj.optString("content_id", ""),
                filename = obj.optString("filename", "unknown"),
                mimeType = obj.optString("mime_type", "video/mp4"),
                filepath = obj.optString("filepath", ""),
                durationSec = obj.optInt("duration_sec", 10),
                fileSize = obj.optLong("file_size", 0),
                sortOrder = obj.optInt("sort_order", 0),
                enabled = obj.optInt("enabled", 1) == 1,
                remoteUrl = if (obj.isNull("remote_url")) null else obj.optString("remote_url", "").ifEmpty { null },
                muted = obj.optInt("muted", 0) == 1,
                widgetId = if (obj.isNull("widget_id")) null else obj.optString("widget_id", "").ifEmpty { null },
                widgetType = if (obj.isNull("widget_type")) null else obj.optString("widget_type", "").ifEmpty { null },
                schedules = parseSchedules(obj.optJSONArray("schedules"))
            )
        }

        private fun parseSchedules(arr: JSONArray?): List<ScheduleEval.Block> {
            if (arr == null) return emptyList()
            val out = ArrayList<ScheduleEval.Block>(arr.length())
            for (j in 0 until arr.length()) {
                val s = arr.getJSONObject(j)
                val d = s.getJSONArray("days")
                val days = HashSet<Int>(d.length())
                for (k in 0 until d.length()) days.add(d.getInt(k))
                out.add(
                    ScheduleEval.Block(
                        days = days,
                        start = s.getString("start"),
                        end = s.getString("end"),
                        startDate = if (s.isNull("start_date")) null else s.optString("start_date").ifEmpty { null },
                        endDate = if (s.isNull("end_date")) null else s.optString("end_date").ifEmpty { null }
                    )
                )
            }
            return out
        }
    }
}

/**
 * Ref 39: which item plays next, looking at [size] items after index `from`, wrapping round.
 * The first allowed item that is stored; if no allowed item is stored, the first allowed one
 * (the caller then downloads it); -1 if none is allowed.
 */
internal object ItemPick {
    fun next(from: Int, size: Int, allows: (Int) -> Boolean, stored: (Int) -> Boolean): Int {
        var waiting = -1
        for (i in 1..size) {
            val idx = (from + i) % size
            if (!allows(idx)) continue
            if (stored(idx)) return idx
            if (waiting < 0) waiting = idx
        }
        return waiting
    }
}

/**
 * Which index of a new playlist holds the item that is playing now, or -1 if it was
 * removed. Matches by content id, then by the playlist item's row id. The published
 * snapshot the server sends carries no row id (every item parses as 0), so 0 never
 * counts as a match: 0 == 0 used to "find" any playing item at index 0 of any new
 * playlist, which kept a live stream playing forever after another playlist was
 * assigned (and made a finishing video skip the new playlist's first item).
 */
internal object PlaylistMatch {
    fun keptIndex(currentContentId: String?, currentAssignmentId: Int?, items: List<PlaylistItem>): Int {
        if (!currentContentId.isNullOrEmpty()) {
            val i = items.indexOfFirst { it.contentId == currentContentId }
            if (i >= 0) return i
        }
        if (currentAssignmentId != null && currentAssignmentId > 0) {
            return items.indexOfFirst { it.assignmentId == currentAssignmentId }
        }
        return -1
    }
}

/** Ref 38 (PR D): "Replace file" keeps the content id and changes the file it points at. */
internal object FileReplace {
    fun key(filepath: String?, remoteUrl: String?): String = (filepath ?: "") + ">" + (remoteUrl ?: "")
    fun replaced(oldPath: String?, oldUrl: String?, newPath: String?, newUrl: String?): Boolean =
        key(oldPath, oldUrl) != key(newPath, newUrl)
}

class PlaylistController(
    private val onItemChanged: (PlaylistItem?) -> Unit,
    private val onPlaylistEmpty: () -> Unit,
    private val onRequestRefresh: (() -> Unit)? = null,
    private val onNothingScheduled: (() -> Unit)? = null,
    // Proof-of-play. Only fired when !wallFollower (video wall leader or non-walled), mirroring
    // the web player's playCurrentItem()/nextItem() emit gates in server/player/index.html —
    // followers would otherwise spam duplicate play_logs rows for the same item. sessionId ties
    // a play_start/play_end pair together (the offline-queue idempotency key server-side); the
    // ms timestamps let the server report the play's actual time even if this is sent much later
    // from an offline queue instead of "now".
    private val onPlayStart: ((PlaylistItem, sessionId: String, startedAtMs: Long) -> Unit)? = null,
    // A play is only logged once its item is really on screen (onItemShowing(): first video
    // frame drawn, image bitmap set, widget/YouTube loaded); an item that fails before it shows
    // logs nothing. completed is false when the play failed partway or was cut short.
    private val onPlayEnd: ((PlaylistItem, sessionId: String, startedAtMs: Long, endedAtMs: Long, completed: Boolean) -> Unit)? = null,
    // Fired when an item has failed to play MAX_CONSECUTIVE_FAILURES times in a row and
    // there is nothing else schedule-active to skip to. Falls back to onNothingScheduled/
    // onPlaylistEmpty if not supplied.
    private val onContentUnavailable: ((PlaylistItem) -> Unit)? = null,
    // Phase 2 Stage B: discrete device-side events for the server audit trail
    // (device:report-event). Only "playlist_resumed" so far — fired from
    // startIfNeeded() when playback had actually STOPPED/broken and is coming
    // back, NOT on routine next-item advancement (see next()) or the first cold
    // start. Side effect only: never awaited, failures swallowed by the caller.
    private val onReportEvent: ((eventType: String, message: String?) -> Unit)? = null,
    // Ref 38 (PR D): the file of the item on screen was replaced. The item keeps playing
    // its stored copy; the caller fetches the new file and calls restartCurrentItem().
    private val onCurrentFileChanged: ((PlaylistItem) -> Unit)? = null,
    // Ref 38 (rendering, auto only): why an item can't play on this device (its video
    // can't be decoded here), or null when it can. Such an item is skipped like one the
    // schedule excludes: never started, so never logged as played. null (legacy, the
    // default) = every item can play, exactly as before.
    private val unplayableReason: ((PlaylistItem) -> String?)? = null,
    // Ref 38: every schedule-active item is unplayable here. The caller shows a message;
    // this controller re-checks every NOTHING_PLAYABLE_RETRY_MS (never a fast loop).
    private val onNothingPlayable: (() -> Unit)? = null,
    // Ref 39: whether an item can start without a download. Items that can't are skipped
    // while another one can.
    private val isStored: (PlaylistItem) -> Boolean = { true }
) {
    companion object {
        private const val MAX_CONSECUTIVE_FAILURES = 3
        private const val RETRY_DELAY_MS = 2000L
        private const val NOTHING_PLAYABLE_RETRY_MS = 60_000L
    }

    private val items = mutableListOf<PlaylistItem>()
    private var currentIndex = -1
    private val handler = Handler(Looper.getMainLooper())
    private var advanceRunnable: Runnable? = null
    private var isRunning = false
    // Phase 2 Stage B: true once start() has run at least once. Distinguishes a
    // genuine resume (playback was stopped/broke, now coming back through
    // startIfNeeded()) from the first-ever cold start — only the former reports
    // "playlist_resumed".
    private var hasEverStarted = false
    // #74/#75: per-item scheduling state
    @Volatile private var effectiveTimezone: String? = null
    private var retryRunnable: Runnable? = null
    // Crash-loop guard: consecutive playback errors on the current item, keyed by
    // assignmentId. Reset when the item completes successfully (STATE_ENDED).
    private val consecutiveFailures = mutableMapOf<Int, Int>()

    // Video wall: followers don't self-advance — the leader's wall:sync drives the index.
    private var wallFollower = false
    // Wall-clock at which the current item started playing, for non-video sync position.
    private var itemStartedAt = 0L
    // Proof-of-play: id shared by the play_start/play_end pair for the current item.
    private var currentSessionId: String? = null
    // Proof-of-play: whether the current item's play_start was logged (it is on screen), and when.
    private var playShowing = false
    private var playStartedAt = 0L

    val isPlaying: Boolean get() = isRunning && currentIndex >= 0

    /** Video wall: true on followers (suppress auto-advance; leader drives the index). */
    fun setWallFollower(b: Boolean) { wallFollower = b }

    /** Current playlist index (-1 if nothing is playing). */
    fun getIndex(): Int = currentIndex

    /** Wall-clock ms when the current item started; used for non-video sync position. */
    fun itemStartedAtMs(): Long = itemStartedAt

    /** Jump to an absolute index (wraps); used by wall followers tracking the leader. */
    /** False if it stays on its item because the leader's one isn't stored here yet. */
    fun gotoIndex(idx: Int): Boolean {
        if (items.isEmpty()) return false
        val n = items.size
        val target = ((idx % n) + n) % n
        if (target == currentIndex) return true
        if (!isStored(items[target]) && currentItem?.let(isStored) == true) return false
        currentIndex = target
        playCurrentItem()
        return true
    }

    /**
     * Ref 39: the current item is waiting for its download. If another item that may play now
     * is stored, play that one instead.
     */
    fun leaveUnstoredItem() {
        if (!isRunning || wallFollower) return
        val item = currentItem ?: return
        if (isStored(item)) return
        val idx = nextActiveIndex(currentIndex)
        if (idx < 0 || !isStored(items[idx])) return
        endPlay(item, completed = false)
        currentIndex = idx
        playCurrentItem()
    }

    /** #74/#75: device-effective IANA timezone for per-item schedule evaluation. */
    fun setTimezone(tz: String?) { effectiveTimezone = tz }

    val currentItem: PlaylistItem?
        get() = if (currentIndex in items.indices) items[currentIndex] else null

    val currentContentId: String?
        get() = currentItem?.contentId

    /** Ref 38: the current playlist's items (display mode matching reads their formats). */
    fun snapshotItems(): List<PlaylistItem> = items.toList()

    fun updatePlaylist(assignmentsJson: JSONArray) {
        Log.i("PlaylistController", "Received JSONArray with ${assignmentsJson.length()} items")

        // Build new list
        val newItems = PlaylistItem.listOf(assignmentsJson)

        // Check if playlist actually changed (key on content OR widget id, since
        // widget items share an empty contentId).
        // #74/#75: a schedule edit changes playback even when content is identical, so
        // the change signature must include schedules (else updated blocks are dropped).
        // #129: include muted too, so a mute-only change (same content) re-renders with the
        // new flag instead of being de-duped (the real-time event handles the live toggle;
        // this makes a published mute persist across reloads).
        // Ref 38 (PR D): include the file too - "Replace file" keeps the content id but
        // names a new filepath, and that must count as a change.
        fun sig(it: PlaylistItem) = it.contentId + "|" + (it.widgetId ?: "") + "|" + (if (it.muted) "m" else "") + "|" +
            FileReplace.key(it.filepath, it.remoteUrl) + "|" +
            it.schedules.joinToString(";") { b ->
                b.days.sorted().joinToString(",") + "@" + b.start + "-" + b.end + ":" + (b.startDate ?: "") + "~" + (b.endDate ?: "")
            }
        val oldContentIds = items.map(::sig)
        val newContentIds = newItems.map(::sig)
        val playlistChanged = oldContentIds != newContentIds

        if (!playlistChanged && items.isNotEmpty()) {
            Log.i("PlaylistController", "Playlist unchanged (${items.size} items), not interrupting playback")
            return
        }

        Log.i("PlaylistController", "Playlist changed: ${items.size} -> ${newItems.size} items")

        // Remember what's currently playing. assignmentId (the playlist_items row id) is
        // kept alongside contentId as a fallback key - a mid-cycle refresh (next() requests
        // one on every advance) can race the item that was JUST switched to, and if that
        // item's content_id is ever unstable/mismatched between two reads of the same
        // playlist, matching by contentId alone wrongly looks like "item was removed" and
        // force-replays item 0 (bug: FloFoam never reaching ExoPlayer, always reverting to
        // Bata - see updatePlaylist below).
        val currentlyPlayingItem = currentItem
        val currentlyPlayingId = currentlyPlayingItem?.contentId
        val currentlyPlayingAssignmentId = currentlyPlayingItem?.assignmentId

        items.clear()
        items.addAll(newItems)

        if (items.isEmpty()) {
            closeCurrentPlay(currentlyPlayingItem)
            currentIndex = -1
            cancelAdvance()
            onPlaylistEmpty()
        } else if (isRunning) {
            // Try to keep playing the current item if it's still in the list
            if (currentlyPlayingItem != null) {
                // TEMP_DEBUG (FloFoam-never-loads bug): dump the raw comparison so we can
                // confirm whether a failed match below is due to a missing/empty/mismatched
                // content_id from the server, vs. a genuine removal. Remove once confirmed.
                DebugLog.i("PlaylistController", "TEMP_DEBUG matching currentlyPlaying: contentId='$currentlyPlayingId' " +
                    "assignmentId=$currentlyPlayingAssignmentId filename=${currentlyPlayingItem.filename} against newItems=[" +
                    newItems.joinToString { "{assignmentId=${it.assignmentId}, contentId='${it.contentId}', filename=${it.filename}}" } + "]")

                // content_id first, then the stable DB row id when the payload has one
                // (see PlaylistMatch: a 0 id is "unknown", never a match).
                val newIndex = PlaylistMatch.keptIndex(currentlyPlayingId, currentlyPlayingAssignmentId, items)
                if (newIndex >= 0 && items[newIndex].contentId != currentlyPlayingId) {
                    DebugLog.w("PlaylistController", "content_id match failed for ${currentlyPlayingItem.filename} " +
                        "(had contentId='$currentlyPlayingId'), recovered via assignmentId=$currentlyPlayingAssignmentId at index $newIndex")
                }

                if (newIndex >= 0) {
                    currentIndex = newIndex
                    val kept = items[newIndex]
                    if (FileReplace.replaced(currentlyPlayingItem.filepath, currentlyPlayingItem.remoteUrl, kept.filepath, kept.remoteUrl)) {
                        // Same item, new file ("Replace file"). Keep showing what is on screen
                        // until the new file is stored; the caller then restarts the item
                        // (a looping single video would otherwise repeat the old file forever).
                        Log.i("PlaylistController", "File of ${kept.filename} was replaced, playing on until the new file is stored")
                        onCurrentFileChanged?.invoke(kept)
                        return
                    }
                    // Current item still exists - don't interrupt, just update index
                    Log.i("PlaylistController", "Current item still in playlist at index $newIndex, not interrupting")
                    return
                }
            }
            // Current item matched neither content_id nor assignmentId - it was genuinely
            // removed (or nothing was playing). Close its play (else its play_logs row stays
            // open), then start from the first schedule-active item; idle if none are active.
            closeCurrentPlay(currentlyPlayingItem)
            val idx = firstActiveIndex()
            if (idx >= 0) { currentIndex = idx; playCurrentItem() } else showIdle()
        } else {
            currentIndex = 0
        }
    }

    fun start() {
        // Restarted while a play is on screen: that play is cut short.
        currentItem?.let { endPlay(it, completed = false) }
        isRunning = true
        hasEverStarted = true
        if (items.isEmpty()) { onPlaylistEmpty(); return }
        // #74/#75: begin on the first schedule-active item; idle if none.
        val idx = firstActiveIndex()
        if (idx < 0) { showIdle(); return }
        currentIndex = idx
        // TEMP_DEBUG (FloFoam-never-loads bug): start() is a second, unmatched entry
        // point into playCurrentItem() - it always jumps to firstActiveIndex() with no
        // "is this the same item already playing" check. Confirm whether it's firing
        // mid-cycle (racing next()'s advance) vs. only on genuine cold starts.
        DebugLog.i("PlaylistController", "TEMP_DEBUG start(): firstActiveIndex()=$idx -> ${items[idx].filename} (assignmentId=${items[idx].assignmentId})")
        playCurrentItem()
    }

    fun startIfNeeded() {
        if (items.isEmpty()) {
            Log.i("PlaylistController", "No items, nothing to start")
            onPlaylistEmpty()
            return
        }
        if (isRunning && currentIndex >= 0 && currentIndex < items.size) {
            // Already playing something valid - don't restart
            // TEMP_DEBUG (FloFoam-never-loads bug): was Log.i (invisible in remote debug
            // capture) - promoted to confirm this guard is actually holding on every
            // playlist-update delivery, not just most of them.
            DebugLog.i("PlaylistController", "TEMP_DEBUG startIfNeeded(): guard held, already playing ${items[currentIndex].filename} at index $currentIndex, not restarting")
            return
        }
        // TEMP_DEBUG (FloFoam-never-loads bug): guard did NOT hold - about to call
        // start(), which reverts to firstActiveIndex(). isRunning/currentIndex logged
        // here so we can see exactly which condition failed.
        DebugLog.i("PlaylistController", "TEMP_DEBUG startIfNeeded(): guard bypassed (isRunning=$isRunning, currentIndex=$currentIndex, items.size=${items.size}) -> calling start()")
        // Phase 2 Stage B: the "already playing" guard didn't hold and we've run
        // before — playback had stopped (multi-zone switch) or broke (stale
        // index / items changed) and is resuming now. Routine advancement goes
        // through next(), never here. Reporting is a side effect only.
        if (hasEverStarted) {
            try { onReportEvent?.invoke("playlist_resumed", null) } catch (_: Throwable) {}
        }
        start()
    }

    // Proof-of-play: end the open play of an item that is being replaced without next().
    private fun closeCurrentPlay(item: PlaylistItem?) {
        if (!isRunning || wallFollower || item == null) return
        endPlay(item, completed = false)
        currentSessionId = null
    }

    /**
     * The current item is on screen (first video frame drawn, image set, widget/YouTube
     * loaded): log its play_start now. Once per play; ignored on wall followers.
     */
    fun onItemShowing() {
        if (wallFollower || !isRunning || playShowing) return
        val item = currentItem ?: return
        val sessionId = currentSessionId ?: return
        playShowing = true
        playStartedAt = System.currentTimeMillis()
        onPlayStart?.invoke(item, sessionId, playStartedAt)
    }

    // Log the play_end of the current play, if its start was logged.
    private fun endPlay(item: PlaylistItem, completed: Boolean) {
        if (wallFollower || !playShowing) return
        playShowing = false
        onPlayEnd?.invoke(item, currentSessionId ?: UUID.randomUUID().toString(), playStartedAt, System.currentTimeMillis(), completed)
    }

    /** Close the current play and start the current item again (its new file is now stored). */
    fun restartCurrentItem() {
        if (!isRunning) return
        val item = currentItem ?: return
        Log.i("PlaylistController", "Restarting ${item.filename} with its new file")
        endPlay(item, completed = false)
        playCurrentItem()
    }

    fun stop() {
        // Close the play that was showing (e.g. a multi-zone layout takes over the
        // screen): without this its play_logs row stayed open (no end) forever.
        closeCurrentPlay(currentItem)
        isRunning = false
        cancelAdvance()
        cancelRetry()
    }

    fun next() {
        // Stopped (a multi-zone layout owns the screen): a late video end, error retry or
        // download callback must not start a hidden full-screen chain that logs plays.
        if (items.isEmpty() || !isRunning) return
        // Proof-of-play: report the item being left, before the index advances (it ran its
        // course; an item that never showed, e.g. an unloadable image, logs nothing).
        currentItem?.let { endPlay(it, completed = true) }
        // Request a playlist refresh between plays so new content gets picked up
        onRequestRefresh?.invoke()
        // #74/#75: advance to the next item the schedule allows now; idle if none.
        val idx = nextActiveIndex(currentIndex)
        if (idx < 0) { showIdle(); return }
        currentIndex = idx
        playCurrentItem()
    }

    /**
     * The current video turned out to be a live stream (RTSP, live HLS): it never ends,
     * so give way after the item's duration, counted from when the stream started
     * showing. Wall followers never self-advance.
     */
    fun onLiveStreamStarted() {
        // Stopped (zones took over): a stream that turns ready late must not re-arm the timer.
        if (wallFollower || !isRunning) return
        val item = currentItem ?: return
        if (!item.mimeType.startsWith("video/")) return
        currentItem?.let { consecutiveFailures.remove(it.assignmentId) }
        Log.i("PlaylistController", "Live stream ${item.filename}: moving on after ${item.durationSec}s")
        advanceRunnable?.let { handler.removeCallbacks(it) }
        advanceRunnable = Runnable { liveDurationElapsed() }
        handler.postDelayed(advanceRunnable!!, (item.durationSec * 1000L).coerceAtLeast(1000L))
    }

    // A live stream's duration is up. With another schedule-active item, advance as
    // usual. When the stream is the only one, keep it running (restarting would
    // reconnect and replay the intro) but close this play and open the next one, so
    // proof-of-play counts one play per duration like any other item.
    private fun liveDurationElapsed() {
        advanceRunnable = null
        val idx = nextActiveIndex(currentIndex)
        if (idx != currentIndex) { next(); return }
        val item = currentItem ?: return
        val now = System.currentTimeMillis()
        val wasShowing = playShowing
        endPlay(item, completed = true)
        onRequestRefresh?.invoke()
        itemStartedAt = now
        currentSessionId = UUID.randomUUID().toString()
        // The stream is still on screen: its next play starts now.
        if (wasShowing) onItemShowing()
        onLiveStreamStarted()
    }

    fun onVideoComplete() {
        // Called when a video finishes naturally. Wall followers don't self-advance —
        // they hold (and loop) the leader's item until a wall:sync changes the index.
        if (wallFollower || !isRunning) return
        currentItem?.let { consecutiveFailures.remove(it.assignmentId) }
        next()
    }

    /**
     * Called when ExoPlayer reports a decode/playback error for the current item
     * (MediaPlayerManager's onPlayerError). Previously this went straight through
     * onVideoComplete() -> next() -> playCurrentItem() with zero delay, so an
     * undecodable file would fail and restart in a tight loop (~1s per attempt, since
     * that's how long ExoPlayer takes to fail again), spamming play_logs with hundreds
     * of ~1s "completed" entries. Now: retry the same item after a fixed delay
     * (mirrors ZoneManager's single-item retry), and after MAX_CONSECUTIVE_FAILURES
     * give up on it - skip to the next schedule-active item, or show a
     * content-unavailable state if this is the only playable item.
     */
    fun onPlaybackError() {
        if (wallFollower || !isRunning) return
        val item = currentItem ?: return

        val failures = (consecutiveFailures[item.assignmentId] ?: 0) + 1
        consecutiveFailures[item.assignmentId] = failures

        // A play that failed partway is ended as not completed; one that failed before it
        // showed was never logged.
        endPlay(item, completed = false)

        cancelAdvance()
        cancelRetry()

        if (failures < MAX_CONSECUTIVE_FAILURES) {
            Log.w("PlaylistController", "Playback error on ${item.filename} ($failures/$MAX_CONSECUTIVE_FAILURES), retrying in ${RETRY_DELAY_MS}ms")
            retryRunnable = Runnable { if (isRunning) playCurrentItem() }
            handler.postDelayed(retryRunnable!!, RETRY_DELAY_MS)
            return
        }

        Log.e("PlaylistController", "Giving up on ${item.filename} after $failures consecutive playback errors")
        consecutiveFailures.remove(item.assignmentId)
        onRequestRefresh?.invoke()
        val idx = nextActiveIndex(currentIndex)
        if (idx < 0 || idx == currentIndex) {
            // Nothing else schedule-active to fall back to (or this was the only item) -
            // don't replay the broken item, show an error state instead.
            showContentUnavailable(item)
            return
        }
        currentIndex = idx
        playCurrentItem()
    }

    private fun playCurrentItem() {
        cancelAdvance()
        cancelRetry()
        val item = currentItem ?: return
        itemStartedAt = System.currentTimeMillis()
        currentSessionId = UUID.randomUUID().toString()
        // play_start waits for onItemShowing() (after the intro, once the item is on screen).
        playShowing = false
        Log.i("PlaylistController", "Playing: ${item.filename} (index $currentIndex)")
        onItemChanged(item)

        // For images and widgets, auto-advance after duration. For videos, wait
        // for the completion callback. Wall followers never auto-advance — the
        // leader's wall:sync index drives every switch.
        if (!wallFollower && (item.mimeType.startsWith("image/") || item.isWidget)) {
            scheduleAdvance(item.durationSec * 1000L)
        }
    }

    private fun scheduleAdvance(delayMs: Long) {
        cancelAdvance()
        advanceRunnable = Runnable { next() }
        // Clamp to a safe minimum: a 0/near-0 durationSec would otherwise re-trigger next()
        // in a tight loop.
        handler.postDelayed(advanceRunnable!!, delayMs.coerceAtLeast(1000L))
    }

    private fun cancelAdvance() {
        advanceRunnable?.let { handler.removeCallbacks(it) }
        advanceRunnable = null
    }

    private fun cancelRetry() {
        retryRunnable?.let { handler.removeCallbacks(it) }
        retryRunnable = null
    }

    // #74/#75 schedule helpers ---------------------------------------------------
    private fun scheduleAllows(item: PlaylistItem): Boolean =
        item.schedules.isEmpty() ||
            ScheduleEval.isItemActiveNow(item.schedules, System.currentTimeMillis(), effectiveTimezone)

    // Ref 38: schedule-active AND playable on this device (always playable in legacy).
    private fun allows(item: PlaylistItem): Boolean {
        if (!scheduleAllows(item)) return false
        val check = unplayableReason ?: return true
        val reason = try { check(item) } catch (t: Throwable) { null }
        return reason == null
    }

    private fun firstActiveIndex(): Int = nextActiveIndex(-1)

    private fun nextActiveIndex(from: Int): Int =
        ItemPick.next(from, items.size, { allows(items[it]) }, { isStored(items[it]) })

    // No item can start: "nothing playable" when some are schedule-active but none can
    // be decoded here (auto only), otherwise the usual nothing-scheduled idle.
    private fun showIdle() {
        val check = unplayableReason
        if (check != null && items.any { scheduleAllows(it) }) showNothingPlayable() else showNothingScheduled()
    }

    // Ref 38: show a message and re-check slowly. Never a black screen or a fast loop.
    private fun showNothingPlayable() {
        cancelAdvance()
        cancelRetry()
        Log.w("PlaylistController", "No item in the playlist can play on this device; re-checking in ${NOTHING_PLAYABLE_RETRY_MS / 1000}s")
        (onNothingPlayable ?: onNothingScheduled ?: onPlaylistEmpty)()
        retryRunnable = Runnable {
            if (isRunning && items.isNotEmpty()) {
                val idx = firstActiveIndex()
                if (idx >= 0) { currentIndex = idx; playCurrentItem() } else showIdle()
            }
        }
        handler.postDelayed(retryRunnable!!, NOTHING_PLAYABLE_RETRY_MS)
    }

    // Every item filtered out: show the idle screen and re-check shortly, since a
    // daypart may open. (Boundary re-evaluation otherwise happens on advance.)
    private fun showNothingScheduled() {
        cancelAdvance()
        (onNothingScheduled ?: onPlaylistEmpty)()
        cancelRetry()
        retryRunnable = Runnable {
            if (isRunning && items.isNotEmpty()) {
                val idx = firstActiveIndex()
                if (idx >= 0) { currentIndex = idx; playCurrentItem() } else showIdle()
            }
        }
        handler.postDelayed(retryRunnable!!, 30_000L)
    }

    // MAX_CONSECUTIVE_FAILURES exhausted with nothing else to skip to: show an error
    // state and recheck periodically (same cadence as showNothingScheduled) in case the
    // content gets fixed/replaced without the playlist signature changing.
    private fun showContentUnavailable(item: PlaylistItem) {
        cancelAdvance()
        cancelRetry()
        if (onContentUnavailable != null) onContentUnavailable.invoke(item) else (onNothingScheduled ?: onPlaylistEmpty)()
        retryRunnable = Runnable {
            if (isRunning && items.isNotEmpty()) {
                consecutiveFailures.remove(item.assignmentId)
                val idx = firstActiveIndex()
                if (idx >= 0) { currentIndex = idx; playCurrentItem() } else showIdle()
            }
        }
        handler.postDelayed(retryRunnable!!, 30_000L)
    }
}
