package com.remotedisplay.player

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Build
import android.os.Bundle
import android.widget.FrameLayout
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.accessibility.AccessibilityManager
import android.widget.ImageView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.media3.ui.PlayerView
import com.remotedisplay.player.data.ContentCache
import com.remotedisplay.player.data.PlayEventQueue
import com.remotedisplay.player.data.RestoreGuard
import com.remotedisplay.player.data.ServerConfig
import com.remotedisplay.player.player.IntroScreen
import com.remotedisplay.player.player.MediaPlayerManager
import com.remotedisplay.player.player.PlaylistController
import com.remotedisplay.player.player.PayloadState
import com.remotedisplay.player.player.PlaylistItem
import com.remotedisplay.player.player.PlaylistSwitcher
import com.remotedisplay.player.player.PipOverlay
import com.remotedisplay.player.player.ScheduleEval
import com.remotedisplay.player.player.WallController
import com.remotedisplay.player.player.WebStage
import com.remotedisplay.player.player.ZoneManager
import com.remotedisplay.player.remote.ScreenshotCapture
import com.remotedisplay.player.remote.TouchInjector
import com.remotedisplay.player.service.NetworkUsageReporter
import com.remotedisplay.player.service.UpdateChecker
import com.remotedisplay.player.service.WebSocketService
import org.json.JSONArray
import org.json.JSONObject
import kotlin.concurrent.thread

class MainActivity : AppCompatActivity() {

    companion object {
        // While the previous playlist is kept: how often schedules are looked at again (a
        // finished download is acted on at once).
        private const val HOLD_CHECK_MS = 30_000L
        // How long an item that doesn't fit in the storage waits before it is tried again.
        private const val NO_ROOM_RETRY_MS = 60_000L
    }

    private lateinit var config: ServerConfig
    private lateinit var contentCache: ContentCache
    private lateinit var playEventQueue: PlayEventQueue
    private lateinit var screenshotCapture: ScreenshotCapture
    private lateinit var touchInjector: TouchInjector

    private var wsService: WebSocketService? = null
    private var bound = false
    private lateinit var mediaPlayer: MediaPlayerManager
    private lateinit var playlistController: PlaylistController
    private lateinit var updateChecker: UpdateChecker
    private lateinit var networkUsageReporter: NetworkUsageReporter
    private var zoneManager: ZoneManager? = null
    private lateinit var wallController: WallController
    private lateinit var pipOverlay: PipOverlay // #109: PiP overlay layer

    private lateinit var playerView: PlayerView
    private lateinit var imageView: ImageView
    private lateinit var introImageView: ImageView
    private lateinit var introScreen: IntroScreen // org-branded intro shown before every video play/loop
    private lateinit var statusOverlay: View
    private lateinit var statusText: TextView
    // True while the reactive "Downloading <file>..." status is up for an item whose content
    // isn't cached yet. The periodic device:registered handler clears transient connection
    // messages via hideStatus() every ~45-60s; without this flag it also wiped a legitimate
    // long-running download status, revealing the frozen last video frame behind it.
    private var showingDownloadStatus = false
    // Counts full-screen item changes, so a download that ends after its item was left
    // (or full screen was stopped) doesn't touch the screen.
    private var playGen = 0
    // Ref 39: the payload on screen, and the newer one it waits for (see PlaylistSwitcher).
    private lateinit var switcher: PlaylistSwitcher
    private var restoreGuard: RestoreGuard? = null
    private var deletionsCheckedFor: String? = null
    private val holdCheck = object : Runnable {
        override fun run() {
            if (!switcher.isHolding) return
            switchIfReady()
            if (switcher.isHolding) handler.postDelayed(this, HOLD_CHECK_MS)
        }
    }
    // Ref 38 (PR D): full screen is playing an older stored copy of this content id while
    // its new file downloads; onFileStored() restarts the item once the new file is in.
    private var staleContentId: String? = null
    private val backgroundFetches = java.util.Collections.synchronizedSet(mutableSetOf<String>())
    private lateinit var rootView: View
    private lateinit var pipLayout: FrameLayout       // #109: reparented above rootView (see onCreate)
    private lateinit var captureRoot: View            // window content; capture source (includes pipLayout)
    // Ref 38 (PR 1): measurement-only stats panel (visible while dashboard debug is on) in its
    // own layer above the stage, plus display-mode change logging. No playback behaviour change.
    private lateinit var statsLayer: FrameLayout
    private var statsOverlay: com.remotedisplay.player.player.stats.StatsOverlay? = null
    private var displayLogger: com.remotedisplay.player.player.stats.DisplayProbe.ChangeLogger? = null
    private var currentOrientation: String? = null

    // Ref 38 (rendering): everything below is used only when render_mode is auto
    // (RenderSettings.auto). In legacy, the default, none of it is created or called.
    private var surfacePlayerView: PlayerView? = null
    private var displayModeController: com.remotedisplay.player.player.render.DisplayModeController? = null
    private var lastAssignments: JSONArray? = null
    private var lastWallConfig: WallController.WallConfig? = null
    private var lastConfig: android.content.res.Configuration? = null

    private val handler = Handler(Looper.getMainLooper())
    private var remoteStreaming = false
    private var screenshotStreamRunnable: Runnable? = null
    private var playbackStarted = false

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            val binder = service as WebSocketService.LocalBinder
            wsService = binder.getService()
            bound = true
            setupServiceCallbacks()
            wsService?.connect()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            wsService = null
            bound = false
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        config = ServerConfig(this)
        val prefs = getSharedPreferences("remote_display", MODE_PRIVATE)
        // Ref 38: render_mode (legacy unless set to auto), read once per launch.
        com.remotedisplay.player.player.render.RenderSettings.load(this)
        lastConfig = android.content.res.Configuration(resources.configuration)

        // Show setup wizard if not completed yet
        // Setup wizard permanently disabled for BeamOS - remote control features
        // are intentionally not used, so no permissions need to be requested here.
        prefs.edit().putBoolean("setup_complete", true).apply()

        // Check provisioning BEFORE inflating the heavy media layout
        if (!config.isProvisioned || !config.isPaired) {
            startActivity(Intent(this, ProvisioningActivity::class.java))
            finish()
            return
        }

        setContentView(R.layout.activity_main)

        // The display is up now — clear the boot "Starting display…" notification.
        (getSystemService(Context.NOTIFICATION_SERVICE) as? android.app.NotificationManager)?.cancel(999)

        // Fullscreen immersive
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
            View.SYSTEM_UI_FLAG_FULLSCREEN or
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
            View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
            View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
            View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
        )
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        // Ref 35 Stage C: re-enter lock task mode on every launch/reboot while an admin
        // has kiosk lockdown turned on. This is NOT a fresh automatic activation - only
        // the original enable_kiosk_lockdown device:command (see onCommand below) is;
        // this just keeps an already-deliberate choice in effect across restarts, which is
        // the entire point of kiosk mode.
        com.remotedisplay.player.service.KioskLockdown.enterLockTaskIfNeeded(this)

        // Ref 39: optional field override for the cache free-space floor (MB). 0/absent -> default (500 MB).
        // Below 200 it also lowers the limit for files a playlist needs (200 MB).
        val minFreeMb = prefs.getInt("content_cache_min_free_mb", 0)
        contentCache = if (minFreeMb > 0) ContentCache(this, minFreeMb.toLong() * 1024 * 1024) else ContentCache(this)
        contentCache.onStored = { id, path -> handler.post { onFileStored(id, path) } }
        contentCache.onNoRoom = { name, need, free ->
            val mb = 1024L * 1024
            wsService?.trySendDeviceEvent("storage_full", "$name needs ${(need + mb - 1) / mb} MB, ${free / mb} MB free") == true
        }
        thread { contentCache.removeLeftovers() }
        switcher = PlaylistSwitcher(state = { payloadState(it) }, save = { latest, previous -> config.savePlaylists(latest, previous) })
        screenshotCapture = ScreenshotCapture()
        touchInjector = TouchInjector()
        // Constructed here (not just in WebSocketService) so a play event that happens before
        // the service is bound - e.g. cached-playlist playback starting right below, before
        // bindService() further down this method - still gets durably queued. Both instances
        // point at the same underlying SQLite file.
        playEventQueue = PlayEventQueue(this)

        playerView = findViewById(R.id.playerView)
        imageView = findViewById(R.id.imageView)
        introImageView = findViewById(R.id.introImageView)
        introScreen = IntroScreen(introImageView).apply {
            organizationName = config.organizationName.ifEmpty { null }
        }
        statusOverlay = findViewById(R.id.statusOverlay)
        statusText = findViewById(R.id.statusText)
        rootView = findViewById(R.id.rootLayout)

        // Hide player controls
        playerView.useController = false

        val webHost = findViewById<FrameLayout>(R.id.webHost)

        // #109 fix (1): the PiP layer must render ABOVE the YouTube WebView's video plane.
        // As the last child of rootLayout it sat in the SAME compositing band as the WebView
        // and was occluded by the playing video surface. Reparent it OUT of rootLayout to the
        // window content (android.R.id.content), as a top-level sibling drawn AFTER rootLayout
        // — so it composites above the WebView. applyOrientation()/applyWallTransform() mirror
        // rootView's transform onto it so corner positions still track the rotated content,
        // and the remote-view screenshot captures `captureRoot` (content) so the PiP is still
        // included. See docs/109-android-pip-visibility.md.
        captureRoot = findViewById(android.R.id.content)
        pipLayout = findViewById(R.id.pipLayout)
        (pipLayout.parent as? ViewGroup)?.removeView(pipLayout)
        (captureRoot as ViewGroup).addView(
            pipLayout,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        )

        // Ref 38 (PR 1): stats layer above the PiP layer; mirrorTransformToPip() keeps it in the
        // stage's (rotated / wall) coordinate space. Not clickable, so touches pass through.
        statsLayer = FrameLayout(this)
        (captureRoot as ViewGroup).addView(
            statsLayer,
            FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        )
        statsOverlay = com.remotedisplay.player.player.stats.StatsOverlay(this, statsLayer).also { it.start() }
        displayLogger = com.remotedisplay.player.player.stats.DisplayProbe.ChangeLogger(this).also { it.start() }
        // Decoder capability report to logcat once per launch (MediaCodecList is slow: off main thread).
        Thread {
            try { com.remotedisplay.player.player.stats.DecoderCapabilities.logReport(toDebugLog = false) }
            catch (t: Throwable) { Log.w("MainActivity", "decoder report failed: ${t.message}") }
        }.start()

        // #109: PiP overlay layer. Reports show/clear over device:log (tag "pip"); rootView +
        // webHost are passed for pipDebug geometry logging only.
        pipOverlay = PipOverlay(this, pipLayout, rootView, webHost) { level, message ->
            wsService?.sendLog("pip", level, message)
        }

        // Setup zone manager for multi-zone layouts
        zoneManager = ZoneManager(
            this, rootView as FrameLayout,
            onAllVideosComplete = { playlistController.onVideoComplete() },
            // Zone proof-of-play: same durable queue as full screen, with the zone id.
            onZonePlayStart = { p ->
                playEventQueue.enqueuePlayStart(p.sessionId, p.contentId, p.name, p.durationSec, p.startedAtMs, p.zoneId)
                wsService?.flushPendingPlayEvents()
            },
            onZonePlayEnd = { p, endedAtMs, completed ->
                playEventQueue.enqueuePlayEnd(p.sessionId, p.contentId, p.name, p.startedAtMs, endedAtMs, p.zoneId, completed)
                wsService?.flushPendingPlayEvents()
            }
        )
        if (com.remotedisplay.player.player.render.RenderSettings.auto) {
            zoneManager?.onReportEvent = { t, m -> wsService?.trySendDeviceEvent(t, m) == true }
            zoneManager?.onSurfaceError = { code -> onSurfaceFailure("zone player error $code on SurfaceView", code) }
            zoneManager?.onSurfaceReady = { com.remotedisplay.player.player.render.RenderSettings.fallback.success() }
        }

        // Setup playlist controller
        playlistController = PlaylistController(
            onItemChanged = { item -> item?.let { playItem(it) } },
            // #74/#75: clear the last frame when going idle (else a now-filtered item lingers on screen)
            onPlaylistEmpty = { showIdleStatus(getString(R.string.waiting_for_content)) },
            onRequestRefresh = { wsService?.requestPlaylistRefresh() },
            onNothingScheduled = { showIdleStatus(getString(R.string.nothing_scheduled)) },
            // Offline-resilient proof-of-play: always persist locally first (works even before
            // wsService is bound), then opportunistically try to drain the queue. The service's
            // own reconnect/periodic flush (WebSocketService.flushPendingPlayEvents) is what
            // guarantees delivery if this particular attempt can't go out right now.
            onPlayStart = { item, sessionId, startedAtMs ->
                playEventQueue.enqueuePlayStart(sessionId, item.contentId.ifEmpty { null }, item.filename, item.durationSec, startedAtMs)
                wsService?.flushPendingPlayEvents()
            },
            onPlayEnd = { item, sessionId, startedAtMs, endedAtMs, completed ->
                playEventQueue.enqueuePlayEnd(sessionId, item.contentId.ifEmpty { null }, item.filename, startedAtMs, endedAtMs, completed = completed)
                wsService?.flushPendingPlayEvents()
            },
            // Consecutive playback errors exhausted the retry cap and there's nothing
            // else schedule-active to fall back to.
            onContentUnavailable = { item ->
                Log.w("MainActivity", "Content unavailable after repeated playback errors: ${item.filename}")
                showIdleStatus(getString(R.string.content_unavailable))
            },
            // Phase 2 Stage B: forward device-side events to the server audit trail.
            // wsService is null until bound and sendDeviceEvent no-ops on a dead
            // socket, so this is a pure side effect — never blocks playback.
            onReportEvent = { eventType, message -> wsService?.sendDeviceEvent(eventType, message) },
            onCurrentFileChanged = { item -> handler.post { onCurrentFileChanged(item) } },
            // Ref 38: decoder checks only in auto; null keeps legacy exactly as before.
            unplayableReason = if (com.remotedisplay.player.player.render.RenderSettings.auto) { item -> unplayableReason(item) } else null,
            onNothingPlayable = { showIdleStatus(getString(R.string.nothing_playable)) },
            isStored = { item -> isStored(item) }
        )

        // Setup media player
        mediaPlayer = MediaPlayerManager(
            context = this,
            playerView = playerView,
            imageView = imageView,
            web = WebStage(webHost, this),
            onVideoComplete = { playlistController.onVideoComplete() },
            onVideoError = { playlistController.onPlaybackError() },
            onLiveStreamStarted = { playlistController.onLiveStreamStarted() },
            // Proof-of-play: the item is on screen, log its play now.
            onShowing = { playlistController.onItemShowing() },
            stageSize = { stageSize() },
            onImageError = {
                Log.w("MainActivity", "Image failed to load, skipping to next item")
                handler.postDelayed({ playlistController.next() }, 500)
            }
        )

        if (com.remotedisplay.player.player.render.RenderSettings.auto) setupAutoRendering()

        // Video-wall controller. The emit lambdas read wsService lazily (it's bound after
        // onCreate), and they no-op until the socket is connected (guarded in the service).
        wallController = WallController(
            media = mediaPlayer,
            playlist = playlistController,
            deviceId = { config.deviceId },
            emitSync = { wallId, idx, contentId, posSec -> wsService?.emitWallSync(wallId, idx, contentId, posSec) },
            emitSyncRequest = { wallId -> wsService?.emitWallSyncRequest(wallId) },
            applyTransform = { cfg -> applyWallTransform(cfg) }
        )

        restorePlaylist()

        if (!playlistController.isPlaying && zoneManager?.hasZones() != true && !PlaylistSwitcher.isSuspended(switcher.showing)) {
            showStatus("Connecting to server...")
        }

        // Start and bind to WebSocket service
        try {
            val serviceIntent = Intent(this, WebSocketService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(serviceIntent)
            } else {
                startService(serviceIntent)
            }
            bindService(serviceIntent, connection, Context.BIND_AUTO_CREATE)
        } catch (e: Exception) {
            Log.e("MainActivity", "Failed to start service: ${e.message}")
            showStatus("Service error: ${e.message}")
        }

        // Start auto-update checker
        updateChecker = UpdateChecker(this)
        // #139: surface OTA status (applying / backing off / manual-update-required) to the
        // dashboard. wsService is read lazily — it binds after this runs.
        updateChecker.otaLogReporter = { level, msg -> wsService?.sendLog("ota", level, msg) }
        // #139 Phase 2 (Option B): announce OTA status transitions (clear / enter-backoff) so the
        // dashboard badge clears/lights up promptly without waiting for a reconnect.
        updateChecker.otaStatusReporter = { wsService?.sendOtaStatus() }
        // Phase 2 Stage B: durable update-outcome events (update_installed / update_failed)
        // for the device audit trail. Same lazy wsService read; sendDeviceEvent no-ops offline.
        updateChecker.eventReporter = { eventType, message -> wsService?.sendDeviceEvent(eventType, message) }
        updateChecker.startPeriodicCheck()

        // Ref 44: daily SIM/network data-usage check. Same lazy wsService-read wiring
        // as updateChecker above; sendNetworkUsage no-ops offline (retries next cycle).
        networkUsageReporter = NetworkUsageReporter(this)
        networkUsageReporter.usageReporter = { report -> wsService?.sendNetworkUsage(report) }
        networkUsageReporter.startPeriodicCheck()

    }

    // Rotate the whole stage in software so portrait / flipped signage works even on
    // fixed-landscape hardware (Fire TV, Android TV and most signage sticks ignore
    // setRequestedOrientation - they can't physically rotate the panel). Resizes
    // rootView to the rotated dimensions, recenters, and rotates. Covers single-zone
    // (playerView/imageView/webHost) and multi-zone (ZoneManager renders into
    // the same rootView). Values mirror the dashboard: landscape / portrait /
    // landscape-flipped / portrait-flipped.
    private fun applyOrientation(orientation: String) {
        com.remotedisplay.player.util.DebugLog.i("Player", "TEMP_DEBUG applyOrientation(): received orientation=$orientation (current=$currentOrientation)")
        if (orientation == currentOrientation) return
        currentOrientation = orientation
        val m = resources.displayMetrics
        val w = m.widthPixels.toFloat()
        val h = m.heightPixels.toFloat()
        val (rot, swap) = when (orientation) {
            "portrait" -> 90f to true
            "portrait-flipped" -> 270f to true
            "landscape-flipped" -> 180f to false
            else -> 0f to false   // landscape
        }
        val lp = rootView.layoutParams
        lp.width = (if (swap) h else w).toInt()
        lp.height = (if (swap) w else h).toInt()
        rootView.layoutParams = lp
        rootView.translationX = if (swap) (w - h) / 2f else 0f
        rootView.translationY = if (swap) (h - w) / 2f else 0f
        rootView.rotation = rot
        rootView.requestLayout()
        mirrorTransformToPip()
        com.remotedisplay.player.player.stats.StatsRegistry.screen = orientation
        Log.i("MainActivity", "Applied orientation: $orientation (rotation=$rot, swap=$swap)")
        applyRenderTargets()
        if (::mediaPlayer.isInitialized) mediaPlayer.stageChanged()
    }

    // The stage's size as set by applyOrientation()/applyWallTransform() - right even before
    // the views have been laid out again.
    private fun stageSize(): Pair<Int, Int> {
        val lp = rootView.layoutParams
        val m = resources.displayMetrics
        return (if (lp.width > 0) lp.width else m.widthPixels) to (if (lp.height > 0) lp.height else m.heightPixels)
    }

    // #109: pipLayout was reparented out of rootView (to draw above the WebView), so it no
    // longer inherits the orientation/wall transform. Copy rootView's current size + transform
    // onto it verbatim so the PiP box still lands in the same rotated coordinate space as the
    // visible content (mirrors the web/Tizen players, which apply the same transform to #pip
    // as to #stage). Called after every rootView transform change.
    private fun mirrorTransformToPip() {
        if (!::pipLayout.isInitialized) return
        val rl = rootView.layoutParams
        val pl = pipLayout.layoutParams
        pl.width = rl.width
        pl.height = rl.height
        pipLayout.layoutParams = pl
        pipLayout.translationX = rootView.translationX
        pipLayout.translationY = rootView.translationY
        pipLayout.rotation = rootView.rotation
        pipLayout.scaleX = rootView.scaleX
        pipLayout.scaleY = rootView.scaleY
        pipLayout.requestLayout()
        // Ref 38 (PR 1): the stats layer follows the same transform.
        if (::statsLayer.isInitialized) {
            val sl = statsLayer.layoutParams
            sl.width = rl.width
            sl.height = rl.height
            statsLayer.layoutParams = sl
            statsLayer.translationX = rootView.translationX
            statsLayer.translationY = rootView.translationY
            statsLayer.rotation = rootView.rotation
            statsLayer.scaleX = rootView.scaleX
            statsLayer.scaleY = rootView.scaleY
            statsLayer.requestLayout()
        }
    }

    private fun parseWallConfig(wc: JSONObject): WallController.WallConfig {
        fun rect(key: String): WallController.Rect {
            val o = wc.optJSONObject(key)
            return WallController.Rect(
                x = o?.optDouble("x", 0.0)?.toFloat() ?: 0f,
                y = o?.optDouble("y", 0.0)?.toFloat() ?: 0f,
                w = o?.optDouble("w", 0.0)?.toFloat() ?: 0f,
                h = o?.optDouble("h", 0.0)?.toFloat() ?: 0f
            )
        }
        return WallController.WallConfig(
            wallId = wc.optString("wall_id", ""),
            screen = rect("screen_rect"),
            player = rect("player_rect"),
            isLeader = wc.optBoolean("is_leader", false),
            rotation = wc.optInt("rotation", 0)
        )
    }

    // Video-wall slice transform. The content view represents the whole wall (player_rect);
    // size + offset rootView so this screen's screen_rect fills the device viewport, content
    // stretched to fill (object-fit:fill parity, set on the views via MediaPlayerManager).
    // Mirrors the web player's vw/vh stage math. Per-tile rotation is intentionally not
    // applied (web/Tizen parity). cfg == null restores full screen.
    private fun applyWallTransform(cfg: WallController.WallConfig?) {
        val lp = rootView.layoutParams
        if (cfg == null) {
            lp.width = ViewGroup.LayoutParams.MATCH_PARENT
            lp.height = ViewGroup.LayoutParams.MATCH_PARENT
            rootView.layoutParams = lp
            rootView.translationX = 0f
            rootView.translationY = 0f
            rootView.rotation = 0f
            rootView.scaleX = 1f
            rootView.scaleY = 1f
            rootView.requestLayout()
            mirrorTransformToPip()
            // Force the next playlist update to re-apply orientation (applyOrientation
            // early-returns when the value is unchanged).
            currentOrientation = null
            com.remotedisplay.player.player.stats.StatsRegistry.screen = "landscape"
            Log.i("MainActivity", "Wall transform cleared (restored full screen)")
            lastWallConfig = null
            applyRenderTargets()
            return
        }
        val s = cfg.screen
        val p = cfg.player
        if (s.w == 0f || s.h == 0f) {
            Log.w("MainActivity", "Wall screen_rect has zero size; skipping transform")
            return
        }
        val dw = resources.displayMetrics.widthPixels.toFloat()
        val dh = resources.displayMetrics.heightPixels.toFloat()
        lp.width = ((p.w / s.w) * dw).toInt()
        lp.height = ((p.h / s.h) * dh).toInt()
        rootView.layoutParams = lp
        rootView.translationX = ((p.x - s.x) / s.w) * dw   // negative for right/lower tiles
        rootView.translationY = ((p.y - s.y) / s.h) * dh
        rootView.rotation = 0f                              // per-tile rotation: TODO (parity = none)
        rootView.scaleX = 1f
        rootView.scaleY = 1f
        rootView.requestLayout()
        mirrorTransformToPip()
        // Orientation no longer reflects reality; ensure it re-applies after wall exit.
        currentOrientation = null
        com.remotedisplay.player.player.stats.StatsRegistry.screen = "wall"
        Log.i("MainActivity", "Wall transform: size=${lp.width}x${lp.height} tx=${rootView.translationX} ty=${rootView.translationY}")
        lastWallConfig = cfg
        applyRenderTargets()
        if (::mediaPlayer.isInitialized) mediaPlayer.stageChanged()
    }

    private fun setupServiceCallbacks() {
        wsService?.onPlaylistUpdate = { data -> onPayload(data) }

        wsService?.onContentDelete = { contentId -> onContentDeleted(contentId) }

        wsService?.onScreenshotRequest = {
            // Handled by service now
        }

        wsService?.onRemoteStart = {
            // Handled by service now
        }

        // Provide screenshot callback to service (composite capture on main thread).
        // Capture the window content (not just rootView) so the reparented #109 PiP layer
        // is included in remote-view screenshots.
        wsService?.onCaptureScreenshot = {
            screenshotCapture.captureView(captureRoot, 40)
        }

        wsService?.onRemoteStop = {
            remoteStreaming = false
            stopScreenshotStreaming()
        }

        wsService?.onRemoteTouch = { x, y, action ->
            when (action) {
                "tap" -> touchInjector.injectTap(rootView, x, y)
                "down" -> touchInjector.injectDown(rootView, x, y)
                "move" -> touchInjector.injectMove(rootView, x, y)
                "up" -> touchInjector.injectUp(rootView, x, y)
            }
        }

        wsService?.onRemoteKey = { _ ->
            // Key injection handled in WebSocketService directly
        }

        wsService?.onCommand = { type, payload ->
            Log.i("MainActivity", "Command received: $type")
            when (type) {
                // Ref 50 Stage A: "reboot" now does an actual unattended restart when we hold
                // Device Owner, via DevicePolicyManager.reboot(admin) (API 24+, Device-Owner-only,
                // no confirmation UI) - same isDeviceOwner()/ComponentName pattern KioskLockdown
                // already uses for its DPM calls. dpm.reboot() throws if there's an active phone
                // call in progress (relevant here since Ref 44 gives this device a telephony/SIM
                // stack) - caught and logged explicitly, then falls back to the power dialog
                // rather than silently doing nothing.
                //
                // "shutdown" deliberately stays on the power-dialog fallback permanently:
                // DevicePolicyManager has no public Device-Owner shutdown API at all (Android
                // doesn't expose one, by design - a powered-off device can't be remotely
                // recovered/re-woken the way a rebooted one can), so there is no unattended path
                // to build here. Same for "power_menu", which is explicitly the human-in-the-loop
                // option. Non-Device-Owner devices also always fall through to this path.
                "reboot" -> {
                    if (com.remotedisplay.player.service.DeviceAdminReceiver.isDeviceOwner(this@MainActivity)) {
                        try {
                            val dpm = getSystemService(Context.DEVICE_POLICY_SERVICE) as android.app.admin.DevicePolicyManager
                            val admin = ComponentName(this@MainActivity, com.remotedisplay.player.service.DeviceAdminReceiver::class.java)
                            dpm.reboot(admin)
                            Log.i("MainActivity", "dpm.reboot() invoked - unattended restart in progress")
                        } catch (e: Throwable) {
                            Log.e("MainActivity", "dpm.reboot() failed (${e.message}) - falling back to power dialog")
                            showPowerDialogOrKeyeventFallback()
                        }
                    } else {
                        Log.w("MainActivity", "reboot requested but Device Owner not held - falling back to power dialog")
                        showPowerDialogOrKeyeventFallback()
                    }
                }
                "shutdown", "power_menu" -> {
                    showPowerDialogOrKeyeventFallback()
                }
                "screen_off" -> {
                    thread {
                        try {
                            Runtime.getRuntime().exec(arrayOf("input", "keyevent", "26")).waitFor() // POWER key
                        } catch (e: Exception) {
                            Log.e("MainActivity", "Screen off failed: ${e.message}")
                        }
                    }
                }
                "screen_on" -> {
                    thread {
                        try {
                            Runtime.getRuntime().exec(arrayOf("input", "keyevent", "224")).waitFor() // WAKEUP key
                        } catch (e: Exception) {
                            Log.e("MainActivity", "Screen on failed: ${e.message}")
                        }
                    }
                }
                "launch" -> {
                    val intent = android.content.Intent(this@MainActivity, MainActivity::class.java).apply {
                        addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    }
                    startActivity(intent)
                }
                "update" -> {
                    Log.i("MainActivity", "Force update check triggered")
                    if (::updateChecker.isInitialized) updateChecker.checkForUpdate()
                }
                "refresh" -> {
                    wsService?.connect()
                }
                "clear_cache" -> clearUnusedContent()
                // #109 debug: toggle the PiP magenta-box + geometry logging (default off).
                // device:command {type:"pip_debug", payload:{enabled:true}}.
                "pip_debug" -> {
                    val on = payload?.optBoolean("enabled", false) ?: false
                    if (::pipOverlay.isInitialized) pipOverlay.pipDebug = on
                    Log.i("MainActivity", "PiP debug ${if (on) "ENABLED" else "disabled"}")
                }
                // Ref 35 Stage C: the deliberate trigger for USB + kiosk (lock task)
                // lockdown - never automatic just because the device happens to hold
                // Device Owner. Applies the DevicePolicyManager-level policy, then enters
                // lock task mode immediately (we're already the foreground Activity
                // handling this command).
                "enable_kiosk_lockdown" -> {
                    val applied = com.remotedisplay.player.service.KioskLockdown.enable(this@MainActivity)
                    if (applied) {
                        com.remotedisplay.player.service.KioskLockdown.enterLockTaskIfNeeded(this@MainActivity)
                    }
                    Log.i("MainActivity", "enable_kiosk_lockdown -> applied=$applied")
                }
                // Ref 35 Stage C: the day-to-day "turn kiosk mode back off" path - distinct
                // from, and much lighter than, the emergency clearDeviceOwnerApp() debug
                // trigger. Exits lock task mode first (must happen from this pinned
                // Activity), then reverses the DPM-level policy.
                "disable_kiosk_lockdown" -> {
                    com.remotedisplay.player.service.KioskLockdown.exitLockTaskIfActive(this@MainActivity)
                    val reversed = com.remotedisplay.player.service.KioskLockdown.disable(this@MainActivity)
                    Log.i("MainActivity", "disable_kiosk_lockdown -> reversed=$reversed")
                }
            }
        }

        wsService?.onWallSync = { data -> if (::wallController.isInitialized) wallController.onSync(data) }
        wsService?.onWallSyncRequest = { data -> if (::wallController.isInitialized) wallController.onSyncRequest(data) }

        // #109: PiP overlay show/clear (posted to the main thread by the service).
        wsService?.onPipShow = { data -> if (::pipOverlay.isInitialized) pipOverlay.show(data) }
        wsService?.onPipClear = { data -> if (::pipOverlay.isInitialized) pipOverlay.clearFrom(data) }

        // #129: real-time mute. Apply immediately if the toggled item is the one playing now;
        // otherwise it's already persisted server-side and lands via the next playlist update.
        wsService?.onMuteChanged = { data ->
            val contentId = if (data.isNull("content_id")) "" else data.optString("content_id", "")
            val current = playlistController.currentContentId ?: ""
            if (contentId.isNotEmpty() && contentId == current && ::mediaPlayer.isInitialized) {
                mediaPlayer.setVideoMuted(data.optBoolean("muted", false))
            }
        }

        wsService?.onRegistered = { _ ->
            if (!showingDownloadStatus && !PlaylistSwitcher.isSuspended(switcher.showing)) hideStatus()
        }

        wsService?.onUnpaired = {
            Log.w("MainActivity", "Device removed from server, going to provisioning")
            config.clearPlaylistCache()
            handler.post {
                startActivity(Intent(this, ProvisioningActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
                })
                finish()
            }
        }
    }

    // ---- Ref 39: playlist payloads (live and restored) -----------------------------------

    // A payload from the server (main thread).
    private fun onPayload(data: JSONObject) {
        try {
            // Organization name for the video intro screen - present regardless of
            // suspended state. Persisted so an offline restart still has it.
            val orgName = if (data.isNull("organization_name")) null else data.optString("organization_name", "").ifEmpty { null }
            if (orgName != null && orgName != config.organizationName) config.organizationName = orgName
            if (::introScreen.isInitialized) introScreen.organizationName = orgName ?: config.organizationName.ifEmpty { null }

            // Saved for the next start, and decides whether it can be shown yet.
            val wasHolding = switcher.isHolding
            val payload = switcher.receive(data)
            contentCache.protectedIds = switcher.contentIds()

            // Ref 38: the dashboard's render_mode for this screen (servers before Ref 38 don't
            // send it: nothing changes). A change restarts the player screen once to apply it.
            if (data.has("render_mode") && !data.isNull("render_mode") && applyRenderModeFromServer(data.optString("render_mode", ""))) return

            if (switcher.isHolding && !wasHolding) {
                Log.i("MainActivity", "Nothing of the new playlist is stored yet, playing the previous one until it is")
                handler.removeCallbacks(holdCheck)
                handler.postDelayed(holdCheck, HOLD_CHECK_MS)
            }
            show(payload)
            checkHeldContentDeleted()
            if (!PlaylistSwitcher.isSuspended(data)) fetchContent(data.getJSONArray("assignments"))
        } catch (e: Exception) {
            Log.e("MainActivity", "Playlist update error: ${e.message}")
        }
    }

    // Put a payload on screen. The same path for a live update, a restored one and the switch
    // from the previous playlist. Showing the same payload again changes nothing on screen.
    private fun show(data: JSONObject) {
        if (isDestroyed) return
        // Account suspended (trial expired / over limit): everything stops.
        if (PlaylistSwitcher.isSuspended(data)) {
            stopFullScreen()
            zoneManager?.cleanup()
            wallController.exit()
            showStatus("${data.optString("message", "Account Suspended")}\n${data.optString("detail", "Please upgrade your plan.")}")
            return
        }
        val assignments = data.getJSONArray("assignments")

        // Ref 46: how full-screen images and videos fit. Part of the saved payload, so an
        // offline restart keeps it; missing from older servers and payloads = whole image.
        mediaPlayer.setFitMode(com.remotedisplay.player.util.Fit.parse(data.optString("fit_mode", ""), com.remotedisplay.player.util.Fit.CONTAIN))

        // #74/#75: device-effective IANA timezone for per-item schedule evaluation
        val effectiveTz = timezoneOf(data)
        playlistController.setTimezone(effectiveTz)
        zoneManager?.setTimezone(effectiveTz)

        // Video-wall mode takes precedence over orientation + multi-zone: the wall is
        // fullscreen, and WallController owns the root-view slice transform and the
        // leader/follower role. Everything runs directly (main thread), so an error in a
        // restored payload is caught by restorePlaylist() instead of crashing later.
        val wallObj = if (data.isNull("wall_config")) null else data.optJSONObject("wall_config")
        if (wallObj != null) {
            com.remotedisplay.player.util.DebugLog.i("Player", "Layout: VIDEO-WALL (${assignments.length()} assignments)")
            if (zoneManager?.hasZones() == true) zoneManager?.cleanup()
            wallController.apply(parseWallConfig(wallObj))
            playlistController.updatePlaylist(assignments)
        } else {
        wallController.exit()
        applyOrientation(data.optString("orientation", "landscape"))

        // Check for multi-zone layout
        val layoutObj = if (data.isNull("layout")) null else data.optJSONObject("layout")
        val layoutZones = layoutObj?.optJSONArray("zones")

        if (layoutZones != null && layoutZones.length() > 1) {
            // Multi-zone mode - use ZoneManager
            val layoutId = layoutObj?.optString("id", "") ?: ""
            val currentLayoutId = zoneManager?.currentLayoutId

            // Signature of what the zones show: content, zone, widget, order, duration,
            // mute, schedules and file/URL (ZoneSig), so any of those changes reaches the
            // zones. ZoneManager then restarts only the zones whose items changed.
            val assignmentSig = com.remotedisplay.player.player.ZoneSig.all(assignments)
            val changed = assignmentSig != zoneManager?.lastAssignmentSig

            com.remotedisplay.player.util.DebugLog.i("Player", "Layout: MULTI-ZONE (${layoutZones.length()} zones, layout=$layoutId), ${assignments.length()} assignments")
            if (zoneManager?.hasZones() != true || layoutId != currentLayoutId) {
                Log.i("MainActivity", "Multi-zone layout with ${layoutZones.length()} zones (layout=$layoutId, was=$currentLayoutId)")
                hideStatus()
                stopFullScreen()
                playerView.visibility = View.GONE
                surfacePlayerView?.visibility = View.GONE
                imageView.visibility = View.GONE
                zoneManager?.setupZones(layoutZones, layoutId)
                zoneManager?.renderAssignments(assignments, config.serverUrl, contentCache)
                zoneManager?.lastAssignmentSig = assignmentSig
            } else if (changed) {
                Log.i("MainActivity", "Multi-zone assignments changed, re-rendering")
                zoneManager?.renderAssignments(assignments, config.serverUrl, contentCache)
                zoneManager?.lastAssignmentSig = assignmentSig
            } else {
                Log.i("MainActivity", "Multi-zone unchanged, skipping")
            }
        } else {
            // Single-zone mode - use PlaylistController (existing behavior)
            com.remotedisplay.player.util.DebugLog.i("Player", "Layout: SINGLE/FULLSCREEN (${layoutZones?.length() ?: 0} zones), ${assignments.length()} assignments")
            if (zoneManager?.hasZones() == true) zoneManager?.cleanup()
            playlistController.updatePlaylist(assignments)
        }
        } // end else (not a video wall)

        if (com.remotedisplay.player.player.render.RenderSettings.auto) {
            lastAssignments = assignments
            matchDisplayMode(assignments)
        }
        resumePlayback()
        if (showingDownloadStatus) playlistController.leaveUnstoredItem()
    }

    // Start full-screen playback if it isn't running, but only when full screen (or a wall)
    // owns the display: behind zones it would play hidden items with audible sound.
    private fun resumePlayback() {
        if (isDestroyed || zoneManager?.hasZones() == true || PlaylistSwitcher.isSuspended(switcher.showing)) return
        playlistController.startIfNeeded()
    }

    // Restore the saved playlist so it plays at once, also offline, with its layout, wall,
    // orientation and timezone. Catches Throwable (not just Exception) so an OOM or a corrupt
    // entry can't kill the app before the WebSocket connects; RestoreGuard covers a crash that
    // comes later. If the cache is unusable the server will resend on connect.
    private fun restorePlaylist() {
        try {
            val latest = config.cachedPlaylist
            val previous = config.previousPlaylist
            if (latest.isEmpty() && previous.isEmpty()) return
            val prefs = getSharedPreferences("remote_display", MODE_PRIVATE)
            // commit(): a crash right after must find the count on disk.
            val guard = RestoreGuard(
                load = { prefs.getInt("restore_attempts", 0) },
                save = { prefs.edit().putInt("restore_attempts", it).commit() }
            )
            if (!guard.begin()) {
                Log.w("MainActivity", "Restoring the cached playlist didn't survive several launches, skipping it this time")
                return
            }
            restoreGuard = guard
            handler.postDelayed({ guard.survived() }, RestoreGuard.SURVIVED_AFTER_MS)

            val payload = switcher.restore(latest, previous) ?: throw IllegalStateException("cached playlist unreadable")
            contentCache.protectedIds = switcher.contentIds()
            Log.i("MainActivity", "Restoring cached playlist (previous kept: ${switcher.isHolding})")
            show(payload)
            if (switcher.isHolding) handler.postDelayed(holdCheck, HOLD_CHECK_MS)
        } catch (e: Throwable) {
            Log.w("MainActivity", "Failed to restore cached playlist, clearing cache: ${e.message}")
            try { config.clearPlaylistCache() } catch (_: Throwable) {}
            switcher.clear()
            contentCache.protectedIds = emptySet()
            try { stopFullScreen(); zoneManager?.cleanup() } catch (_: Throwable) {}
        }
    }

    // While the previous playlist is kept: switch to the new one as soon as it can play.
    private fun switchIfReady() {
        try {
            val payload = switcher.recheck() ?: return
            Log.i("MainActivity", "Switching to the new playlist")
            contentCache.protectedIds = switcher.contentIds()
            show(payload)
        } catch (e: Exception) {
            Log.e("MainActivity", "Playlist switch error: ${e.message}")
        }
    }

    // Content deleted on the server: gone from the screen, the cache and both saved payloads.
    private fun onContentDeleted(contentId: String) {
        contentCache.deleteContent(contentId)
        try {
            val payload = switcher.removeContent(contentId) ?: return
            contentCache.protectedIds = switcher.contentIds()
            show(payload)
        } catch (e: Exception) {
            Log.e("MainActivity", "Content delete error: ${e.message}")
        }
    }

    // A deletion that happened while this display was offline isn't sent again, and content only
    // the kept playlist uses isn't in the server's payload. Ask once per connection.
    private fun checkHeldContentDeleted() {
        val ids = switcher.heldOnlyIds()
        if (ids.isEmpty()) return
        val key = "${wsService?.registrations}|${ids.sorted()}"
        if (key == deletionsCheckedFor) return
        deletionsCheckedFor = key
        val serverUrl = config.serverUrl
        thread {
            var complete = true
            for (id in ids) when (contentCache.isDeletedOnServer(serverUrl, id)) {
                true -> handler.post { onContentDeleted(id) }
                null -> complete = false
                false -> {}
            }
            if (!complete) handler.post { if (deletionsCheckedFor == key) deletionsCheckedFor = null }
        }
    }

    // Ref 53: "Clear cache" in the dashboard. While it isn't known what this display needs
    // (nothing received or restored yet, or suspended), nothing is deleted.
    private fun clearUnusedContent() {
        if (switcher.latest == null || PlaylistSwitcher.isSuspended(switcher.latest)) {
            Log.w("MainActivity", "clear_cache ignored: no playlist known")
            wsService?.sendDeviceEvent("cache_clear_skipped")
            return
        }
        thread {
            val freed = contentCache.clearUnused()
            wsService?.sendDeviceEvent("cache_cleared", "${freed / (1024 * 1024)} MB")
            wsService?.sendTelemetryNow()
        }
    }

    private fun payloadState(data: JSONObject): PayloadState {
        val tz = timezoneOf(data)
        val now = System.currentTimeMillis()
        val auto = com.remotedisplay.player.player.render.RenderSettings.auto
        return PayloadState.of(
            PlaylistItem.listOf(data.getJSONArray("assignments")),
            active = { it.schedules.isEmpty() || ScheduleEval.isItemActiveNow(it.schedules, now, tz) },
            stored = { isStored(it) },
            decodable = { !auto || unplayableReason(it) == null }
        )
    }

    private fun timezoneOf(data: JSONObject): String? =
        if (data.isNull("timezone")) null else data.optString("timezone", "").ifEmpty { null }

    private fun isStored(item: PlaylistItem): Boolean = !item.needsFile || contentCache.hasStoredCopy(item.contentId)

    private fun stopFullScreen() {
        playGen++
        showingDownloadStatus = false
        // A video still in its intro would otherwise start behind what replaces it when the
        // intro ends, and its end would advance the stopped playlist.
        introScreen.cancel()
        if (::mediaPlayer.isInitialized) mediaPlayer.stop()
        playlistController.stop()
    }

    // Nothing to show full screen: clear the last frame and say why.
    private fun showIdleStatus(message: String) {
        playGen++
        showingDownloadStatus = false
        introScreen.cancel()
        if (::mediaPlayer.isInitialized) mediaPlayer.stop()
        showStatus(message)
    }

    // Download any missing local content (skip remote URLs), then reclaim space. Runs on every
    // playlist sync (~60s), so a failed download is tried again.
    private fun fetchContent(assignments: JSONArray) {
        thread {
            for (i in 0 until assignments.length()) {
                val item = assignments.getJSONObject(i)
                // Widget assignments have no downloadable content file - skip
                // (also avoids getString throwing on a null content_id).
                val widgetId = if (item.isNull("widget_id")) "" else item.optString("widget_id", "")
                if (widgetId.isNotEmpty()) continue
                val contentId = if (item.isNull("content_id")) "" else item.optString("content_id", "")
                if (contentId.isEmpty()) continue
                val filename = item.optString("filename", "content")
                // org.json's optString(name, null) COERCES a JSON null to the string
                // "null" (not a Kotlin null), so `!remoteUrl.isNullOrEmpty()` was true for
                // every local-content item and this loop skipped the download entirely -
                // proactive prefetch never fetched anything. Mirror PlaylistController's
                // parse: real null only when the key is JSON null or absent/empty.
                val remoteUrl = if (item.isNull("remote_url")) null else item.optString("remote_url", "").ifEmpty { null }

                // Skip remote URL content - it streams directly
                if (!remoteUrl.isNullOrEmpty()) {
                    wsService?.sendContentAck(contentId, "ready")
                    continue
                }

                // Ref 38 (PR D): pass the file the playlist names, so a replaced file
                // (same content id, new filepath) is fetched again.
                val filepath = if (item.isNull("filepath")) null else item.optString("filepath", "").ifEmpty { null }
                val fileSize = item.optLong("file_size", 0)
                if (!contentCache.isContentCached(contentId, filepath, fileSize)) {
                    Log.i("MainActivity", "Downloading content: $filename")
                    var downloaded = false
                    for (attempt in 1..3) {
                        val file = contentCache.downloadContent(config.serverUrl, contentId, filename, filepath, fileSize)
                        if (file != null) {
                            wsService?.sendContentAck(contentId, "ready")
                            downloaded = true
                            break
                        }
                        // Ref 53: it doesn't fit. Tried again at the next sync, without the network.
                        if (contentCache.isOutOfRoom(contentId)) break
                        Log.w("MainActivity", "Download attempt $attempt failed for $filename")
                        if (attempt < 3) Thread.sleep(2000L * attempt)
                    }
                    if (!downloaded) wsService?.sendContentAck(contentId, "failed")
                }
            }

            // Ref 39: also when nothing new was downloaded (e.g. another app filled the disk).
            // Everything the current and the kept playlist need is in contentCache.protectedIds.
            contentCache.enforceStorageLimit()
            com.remotedisplay.player.util.WebCache.keepBounded(applicationContext)

            handler.post { resumePlayback() }
        }
    }

    private fun playItem(item: PlaylistItem) {
        val gen = ++playGen
        hideStatus()
        showingDownloadStatus = false
        com.remotedisplay.player.util.DebugLog.i("Player", "playItem: ${item.filename} mime=${item.mimeType} widget=${item.widgetId ?: "-"} zone=fullscreen")

        // Widget content - render fullscreen in a WebView (single-zone / fullscreen
        // layouts; multi-zone widgets go through ZoneManager). Previously unhandled,
        // so widgets were blank/broken in default-fullscreen and the fullscreen template.
        if (item.isWidget) {
            val url = "${config.serverUrl}/api/widgets/${item.widgetId}/render"
            Log.i("MainActivity", "Playing widget fullscreen: $url")
            mediaPlayer.showWidget(url)
            wsService?.sendPlaybackState(item.contentId.ifEmpty { item.widgetId ?: "" }, 0f)
            return
        }

        // YouTube content - play in WebView
        if (item.mimeType == "video/youtube" && !item.remoteUrl.isNullOrEmpty()) {
            Log.i("MainActivity", "Playing YouTube: ${item.remoteUrl}")
            introScreen.show { mediaPlayer.playYoutube(item.remoteUrl!!, item.durationSec, item.muted) }
            wsService?.sendPlaybackState(item.contentId, 0f)
            return
        }

        // Remote URL content - stream directly, no download
        if (item.isRemote) {
            Log.i("MainActivity", "Playing remote content: ${item.remoteUrl}")
            if (item.mimeType.startsWith("video/")) {
                introScreen.show { mediaPlayer.playVideoFromUrl(item.remoteUrl!!, item.muted) }
            } else if (item.mimeType.startsWith("image/")) {
                mediaPlayer.showImageFromUrl(item.remoteUrl!!)
            }
            wsService?.sendPlaybackState(item.contentId, 0f)
            return
        }

        // Local content requires a real content_id to look up or download - a null/
        // empty one from the server (e.g. a bad content record) would otherwise 404
        // against /api/content//file, or silently resolve to whatever unrelated file
        // ContentCache happens to have cached for a different item. Fail loudly and
        // skip instead of misplaying or retry-looping on a doomed request.
        if (item.contentId.isEmpty()) {
            Log.e("MainActivity", "Skipping ${item.filename}: empty content_id from server")
            showStatus("Content error: ${item.filename}")
            handler.postDelayed({ playlistController.next() }, 3000)
            return
        }

        // Local content - download if not cached
        val itemPath = item.filepath.ifEmpty { null }
        val file = contentCache.getCachedFile(item.contentId, itemPath, item.fileSize)
        if (file == null) {
            // Ref 38 (PR D): a replaced file isn't stored yet. Play the copy we have (the old
            // file) and fetch the new one in the background; onFileStored() switches to it.
            // "Downloading" is only for an item with no stored copy at all.
            val stored = contentCache.getStoredCopy(item.contentId)
            if (stored != null) {
                Log.i("MainActivity", "Playing the stored copy of ${item.filename} until its new file is stored")
                staleContentId = item.contentId
                fetchInBackground(item)
                playFile(item, stored)
                return
            }
            Log.w("MainActivity", "Content not cached: ${item.contentId}, downloading...")
            // Stop any prior video so the frozen last frame doesn't sit behind the overlay,
            // and keep the status pinned through the periodic re-register (see the flag).
            if (::mediaPlayer.isInitialized) mediaPlayer.stop()
            showingDownloadStatus = true
            showStatus(if (contentCache.isOutOfRoom(item.contentId)) getString(R.string.not_enough_storage) else "Downloading ${item.filename}...")
            thread {
                val downloaded = contentCache.downloadContent(config.serverUrl, item.contentId, item.filename, itemPath, item.fileSize)
                handler.post {
                    if (gen != playGen) return@post // another item, or nothing, is showing now
                    showingDownloadStatus = false
                    // Zones took the screen while this downloaded: don't play it behind them.
                    if (!playlistController.isPlaying) { hideStatus(); return@post }
                    if (downloaded != null) {
                        hideStatus()
                        playFile(item, downloaded)
                    } else if (contentCache.isOutOfRoom(item.contentId)) {
                        // Ref 53: still waiting, so another item takes over once it is stored.
                        showingDownloadStatus = true
                        showStatus(getString(R.string.not_enough_storage))
                        handler.postDelayed({ if (gen == playGen) playlistController.next() }, NO_ROOM_RETRY_MS)
                    } else {
                        showStatus("Download failed: ${item.filename}")
                        handler.postDelayed({ if (gen == playGen) playlistController.next() }, 3000)
                    }
                }
            }
            return
        }

        if (staleContentId == item.contentId) staleContentId = null
        playFile(item, file)
    }

    // Ref 38 (PR D): fetch an item's current file without touching the screen (the prefetch
    // loop may already be on it; ContentCache serializes per content id).
    private fun fetchInBackground(item: PlaylistItem) {
        if (item.contentId.isEmpty() || item.isRemote) return
        if (!backgroundFetches.add(item.contentId)) return // one at a time per item (each replay asks)
        thread {
            try { contentCache.downloadContent(config.serverUrl, item.contentId, item.filename, item.filepath.ifEmpty { null }, item.fileSize) }
            finally { backgroundFetches.remove(item.contentId) }
        }
    }

    // The file of the item on screen was replaced: switch now if the new file is already
    // stored, else keep playing and switch when it is (onFileStored).
    private fun onCurrentFileChanged(item: PlaylistItem) {
        if (contentCache.isContentCached(item.contentId, item.filepath.ifEmpty { null }, item.fileSize)) {
            staleContentId = null
            playlistController.restartCurrentItem()
        } else {
            staleContentId = item.contentId
            fetchInBackground(item)
        }
    }

    // A file was fully stored. If full screen is showing an older copy of it, switch to it;
    // zones showing an older copy (or streaming it) switch too.
    private fun onFileStored(contentId: String, filepath: String?) {
        val cur = playlistController.currentItem
        if (staleContentId == contentId && cur != null && cur.contentId == contentId &&
            (filepath == null || cur.filepath.isEmpty() || cur.filepath == filepath)) {
            Log.i("MainActivity", "New file of ${cur.filename} stored, switching to it")
            staleContentId = null
            playlistController.restartCurrentItem()
        }
        zoneManager?.onFileStored(contentId, filepath)
        // Ref 39: the new playlist can take over, or full screen can stop waiting for a download.
        if (switcher.isHolding) switchIfReady()
        else if (showingDownloadStatus) playlistController.leaveUnstoredItem()
        // Ref 38 (auto): a newly stored video's format may change the display mode the playlist needs.
        if (com.remotedisplay.player.player.render.RenderSettings.auto) lastAssignments?.let { matchDisplayMode(it) }
    }

    private fun playFile(item: PlaylistItem, file: java.io.File) {
        if (item.mimeType.startsWith("video/")) {
            introScreen.show { if (::mediaPlayer.isInitialized) mediaPlayer.playVideo(file, item.muted) }
        } else if (item.mimeType.startsWith("image/")) {
            mediaPlayer.showImage(file)
        }

        // Report playback state
        wsService?.sendPlaybackState(item.contentId, 0f)
    }

    /** The human-in-the-loop path shared by "shutdown"/"power_menu" always, and by "reboot"
     *  whenever Device Owner isn't held or dpm.reboot() itself fails: shows the stock Android
     *  power dialog (via the accessibility service), or as a last resort simulates a physical
     *  long-press of the power key. Either way a human still has to tap the dialog. */
    private fun showPowerDialogOrKeyeventFallback() {
        val svc = com.remotedisplay.player.service.PowerAccessibilityService.instance
        if (svc != null) {
            svc.showPowerDialog()
            Log.i("MainActivity", "Power dialog shown via accessibility")
        } else {
            Log.w("MainActivity", "Accessibility service not enabled - trying fallback")
            thread {
                try { Runtime.getRuntime().exec(arrayOf("input", "keyevent", "--longpress", "26")).waitFor() } catch (_: Exception) {}
            }
        }
    }

    private fun showStatus(message: String) {
        statusOverlay.visibility = View.VISIBLE
        statusText.text = message
    }

    private fun hideStatus() {
        statusOverlay.visibility = View.GONE
    }

    private fun captureAndSendScreenshot() {
        Log.i("MainActivity", "Capturing screenshot")
        if (screenshotCapture.autoCapture != null) {
            // Ref 38 (auto): PixelCopy waits off the main thread; the view-tree steps hop back to it.
            thread {
                val b64 = screenshotCapture.captureView(captureRoot, 40)
                if (b64 != null) wsService?.sendScreenshot(b64) else Log.e("MainActivity", "Screenshot capture returned null!")
            }
            return
        }
        val base64 = screenshotCapture.captureView(captureRoot, 40)
        if (base64 != null) {
            Log.i("MainActivity", "Screenshot captured, size=${base64.length} chars, sending...")
            wsService?.sendScreenshot(base64)
        } else {
            Log.e("MainActivity", "Screenshot capture returned null!")
        }
    }

    private fun startScreenshotStreaming() {
        stopScreenshotStreaming()
        screenshotStreamRunnable = object : Runnable {
            override fun run() {
                if (remoteStreaming) {
                    captureAndSendScreenshot()
                    handler.postDelayed(this, 1000) // ~1 FPS
                }
            }
        }
        handler.post(screenshotStreamRunnable!!)
    }

    private fun stopScreenshotStreaming() {
        screenshotStreamRunnable?.let { handler.removeCallbacks(it) }
        screenshotStreamRunnable = null
    }

    private fun handleRemoteKey(keycode: String) {
        // Use shell `input keyevent` for system keys (HOME, BACK, etc.)
        // This works from the app process on most Android TV devices
        thread {
            try {
                val code = when (keycode) {
                    "KEYCODE_HOME" -> "3"
                    "KEYCODE_BACK" -> "4"
                    "KEYCODE_MENU" -> "82"
                    "KEYCODE_VOLUME_UP" -> "24"
                    "KEYCODE_VOLUME_DOWN" -> "25"
                    "KEYCODE_DPAD_UP" -> "19"
                    "KEYCODE_DPAD_DOWN" -> "20"
                    "KEYCODE_DPAD_LEFT" -> "21"
                    "KEYCODE_DPAD_RIGHT" -> "22"
                    "KEYCODE_DPAD_CENTER" -> "23"
                    "KEYCODE_ENTER" -> "66"
                    "KEYCODE_POWER" -> "26"
                    else -> return@thread
                }
                Log.i("MainActivity", "Injecting key: $keycode ($code)")
                val process = Runtime.getRuntime().exec(arrayOf("input", "keyevent", code))
                process.waitFor()
                Log.i("MainActivity", "Key injection result: ${process.exitValue()}")
            } catch (e: Exception) {
                Log.e("MainActivity", "Key injection failed: ${e.message}")
            }
        }
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        // Don't exit the app on back press - this is a kiosk/signage app
        Log.i("MainActivity", "Back press intercepted (kiosk mode)")
    }

    private fun isAccessibilityEnabled(): Boolean {
        val am = getSystemService(Context.ACCESSIBILITY_SERVICE) as AccessibilityManager
        val myComponent = ComponentName(this, com.remotedisplay.player.service.PowerAccessibilityService::class.java)
        return am.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK).any {
            it.resolveInfo.serviceInfo.let { si -> ComponentName(si.packageName, si.name) == myComponent }
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        // Home press brings us back - just re-apply immersive mode
        Log.i("MainActivity", "onNewIntent - returning to foreground")
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
            View.SYSTEM_UI_FLAG_FULLSCREEN or
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
            View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
            View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
            View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
        )
    }

    // ---- Ref 38 (rendering) ------------------------------------------------------------

    // Auto only: the SurfaceView player next to the TextureView one, PixelCopy screenshots,
    // display mode matching and the session fallback hooks.
    private fun setupAutoRendering() {
        val sv = layoutInflater.inflate(R.layout.player_surface, rootView as ViewGroup, false) as PlayerView
        val parent = rootView as ViewGroup
        parent.addView(sv, parent.indexOfChild(playerView) + 1)
        surfacePlayerView = sv
        mediaPlayer.attachSurfaceView(sv)
        mediaPlayer.onSurfaceError = { code -> onSurfaceFailure("player error $code on SurfaceView", code) }
        mediaPlayer.onSurfaceReady = { com.remotedisplay.player.player.render.RenderSettings.fallback.success() }
        screenshotCapture.autoCapture = com.remotedisplay.player.remote.FrameCapture(
            overlays = { listOf(introImageView, statusOverlay, pipLayout, statsLayer) },
            videoLabel = {
                com.remotedisplay.player.player.stats.StatsRegistry.trackers.firstOrNull { it.isActive() }?.snapshot()
                    ?.let { s -> listOfNotNull(s.item, s.formatLabel()).joinToString(", ") }
            },
            onCopyFailure = { handler.post { onSurfaceFailure("screenshot copy failed twice", null) } }
        )
        displayModeController = com.remotedisplay.player.player.render.DisplayModeController(this)
        com.remotedisplay.player.util.DebugLog.i("Render", "render_mode=auto (SurfaceView where safe, display matching, decoder checks)")
        applyRenderTargets()
    }

    // Stores the dashboard's render_mode; true when it differs from the running mode (the
    // activity is then recreated, which reads it again in onCreate). Same mode: no-op.
    private fun applyRenderModeFromServer(raw: String): Boolean {
        val wanted = com.remotedisplay.player.player.render.RenderMode.parse(raw)
        com.remotedisplay.player.player.render.RenderSettings.store(this, wanted)
        val running = com.remotedisplay.player.player.render.RenderSettings.mode
        if (wanted == running) return false
        com.remotedisplay.player.util.DebugLog.i("Render", "render_mode ${running.wire} -> ${wanted.wire} (dashboard); restarting the player screen to apply it")
        wsService?.sendDeviceEvent("render_mode_changed", "${running.wire} -> ${wanted.wire}")
        handler.post { recreate() }
        return true
    }

    // Full screen: SurfaceView or TextureView for the current stage (RenderPolicy). No-op in legacy.
    private fun applyRenderTargets() {
        if (!com.remotedisplay.player.player.render.RenderSettings.auto || !::mediaPlayer.isInitialized) return
        val kind = com.remotedisplay.player.player.render.RenderPolicy.fullScreen(
            com.remotedisplay.player.player.render.RenderSettings.mode, Build.VERSION.SDK_INT,
            com.remotedisplay.player.player.stats.StatsRegistry.screen,
            com.remotedisplay.player.player.render.RenderSettings.fallback.tripped
        )
        mediaPlayer.useSurface(kind == com.remotedisplay.player.player.render.SurfaceKind.SURFACE)
    }

    // A SurfaceView error. After repeated ones the session moves to TextureView for good.
    private fun onSurfaceFailure(reason: String, errorCode: Int?) {
        if (errorCode != null && !com.remotedisplay.player.player.render.SurfaceFallback.counts(errorCode)) return
        if (!com.remotedisplay.player.player.render.RenderSettings.fallback.record()) return
        com.remotedisplay.player.util.DebugLog.w("Render", "SurfaceView fallback: $reason; using TextureView until the app restarts")
        wsService?.sendDeviceEvent("render_fallback", "SurfaceView errors ($reason); switched to TextureView for this session")
        applyRenderTargets()
        zoneManager?.refreshRenderTargets()
    }

    // Auto only: why a full-screen item can't play here (decoder), reported once per day.
    private fun unplayableReason(item: PlaylistItem): String? {
        if (item.isWidget || item.isRemote || !item.mimeType.startsWith("video/") || item.mimeType == "video/youtube") return null
        if (item.contentId.isEmpty()) return null
        val file = contentCache.getCachedFile(item.contentId, item.filepath.ifEmpty { null }, item.fileSize)
            ?: contentCache.getStoredCopy(item.contentId) ?: return null
        // Main thread: only a cached probe is used; an unprobed file plays and is probed in the background.
        val r = com.remotedisplay.player.player.render.PlaybackGate.check(file, contentCache.storedFilepath(item.contentId), item.filename)
        val reason = (r as? com.remotedisplay.player.player.render.GateResult.Skip)?.reason ?: return null
        com.remotedisplay.player.player.render.PlaybackGate.reportOnce(item.contentId, "${item.filename}: $reason") { t, m ->
            wsService?.trySendDeviceEvent(t, m) == true
        }
        return reason
    }

    // Auto only: read the stored videos' formats off the main thread, then ask for the
    // display mode they need (DisplayModeController throttles and skips no-op requests).
    private fun matchDisplayMode(assignments: JSONArray) {
        val controller = displayModeController ?: return
        thread {
            val videos = ArrayList<com.remotedisplay.player.player.render.VideoInfo>()
            for (i in 0 until assignments.length()) {
                val a = assignments.optJSONObject(i) ?: continue
                val mime = a.optString("mime_type", "")
                if (!mime.startsWith("video/") || mime == "video/youtube") continue
                if (!a.isNull("remote_url") && a.optString("remote_url", "").isNotEmpty()) continue
                if (a.isNull("content_id")) continue
                val cid = a.optString("content_id", "").ifEmpty { null } ?: continue
                val path = if (a.isNull("filepath")) null else a.optString("filepath", "").ifEmpty { null }
                val file = contentCache.getCachedFile(cid, path, a.optLong("file_size", 0)) ?: contentCache.getStoredCopy(cid) ?: continue
                val f = com.remotedisplay.player.player.render.VideoProbe.probe(file, contentCache.storedFilepath(cid)) ?: continue
                videos.add(com.remotedisplay.player.player.render.VideoInfo(f.width, f.height, f.fps, a.optInt("duration_sec", 10)))
            }
            handler.post { controller.apply(videos) }
        }
    }

    // MainActivity handles orientation|screenSize itself (as before) and, since Ref 38, also
    // smallestScreenSize|screenLayout|density, which a display mode switch can change.
    // Legacy: a change in those three recreates the activity exactly as the system did
    // before. Auto: the stage transform and zones are re-applied in place, so a 2160p switch
    // doesn't restart playback (a recreated window would drop the mode request again).
    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        val prev = lastConfig
        lastConfig = android.content.res.Configuration(newConfig)
        if (prev == null) return
        val diff = newConfig.diff(prev)
        val newlyHandled = android.content.pm.ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE or
            android.content.pm.ActivityInfo.CONFIG_SCREEN_LAYOUT or android.content.pm.ActivityInfo.CONFIG_DENSITY
        if ((diff and newlyHandled) == 0) return
        if (!com.remotedisplay.player.player.render.RenderSettings.auto) { recreate(); return }
        Log.i("MainActivity", "Display configuration changed (diff=0x${Integer.toHexString(diff)}), re-applying the stage")
        val wall = lastWallConfig
        if (wall != null) applyWallTransform(wall)
        else { val o = currentOrientation ?: "landscape"; currentOrientation = null; applyOrientation(o) }
        handler.post { zoneManager?.relayout() }
    }

    // Ref 53: memory is low (or the player is in the background). What is on screen stays.
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        releaseHidden("trim $level")
    }

    override fun onLowMemory() {
        super.onLowMemory()
        releaseHidden("low memory")
    }

    private fun releaseHidden(why: String) {
        if (!::mediaPlayer.isInitialized) return // closed before the player was set up
        Log.i("MainActivity", "Releasing what isn't on screen ($why)")
        mediaPlayer.trimMemory()
        introScreen.trimMemory()
    }

    override fun onDestroy() {
        remoteStreaming = false
        handler.removeCallbacks(holdCheck)
        restoreGuard?.survived() // closed normally: not a crash
        statsOverlay?.stop()
        displayLogger?.stop()
        zoneManager?.cleanup()
        if (::pipOverlay.isInitialized) pipOverlay.clear(null) // #109: tear down overlay WebView
        if (::mediaPlayer.isInitialized) {
            stopScreenshotStreaming()
            stopFullScreen() // else the playlist's timers would go on without a screen
            mediaPlayer.release()
        }
        if (bound) {
            try { unbindService(connection) } catch (_: Exception) {}
            bound = false
        }
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            )
        }
    }
}
