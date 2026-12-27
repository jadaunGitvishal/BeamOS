package com.remotedisplay.player.player

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

data class Zone(
    val id: String,
    val name: String,
    val xPercent: Float,
    val yPercent: Float,
    val widthPercent: Float,
    val heightPercent: Float,
    val zIndex: Int,
    val zoneType: String,
    val fitMode: String
)

/**
 * What a zone shows, as one string per assignment: when it differs, the zone restarts;
 * when it is the same, the zone keeps playing where it is. Covers the item, its zone,
 * duration, mute, schedules and the file/URL behind it. Order is the order of the
 * strings (items sorted by sort_order), not the raw sort_order number: a reorder
 * elsewhere in the playlist renumbers every item without changing this zone.
 */
object ZoneSig {
    fun item(
        contentId: String, zoneId: String, widgetId: String, durationSec: Int,
        muted: Boolean, schedules: String, filepath: String, remoteUrl: String
    ): String = listOf(contentId, zoneId, widgetId, durationSec.toString(),
        if (muted) "m" else "", schedules, filepath, remoteUrl).joinToString("\u001F")

    /** Items of one zone (already in play order). */
    fun zone(items: List<String>): String = items.joinToString("\n")

    /** The whole multi-zone assignment set: per zone, in play order. */
    fun all(assignments: JSONArray): String =
        (0 until assignments.length()).map { assignments.getJSONObject(it) }
            .sortedWith(compareBy({ if (it.isNull("zone_id")) "" else it.optString("zone_id", "") }, { it.optInt("sort_order", 0) }))
            .joinToString("|") { of(it) }

    /** Like [of] without the file: equal shapes + different sigs = only a file was replaced. */
    fun shapeOf(a: JSONObject): String = of(a, withFile = false)

    fun of(a: JSONObject, withFile: Boolean = true): String = item(
        contentId = if (a.isNull("content_id")) "" else a.optString("content_id", ""),
        zoneId = if (a.isNull("zone_id")) "" else a.optString("zone_id", ""),
        widgetId = if (a.isNull("widget_id")) "" else a.optString("widget_id", ""),
        durationSec = a.optInt("duration_sec", 10),
        muted = a.optInt("muted", 0) == 1,
        schedules = a.optJSONArray("schedules")?.toString() ?: "",
        filepath = if (!withFile || a.isNull("filepath")) "" else a.optString("filepath", ""),
        remoteUrl = if (a.isNull("remote_url")) "" else a.optString("remote_url", "")
    )
}

/**
 * Ref 38 (PR D): which local file a zone plays for an item. The current file if stored;
 * else an older stored copy (a replaced file still downloading, or the server can't be
 * reached) - never a blank zone when there is something to show; else null (stream it).
 */
object ZoneSource {
    enum class Kind { STORED, OLD_COPY, STREAM }
    fun pick(current: File?, anyCopy: File?): Pair<File?, Kind> = when {
        current != null -> current to Kind.STORED
        anyCopy != null -> anyCopy to Kind.OLD_COPY
        else -> null to Kind.STREAM
    }
}

class ZoneManager(
    private val context: Context,
    private val container: FrameLayout,
    private val onAllVideosComplete: () -> Unit,
    // Proof-of-play per zone (device:play-event with zone_id), via PlayEventQueue.
    private val onZonePlayStart: ((ZonePlay) -> Unit)? = null,
    private val onZonePlayEnd: ((ZonePlay, Long, Boolean) -> Unit)? = null
) {
    companion object {
        private const val ZONE_MAX_CONSECUTIVE_FAILURES = 3
    }

    private val TAG = "ZoneManager"
    // Crash-loop guard for the single-item (looping) zone retry path, keyed by zone id.
    // Reset once the zone reaches STATE_READY (repeat-mode-ALL zones rarely hit
    // STATE_ENDED, so "successfully started" is the best available success signal).
    private val zoneFailureCounts = mutableMapOf<String, Int>()
    private val handler = Handler(Looper.getMainLooper())
    private val zoneViews = mutableMapOf<String, View>()
    private val zoneExoPlayers = mutableMapOf<String, ExoPlayer>()
    // Per-zone rotation timers: each zone cycles its own list of assignments.
    private val zoneRotators = mutableMapOf<String, Runnable>()
    // Lone items (no rotation) re-log a play every duration (or per loop for a video).
    private val zonePlayTicks = mutableMapOf<String, Runnable>()
    // What each zone is showing (ZoneSig per assignment): unchanged zones are not restarted.
    private val zoneSigs = mutableMapOf<String, String>()
    // Ref 38 (PR D): per zone, its items (updated in place when only a file is replaced),
    // their sig without files, its layout params, and what it shows now.
    private val zoneShapes = mutableMapOf<String, String>()
    private val zoneLists = mutableMapOf<String, MutableList<JSONObject>>()
    private val zoneParams = mutableMapOf<String, FrameLayout.LayoutParams>()
    private data class Showing(val index: Int, val contentId: String?, val kind: ZoneSource.Kind)
    private val zoneShowing = mutableMapOf<String, Showing>()
    private val plays = ZonePlayTracker(
        onStart = { p -> try { onZonePlayStart?.invoke(p) } catch (t: Throwable) { Log.w(TAG, "zone play_start: ${t.message}") } },
        onEnd = { p, at, completed -> try { onZonePlayEnd?.invoke(p, at, completed) } catch (t: Throwable) { Log.w(TAG, "zone play_end: ${t.message}") } }
    )
    private var zones = listOf<Zone>()
    // Render context kept for rotation re-renders.
    private var renderServerUrl = ""
    private var renderCache: com.remotedisplay.player.data.ContentCache? = null

    var currentLayoutId: String? = null
        private set
    var lastAssignmentSig: String? = null

    // #74/#75: device-effective IANA timezone for per-item schedule evaluation.
    @Volatile private var effectiveTimezone: String? = null
    fun setTimezone(tz: String?) { effectiveTimezone = tz }

    fun hasZones(): Boolean = zones.isNotEmpty()

    fun setupZones(zonesJson: JSONArray, layoutId: String? = null) {
        currentLayoutId = layoutId
        cleanup()
        zones = (0 until zonesJson.length()).map { i ->
            val z = zonesJson.getJSONObject(i)
            Zone(
                id = z.getString("id"),
                name = z.optString("name", "Zone"),
                xPercent = z.optDouble("x_percent", 0.0).toFloat(),
                yPercent = z.optDouble("y_percent", 0.0).toFloat(),
                widthPercent = z.optDouble("width_percent", 100.0).toFloat(),
                heightPercent = z.optDouble("height_percent", 100.0).toFloat(),
                zIndex = z.optInt("z_index", 0),
                zoneType = z.optString("zone_type", "content"),
                fitMode = z.optString("fit_mode", "cover")
            )
        }
        Log.i(TAG, "Setup ${zones.size} zones")
    }

    fun renderAssignments(assignments: JSONArray, serverUrl: String, contentCache: com.remotedisplay.player.data.ContentCache) {
        renderServerUrl = serverUrl
        renderCache = contentCache

        val containerWidth = container.width
        val containerHeight = container.height
        if (containerWidth == 0 || containerHeight == 0) {
            // Container not laid out yet, retry after layout.
            container.post { renderAssignments(assignments, serverUrl, contentCache) }
            return
        }
        // Zones are compared one by one below: only a zone whose items changed is torn
        // down and restarted (ONLY our own views/timers - `container` is the activity
        // root and also holds the static playerView/imageView/youtubeWebView/statusOverlay).

        // Group assignments by zone_id, ordered by sort_order so rotation is stable.
        // Zone-orphan fallback: an item whose zone_id isn't a zone in the ACTIVE layout
        // (assigned under a different layout, or the layout was duplicated/switched — copies
        // get fresh zone ids) would otherwise be SILENTLY DROPPED: its bucket matches no
        // rendered zone. Re-bucket it into the LARGEST-area zone's rotation so it shares
        // screen time there (one item at a time -> never overlays existing content) and warn
        // via DebugLog (mirrored to the dashboard device-log when debug is on).
        val validZoneIds = zones.map { it.id }.toHashSet()
        val fallbackZone = zones.maxByOrNull { it.widthPercent * it.heightPercent }
        val assignmentsByZone = mutableMapOf<String?, MutableList<JSONObject>>()
        for (i in 0 until assignments.length()) {
            val a = assignments.getJSONObject(i)
            var zoneId = if (a.isNull("zone_id")) null else a.optString("zone_id", null)
            if (zoneId != null && !validZoneIds.contains(zoneId) && fallbackZone != null) {
                val item = a.optString("filename", "").ifEmpty { a.optString("content_id", a.optString("widget_id", "?")) }
                com.remotedisplay.player.util.DebugLog.w("Zone",
                    "orphan zone_id=$zoneId item=$item -> fallback zone '${fallbackZone.name}'")
                zoneId = fallbackZone.id
            }
            assignmentsByZone.getOrPut(zoneId) { mutableListOf() }.add(a)
        }
        assignmentsByZone.values.forEach { list -> list.sortBy { it.optInt("sort_order", 0) } }

        // Unassigned content (zone_id=null) goes to the FIRST zone only.
        var unassignedUsed = false
        for (zone in zones.sortedBy { it.zIndex }) {
            val zoneAssignments: List<JSONObject> = assignmentsByZone[zone.id]
                ?: if (!unassignedUsed) { unassignedUsed = true; assignmentsByZone[null] ?: emptyList() } else emptyList()
            if (zoneAssignments.isEmpty()) {
                if (zoneSigs.remove(zone.id) != null) teardownZone(zone.id)
                continue
            }
            val sig = ZoneSig.zone(zoneAssignments.map { ZoneSig.of(it) })
            val shape = ZoneSig.zone(zoneAssignments.map { ZoneSig.shapeOf(it) })
            val running = zoneViews.containsKey(zone.id) || zoneRotators.containsKey(zone.id)
            if (zoneSigs[zone.id] == sig && running) {
                com.remotedisplay.player.util.DebugLog.i("Zone", "Zone '${zone.name}' unchanged, kept playing")
                continue
            }
            val list = zoneLists[zone.id]
            if (running && zoneShapes[zone.id] == shape && list != null && list.size == zoneAssignments.size) {
                // Only a file was replaced: keep playing what is on screen and switch once the
                // new file is stored (onFileStored). Later rotations already use the new items.
                // What is on screen now is the old file: mark it, so onFileStored() switches it.
                zoneShowing[zone.id]?.let { s ->
                    val was = list.getOrNull(s.index)?.optString("filepath", "")
                    val now = zoneAssignments.getOrNull(s.index)?.optString("filepath", "")
                    if (s.kind == ZoneSource.Kind.STORED && was != now) zoneShowing[zone.id] = s.copy(kind = ZoneSource.Kind.OLD_COPY)
                }
                for (i in list.indices) list[i] = zoneAssignments[i]
                zoneSigs[zone.id] = sig
                com.remotedisplay.player.util.DebugLog.i("Zone", "Zone '${zone.name}' file replaced, playing on until the new file is stored")
                switchIfStored(zone.id)
                continue
            }
            teardownZone(zone.id)
            zoneSigs[zone.id] = sig
            zoneShapes[zone.id] = shape

            val x = (zone.xPercent / 100f * containerWidth).toInt()
            val y = (zone.yPercent / 100f * containerHeight).toInt()
            val w = (zone.widthPercent / 100f * containerWidth).toInt()
            val h = (zone.heightPercent / 100f * containerHeight).toInt()
            val params = FrameLayout.LayoutParams(w, h).apply { leftMargin = x; topMargin = y }

            com.remotedisplay.player.util.DebugLog.i("Zone", "Zone '${zone.name}' (${zone.widthPercent.toInt()}x${zone.heightPercent.toInt()}%) -> ${zoneAssignments.size} item(s)")
            val items = ArrayList(zoneAssignments)
            zoneLists[zone.id] = items
            zoneParams[zone.id] = params
            showZoneItem(zone, items, 0, params)
        }
        Log.i(TAG, "Rendered ${zoneViews.size} zone views")
    }

    // #74/#75 zone schedule helpers.
    private fun assignmentAllows(a: JSONObject): Boolean {
        val arr = a.optJSONArray("schedules") ?: return true
        if (arr.length() == 0) return true
        val blocks = ArrayList<ScheduleEval.Block>(arr.length())
        for (j in 0 until arr.length()) {
            val s = arr.getJSONObject(j)
            val d = s.getJSONArray("days")
            val days = HashSet<Int>(d.length())
            for (k in 0 until d.length()) days.add(d.getInt(k))
            blocks.add(
                ScheduleEval.Block(
                    days, s.getString("start"), s.getString("end"),
                    if (s.isNull("start_date")) null else s.optString("start_date").ifEmpty { null },
                    if (s.isNull("end_date")) null else s.optString("end_date").ifEmpty { null }
                )
            )
        }
        return ScheduleEval.isItemActiveNow(blocks, System.currentTimeMillis(), effectiveTimezone)
    }

    private fun zoneNextActive(assignments: List<JSONObject>, from: Int): Int {
        for (i in assignments.indices) {
            val idx = (from + i) % assignments.size
            if (assignmentAllows(assignments[idx])) return idx
        }
        return -1
    }

    // Render assignment[index] in a zone, replacing its current view. If the zone
    // has more than one assignment it rotates: images/widgets advance on a duration
    // timer; videos advance when they end (single-item zones loop the video).
    // prevCompleted: whether the zone's previous play (if any) ran its course. False when it is
    // cut short (its new file is stored and replaces it on screen).
    private fun showZoneItem(zone: Zone, assignments: List<JSONObject>, index: Int, params: FrameLayout.LayoutParams, prevCompleted: Boolean = true) {
        cancelZoneRotation(zone.id)
        zoneViews.remove(zone.id)?.let { container.removeView(it) }
        zoneExoPlayers.remove(zone.id)?.release()

        // #74/#75: skip items whose schedule excludes them now; blank-idle the zone
        // and re-check shortly (a daypart may open) if none are active.
        val activeIdx = zoneNextActive(assignments, index)
        if (activeIdx < 0) {
            zoneShowing.remove(zone.id)
            plays.end(zone.id, System.currentTimeMillis(), prevCompleted)
            scheduleZoneAdvance(zone.id, 30_000L) { showZoneItem(zone, assignments, 0, params) }
            return
        }
        val a = assignments[activeIdx]
        // Scheduled zones cycle even with one active item so windows re-evaluate.
        val multi = assignments.size > 1 || assignments.any { (it.optJSONArray("schedules")?.length() ?: 0) > 0 }
        val advance: () -> Unit = { showZoneItem(zone, assignments, activeIdx + 1, params) }

        val mimeType = a.optString("mime_type", "")
        val remoteUrl = if (a.isNull("remote_url")) null else a.optString("remote_url", null)
        val widgetType = if (a.isNull("widget_type")) null else a.optString("widget_type", null)
        val contentId = if (a.isNull("content_id")) null else a.optString("content_id", null)
        val filepath = a.optString("filepath", "")
        val isMuted = a.optInt("muted", 0) == 1
        val durationMs = a.optInt("duration_sec", 10).coerceAtLeast(3) * 1000L
        val fileSize = a.optLong("file_size", 0)
        // Local file for this item (Ref 38, PR D): current file, else an older stored copy.
        val (localFile, sourceKind) = if (contentId != null && remoteUrl.isNullOrEmpty())
            ZoneSource.pick(renderCache?.getCachedFile(contentId, filepath, fileSize), renderCache?.getStoredCopy(contentId))
        else null to ZoneSource.Kind.STREAM
        zoneShowing[zone.id] = Showing(activeIdx, contentId, if (remoteUrl.isNullOrEmpty()) sourceKind else ZoneSource.Kind.STORED)

        // Per-zone content switch log (fires on initial render AND each rotation), so
        // the live debug panel shows each zone advancing on its own interval.
        val label = a.optString("filename", "").ifEmpty { widgetType?.let { "widget:$it" } ?: mimeType.ifEmpty { "item" } }
        com.remotedisplay.player.util.DebugLog.i("Zone", "'${zone.name}' [${activeIdx + 1}/${assignments.size}] -> $label (${durationMs / 1000}s)")

        // Proof-of-play: each item shown in a zone is one play (closing the zone's previous
        // one). A lone item that stays on screen logs one play per duration (videos: per loop).
        // The play is only logged once the item is really on screen (shown()): first video
        // frame drawn, image bitmap set. Widgets and YouTube count from when they are loaded
        // (there is no reliable on-screen signal from inside a WebView).
        val durationSec = a.optInt("duration_sec", 10)
        val playName = a.optString("filename", "").ifEmpty { label }
        var playToken = 0L
        val startPlay = { playToken = plays.prepare(zone.id, contentId, playName, durationSec, System.currentTimeMillis(), prevCompleted) }
        val shown = { plays.showing(zone.id, playToken, System.currentTimeMillis()); Unit }
        val tickLonePlays = { if (!multi) schedulePlayTick(zone.id, durationMs) }

        when {
            // Widget - render in WebView
            widgetType != null -> {
                startPlay(); shown(); tickLonePlays()
                val widgetId = a.optString("widget_id", "")
                val webView = createWebView()
                webView.loadUrl("$renderServerUrl/api/widgets/$widgetId/render")
                webView.layoutParams = params
                container.addView(webView); zoneViews[zone.id] = webView
                if (multi) scheduleZoneAdvance(zone.id, durationMs, advance)
            }
            // YouTube - render via an embed wrapper with a valid origin (Error 153 fix)
            mimeType == "video/youtube" && !remoteUrl.isNullOrEmpty() -> {
                startPlay(); shown(); tickLonePlays()
                val webView = createWebView()
                // #129: initial mute from the per-item flag (was hardcoded mute=1). Live
                // per-zone mute isn't wired (device:mute-changed targets the fullscreen item).
                val html = com.remotedisplay.player.util.WebViewSupport.youtubeEmbedHtml(remoteUrl, isMuted)
                if (html != null) webView.loadDataWithBaseURL(com.remotedisplay.player.util.WebViewSupport.EMBED_BASE, html, "text/html", "UTF-8", null)
                else webView.loadUrl(remoteUrl)
                webView.layoutParams = params
                container.addView(webView); zoneViews[zone.id] = webView
                if (multi) scheduleZoneAdvance(zone.id, durationMs, advance)
            }
            // Video
            mimeType.startsWith("video/") -> {
                val src = if (!remoteUrl.isNullOrEmpty()) remoteUrl
                          else if (contentId != null) localFile?.let { Uri.fromFile(it).toString() }
                               ?: "$renderServerUrl/uploads/content/$filepath"
                          else { plays.end(zone.id, System.currentTimeMillis(), prevCompleted); if (multi) scheduleZoneAdvance(zone.id, durationMs, advance); return }
                if (remoteUrl.isNullOrEmpty()) logSource(zone, label, sourceKind)
                startPlay()
                val playerView = (android.view.LayoutInflater.from(context)
                    .inflate(com.remotedisplay.player.R.layout.zone_player, null) as PlayerView).apply {
                    useController = false
                    layoutParams = params
                    // zone_player.xml hardcodes resize_mode="fit" - override per-zone so
                    // video honors the same fitMode vocabulary the image branch below uses.
                    resizeMode = when (zone.fitMode) {
                        "contain" -> AspectRatioFrameLayout.RESIZE_MODE_FIT
                        "fill" -> AspectRatioFrameLayout.RESIZE_MODE_FILL
                        else -> AspectRatioFrameLayout.RESIZE_MODE_ZOOM
                    }
                }
                var liveChecked = false
                val exoPlayer = ExoPlayer.Builder(context, DefaultRenderersFactory(context).setEnableDecoderFallback(true)).build().apply {
                    setMediaItem(MediaItem.fromUri(src))
                    repeatMode = if (multi) Player.REPEAT_MODE_OFF else Player.REPEAT_MODE_ALL
                    volume = if (isMuted) 0f else 1f
                    // Ref 38 (PR 1): passive playback measurement per zone. No behaviour change.
                    addAnalyticsListener(com.remotedisplay.player.player.stats.VideoStatsTracker("zone:'${zone.name}'", this))
                    val self = this
                    // Events from a player this zone has already replaced are ignored: on a slow
                    // device, releasing the previous player can time out, and Media3 reports that
                    // as an error on the OLD player - which used to skip the item now on screen.
                    val current = { zoneExoPlayers[zone.id] === self }
                    addListener(object : Player.Listener {
                        override fun onPlaybackStateChanged(state: Int) {
                            if (!current()) return
                            if (state == Player.STATE_ENDED && multi) handler.post { advance() }
                            if (state == Player.STATE_READY) zoneFailureCounts.remove(zone.id)
                            // A live stream (RTSP, live HLS) never ends: in a rotating zone,
                            // give way after the item's duration from when it started showing;
                            // a lone one keeps running and logs one play per duration.
                            if (state == Player.STATE_READY && !liveChecked) {
                                liveChecked = true
                                if (LiveStream.isLive(isCurrentMediaItemLive, duration)) {
                                    Log.i(TAG, "Zone '${zone.name}' live stream: ${if (multi) "moving on" else "one play"} every ${durationMs / 1000}s")
                                    if (multi) scheduleZoneAdvance(zone.id, durationMs, advance)
                                    else schedulePlayTick(zone.id, durationMs)
                                }
                            }
                        }

                        // The video is on screen: log its play (once; later frames are ignored).
                        override fun onRenderedFirstFrame() {
                            if (current()) shown()
                        }

                        override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
                            if (!current()) return
                            // A lone video looped (REPEAT_MODE_ALL): that was one play, the next begins.
                            if (reason == Player.DISCONTINUITY_REASON_AUTO_TRANSITION && !multi) {
                                plays.restart(zone.id, System.currentTimeMillis())
                            }
                        }

                        override fun onPlayerError(error: PlaybackException) {
                            if (!current()) { Log.w(TAG, "Zone '${zone.name}': error from a replaced player ignored: ${error.message}"); return }
                            // The play failed partway (or never showed): close it as not completed.
                            plays.end(zone.id, System.currentTimeMillis(), completed = false)
                            if (multi) {
                                Log.e(TAG, "Zone '${zone.name}' player error, skipping to next item: ${error.message}", error)
                                handler.post { advance() }
                            } else {
                                // Single-item (looping) zone: nothing to advance to, so normally
                                // we'd reload the same item - but with zero delay and no cap that
                                // retries forever (mirrors the PlaylistController crash-loop bug).
                                // Keep the 2s delay, and give up after
                                // ZONE_MAX_CONSECUTIVE_FAILURES: blank the zone and back off to a
                                // longer recheck instead of hot-looping.
                                val failures = (zoneFailureCounts[zone.id] ?: 0) + 1
                                zoneFailureCounts[zone.id] = failures
                                if (failures < ZONE_MAX_CONSECUTIVE_FAILURES) {
                                    Log.e(TAG, "Zone '${zone.name}' player error ($failures/$ZONE_MAX_CONSECUTIVE_FAILURES), retrying same item: ${error.message}", error)
                                    scheduleZoneAdvance(zone.id, 2000L) { showZoneItem(zone, assignments, activeIdx, params) }
                                } else {
                                    Log.e(TAG, "Zone '${zone.name}' giving up on item after $failures consecutive errors: ${error.message}", error)
                                    zoneFailureCounts.remove(zone.id)
                                    zoneViews.remove(zone.id)?.let { container.removeView(it) }
                                    zoneExoPlayers.remove(zone.id)?.release()
                                    scheduleZoneAdvance(zone.id, 30_000L) { showZoneItem(zone, assignments, activeIdx, params) }
                                }
                            }
                        }
                    })
                    prepare()
                    playWhenReady = true
                }
                playerView.player = exoPlayer
                container.addView(playerView); zoneViews[zone.id] = playerView; zoneExoPlayers[zone.id] = exoPlayer
            }
            // Image
            mimeType.startsWith("image/") -> {
                startPlay(); tickLonePlays()
                // An image counts once its bitmap is set; one that can't be loaded logs no play.
                val setBitmap = { iv: ImageView, bmp: android.graphics.Bitmap ->
                    try { iv.setImageBitmap(bmp); shown() } catch (e: Throwable) { Log.e(TAG, "setImageBitmap failed: ${e.message}") }
                }
                val imageView = ImageView(context).apply {
                    scaleType = when (zone.fitMode) {
                        "contain" -> ImageView.ScaleType.FIT_CENTER
                        "fill" -> ImageView.ScaleType.FIT_XY
                        else -> ImageView.ScaleType.CENTER_CROP
                    }
                    layoutParams = params
                }
                val targetW = if (params.width > 0) params.width else com.remotedisplay.player.util.ImageLoader.screenWidth(context)
                val targetH = if (params.height > 0) params.height else com.remotedisplay.player.util.ImageLoader.screenHeight(context)
                val file = localFile
                if (contentId != null && remoteUrl.isNullOrEmpty()) logSource(zone, label, sourceKind)
                if (file != null) {
                    val bitmap = com.remotedisplay.player.util.ImageLoader.decodeFile(file, targetW, targetH)
                    if (bitmap != null) {
                        setBitmap(imageView, bitmap)
                    } else {
                        Log.w(TAG, "Zone ${zone.name}: skipping unloadable image $contentId")
                    }
                } else {
                    // #78: not in the local cache yet (first-sync download still in flight, or a
                    // zone whose content the preloader hasn't fetched). Load straight from the
                    // server - mirrors how the video branch above falls back to a server URL -
                    // so the zone isn't blank until a restart populates the cache.
                    val imgUrl = if (!remoteUrl.isNullOrEmpty()) remoteUrl
                                 else if (contentId != null) "$renderServerUrl/api/content/$contentId/file"
                                 else null
                    if (imgUrl != null) {
                        Thread {
                            val bitmap = com.remotedisplay.player.util.ImageLoader.decodeUrl(imgUrl, targetW, targetH)
                            if (bitmap != null) {
                                imageView.post { setBitmap(imageView, bitmap) }
                            } else {
                                Log.w(TAG, "Zone ${zone.name}: unloadable image $contentId via $imgUrl")
                            }
                        }.start()
                    }
                }
                container.addView(imageView); zoneViews[zone.id] = imageView
                if (multi) scheduleZoneAdvance(zone.id, durationMs, advance)
            }
            // Unknown / empty assignment - keep rotating so it doesn't get stuck.
            else -> { plays.end(zone.id, System.currentTimeMillis(), prevCompleted); if (multi) scheduleZoneAdvance(zone.id, durationMs, advance) }
        }
    }

    private fun logSource(zone: Zone, label: String, kind: ZoneSource.Kind) {
        val how = when (kind) {
            ZoneSource.Kind.STORED -> "from storage"
            ZoneSource.Kind.OLD_COPY -> "from the stored old copy (new file not stored yet)"
            ZoneSource.Kind.STREAM -> "streaming from the server (not stored yet)"
        }
        com.remotedisplay.player.util.DebugLog.i("Zone", "'${zone.name}' $label $how")
    }

    /**
     * Ref 38 (PR D): a file was fully stored. Every zone showing that content from an older
     * copy or a stream switches to the stored file now (a lone looping item would otherwise
     * never switch).
     */
    fun onFileStored(contentId: String, filepath: String?) {
        for ((zoneId, s) in zoneShowing.toMap()) {
            if (s.contentId != contentId || s.kind == ZoneSource.Kind.STORED) continue
            val item = zoneLists[zoneId]?.getOrNull(s.index) ?: continue
            val want = if (item.isNull("filepath")) "" else item.optString("filepath", "")
            if (filepath != null && want.isNotEmpty() && want != filepath) continue // an older replacement
            switchIfStored(zoneId)
        }
    }

    // Re-show the zone's current item if its current file is stored and it isn't playing it.
    private fun switchIfStored(zoneId: String) {
        val s = zoneShowing[zoneId] ?: return
        if (s.kind == ZoneSource.Kind.STORED || s.contentId == null) return
        val list = zoneLists[zoneId] ?: return
        val item = list.getOrNull(s.index) ?: return
        val path = if (item.isNull("filepath")) null else item.optString("filepath", "").ifEmpty { null }
        if (renderCache?.getCachedFile(s.contentId, path, item.optLong("file_size", 0)) == null) return
        val zone = zones.firstOrNull { it.id == zoneId } ?: return
        val params = zoneParams[zoneId] ?: return
        com.remotedisplay.player.util.DebugLog.i("Zone", "Zone '${zone.name}' new file stored, switching to it")
        showZoneItem(zone, list, s.index, params, prevCompleted = false)
    }

    private fun scheduleZoneAdvance(zoneId: String, delayMs: Long, advance: () -> Unit) {
        val r = Runnable { advance() }
        zoneRotators[zoneId] = r
        handler.postDelayed(r, delayMs)
    }

    private fun cancelZoneRotation(zoneId: String) {
        zoneRotators.remove(zoneId)?.let { handler.removeCallbacks(it) }
        zonePlayTicks.remove(zoneId)?.let { handler.removeCallbacks(it) }
    }

    private fun cancelAllRotations() {
        zoneRotators.values.forEach { handler.removeCallbacks(it) }
        zoneRotators.clear()
        zonePlayTicks.values.forEach { handler.removeCallbacks(it) }
        zonePlayTicks.clear()
    }

    // A lone item stays on screen: close its play and open the next one every period.
    private fun schedulePlayTick(zoneId: String, periodMs: Long) {
        zonePlayTicks.remove(zoneId)?.let { handler.removeCallbacks(it) }
        val r = object : Runnable {
            override fun run() {
                // A logged play restarts; one still waiting to show (slow image load) keeps the
                // tick alive. A zone with neither has moved on.
                plays.restart(zoneId, System.currentTimeMillis())
                if (!plays.active(zoneId)) return
                handler.postDelayed(this, periodMs)
            }
        }
        zonePlayTicks[zoneId] = r
        handler.postDelayed(r, periodMs)
    }

    // Stop one zone: timers, view, player, and close its open play.
    private fun teardownZone(zoneId: String) {
        zoneShowing.remove(zoneId)
        cancelZoneRotation(zoneId)
        zoneViews.remove(zoneId)?.let { container.removeView(it) }
        zoneExoPlayers.remove(zoneId)?.release()
        plays.end(zoneId, System.currentTimeMillis(), completed = false)
    }

    private fun createWebView(): WebView {
        return WebView(context).apply {
            com.remotedisplay.player.util.WebViewSupport.configure(this, "Zone")
        }
    }

    private fun releaseExoPlayers() {
        zoneExoPlayers.values.forEach { it.release() }
        zoneExoPlayers.clear()
    }

    fun cleanup() {
        cancelAllRotations()
        plays.endAll(System.currentTimeMillis(), completed = false)
        zoneSigs.clear()
        zoneShapes.clear(); zoneLists.clear(); zoneParams.clear(); zoneShowing.clear()
        releaseExoPlayers()
        // Remove ONLY the views we added for zones; the activity's static views live
        // in this same container and must NOT be removed (else single-zone/fullscreen
        // playback, which reuses them, renders black).
        zoneViews.values.forEach { container.removeView(it) }
        zoneViews.clear()
        zones = listOf()
    }
}
