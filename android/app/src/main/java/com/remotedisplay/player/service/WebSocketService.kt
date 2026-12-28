package com.remotedisplay.player.service

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import com.remotedisplay.player.MainActivity
import com.remotedisplay.player.RemoteDisplayApp
import com.remotedisplay.player.data.PlayEventQueue
import com.remotedisplay.player.data.PlayEventRecord
import com.remotedisplay.player.data.ServerConfig
import com.remotedisplay.player.telemetry.DeviceInfo
import com.remotedisplay.player.telemetry.LocationProvider
import io.socket.client.Ack
import io.socket.client.IO
import io.socket.client.Socket
import org.json.JSONObject
import java.net.URI

class WebSocketService : Service() {

    private var socket: Socket? = null
    // #148 root-cause guard: the single-socket invariant. currentUrl + socketActive track the
    // ONE socket so connect() is idempotent across every entry point (boot, service start,
    // activity bind, foreground re-bind) — a re-bind can never open a duplicate. See
    // ConnectionGuard. socketActive == "connected OR Socket.IO is auto-reconnecting it".
    @Volatile private var socketActive = false
    @Volatile private var currentUrl: String? = null
    private var reopenRunnable: Runnable? = null
    // Nothing but device:register is sent until device:registered arrives on this connection.
    private val gate = RegistrationGate()
    private var registerRetry: Runnable? = null
    private var registerRetries = 0
    /** Changes every time a connection registers (not on a playlist refresh). */
    val registrations: Int get() = gate.registrations

    private fun canSend(): Boolean {
        val s = socket ?: return false
        return s.connected() && gate.isOpen(s)
    }
    private lateinit var config: ServerConfig
    private lateinit var deviceInfo: DeviceInfo
    // Same underlying SQLite file as MainActivity's instance (data/PlayEventQueue.kt) - this
    // one is only ever used to flush (read + delete), MainActivity's is what enqueues.
    private lateinit var playEventQueue: PlayEventQueue
    private val handler = Handler(Looper.getMainLooper())
    private var heartbeatRunnable: Runnable? = null
    private val binder = LocalBinder()

    // Playlist-refresh race guard: requestPlaylistRefresh() is called both on every
    // playlist advance (PlaylistController.next()) and every 4th heartbeat (~60s) - close
    // together those become two overlapping device:register calls. The server has no
    // per-device serialization on that handler, so their device:playlist-update responses
    // can arrive out of send order. refreshGeneration tags each refresh request;
    // lastAppliedGeneration + refreshInFlight let us drop stale responses and collapse
    // overlapping requests into one, instead of PlaylistController blindly applying
    // whatever update lands last.
    private val refreshGeneration = java.util.concurrent.atomic.AtomicLong(0)
    @Volatile private var lastAppliedGeneration = 0L
    @Volatile private var refreshInFlight = false
    private var refreshTimeoutRunnable: Runnable? = null

    companion object {
        // #148: backoff before re-opening the single socket after a disconnect that Socket.IO
        // does NOT auto-reconnect (io server/client disconnect) — never a blind immediate re-open.
        private const val RECONNECT_AFTER_EVICT_MS = 3000L
        // Safety net for refreshInFlight: if the server never answers (dropped connection,
        // server hang) don't wedge every future refresh forever.
        private const val REFRESH_TIMEOUT_MS = 10_000L
    }

    // Callbacks
    var onPaired: ((String, String) -> Unit)? = null
    var onUnpaired: (() -> Unit)? = null
    var onRegistered: ((String) -> Unit)? = null
    var onConnectionFailed: ((String) -> Unit)? = null
    var onPlaylistUpdate: ((JSONObject) -> Unit)? = null
    var onContentDelete: ((String) -> Unit)? = null
    var onScreenshotRequest: (() -> Unit)? = null
    var onRemoteStart: (() -> Unit)? = null
    var onRemoteStop: (() -> Unit)? = null
    var onRemoteTouch: ((Float, Float, String) -> Unit)? = null
    var onRemoteKey: ((String) -> Unit)? = null
    var onCommand: ((String, JSONObject?) -> Unit)? = null
    var onWallSync: ((JSONObject) -> Unit)? = null
    var onWallSyncRequest: ((JSONObject) -> Unit)? = null
    var onPipShow: ((JSONObject) -> Unit)? = null
    var onPipClear: ((JSONObject) -> Unit)? = null
    var onMuteChanged: ((JSONObject) -> Unit)? = null

    inner class LocalBinder : Binder() {
        fun getService(): WebSocketService = this@WebSocketService
    }

    override fun onBind(intent: Intent?): IBinder = binder

    private var wakeLock: android.os.PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        config = ServerConfig(this)
        deviceInfo = DeviceInfo(this)
        playEventQueue = PlayEventQueue(this)
        // #5: claim ONLY the mediaPlayback FGS type. The 2-arg startForeground
        // claims every manifest-declared type, and on Android 14+ claiming
        // mediaProjection without a consent token throws and kills the service at
        // boot (the "app won't run on newer Android" symptom). Screen capture has
        // its own mediaProjection-typed service (MediaProjectionService).
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
            startForeground(1, createNotification(), android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        } else {
            startForeground(1, createNotification())
        }

        // Keep CPU alive so the WebSocket connection stays alive in background
        val pm = getSystemService(POWER_SERVICE) as android.os.PowerManager
        wakeLock = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "RemoteDisplay:WebSocket")
        wakeLock?.acquire()

        // Ref 32: begin caching GPS fixes for telemetry. No-op without the location
        // permission or Play Services; re-attempted from sendHeartbeat() so a grant
        // made later in SetupActivity is picked up without a restart.
        LocationProvider.start(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // #148 single owner: the SERVICE owns the one connection. Idempotent (ConnectionGuard),
        // so a START_STICKY restart / re-delivery / boot start reuses a live socket and never
        // opens a duplicate. No-op until a server url is configured (provisioning).
        connect()
        return START_STICKY
    }

    // Wrap every Socket.IO listener body in try/catch. A malformed payload from the server
    // (or a transient state error during disconnect) used to surface as an unhandled
    // exception on the Socket.IO IO thread and crash the whole app.
    private fun Socket.safeOn(event: String, handler: (Array<Any?>) -> Unit): Socket {
        on(event) { args ->
            try {
                @Suppress("UNCHECKED_CAST")
                handler(args as Array<Any?>)
            } catch (e: Throwable) {
                Log.e("WebSocketService", "Listener for '$event' failed: ${e.message}", e)
            }
        }
        return this
    }

    /**
     * Idempotent connect — the #148 root-cause guard. Safe to call from EVERY entry point
     * (service start, activity bind, foreground transition, reconnect). If we already hold a
     * live or self-healing socket to the same url, REUSE it; only ever open ONE socket per
     * device. @Synchronized so racing entry points can't open two.
     */
    @Synchronized
    fun connect(serverUrl: String? = null) {
        val url = serverUrl ?: config.serverUrl
        if (url.isEmpty()) {
            Log.e("WebSocketService", "No server URL configured")
            return
        }
        if (!ConnectionGuard.shouldOpenNewSocket(socket != null, currentUrl == url, socketActive)) {
            Log.i("WebSocketService", "connect(): reusing existing socket to $url — no duplicate (#148)")
            return
        }
        openSocket(url)
    }

    @Synchronized
    private fun openSocket(url: String) {
        disconnect()
        currentUrl = url
        socketActive = true

        try {
            val options = IO.Options().apply {
                forceNew = true
                reconnection = true
                reconnectionAttempts = Integer.MAX_VALUE
                // Exponential backoff: starts at 1s, doubles each attempt, capped at 60s,
                // ±50% jitter so a fleet doesn't reconnect in lockstep after a server blip.
                reconnectionDelay = 1000
                reconnectionDelayMax = 60_000
                randomizationFactor = 0.5
                timeout = 20000
            }

            socket = IO.socket(URI.create("$url/device"), options).apply {
                val conn: Any = this
                gate.opening(conn)
                safeOn(Socket.EVENT_CONNECT) {
                    Log.i("WebSocketService", "Connected to server")
                    gate.connected(conn)
                    register()
                }

                safeOn(Socket.EVENT_DISCONNECT) { args ->
                    val reason = args.firstOrNull()?.toString() ?: "unknown"
                    Log.w("WebSocketService", "Disconnected from server: $reason")
                    gate.lost(conn)
                    handler.post { cancelRegisterRetry() }
                    // Stop heartbeat while disconnected; player keeps showing cached content.
                    stopHeartbeat()
                    // A refresh in flight when the socket drops will never get its response —
                    // don't leave requestPlaylistRefresh() wedged until the watchdog fires.
                    clearRefreshInFlight()
                    // #148 reconnect discipline: Socket.IO auto-reconnects the SAME socket on a
                    // transport drop (reconnection=true) — leave socketActive true so connect()
                    // keeps reusing it. But on a server- or client-initiated disconnect it does
                    // NOT auto-reconnect, so mark the socket inert and bring up exactly ONE new
                    // connection after a backoff — never a blind re-open that gets evicted again.
                    if (reason == "io server disconnect" || reason == "io client disconnect") {
                        socketActive = false
                        scheduleReopen(RECONNECT_AFTER_EVICT_MS)
                    }
                }

                safeOn(Socket.EVENT_CONNECT_ERROR) { args ->
                    val msg = args.firstOrNull()?.toString() ?: "Unknown connection error"
                    Log.e("WebSocketService", "Connection error: $msg")
                    handler.post { try { onConnectionFailed?.invoke(msg) } catch (e: Throwable) { Log.e("WebSocketService", "onConnectionFailed cb: ${e.message}") } }
                }

                safeOn("device:registered") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    val newDeviceId = data.optString("device_id", "")
                    if (newDeviceId.isEmpty()) {
                        Log.w("WebSocketService", "device:registered missing device_id")
                        return@safeOn
                    }
                    config.deviceId = newDeviceId
                    // Persist device_token (issued on first register, or refreshed on reconnect)
                    if (data.has("device_token")) {
                        config.deviceToken = data.optString("device_token", "")
                    }
                    Log.i("WebSocketService", "Registered as: $newDeviceId")
                    gate.registered(conn)
                    handler.post { registerRetries = 0; cancelRegisterRetry() }
                    handler.post { try { onRegistered?.invoke(newDeviceId) } catch (e: Throwable) { Log.e("WebSocketService", "onRegistered cb: ${e.message}") } }
                    startHeartbeat()
                    // Reconnect: drain any proof-of-play events queued while we were offline.
                    flushPendingPlayEvents()
                }

                safeOn("device:unpaired") {
                    Log.w("WebSocketService", "Device not found on server - clearing credentials")
                    gate.lost(conn)
                    stopHeartbeat()
                    config.clearDeviceCredentials()
                    handler.post { try { onUnpaired?.invoke() } catch (e: Throwable) { Log.e("WebSocketService", "onUnpaired cb: ${e.message}") } }
                }

                safeOn("device:auth-error") { args ->
                    val data = args.firstOrNull() as? JSONObject
                    val msg = data?.optString("error", "") ?: ""
                    val code = data?.optString("code", "") ?: ""
                    if (!AuthError.isRejection(code, msg)) {
                        // Temporary: keep the credentials, keep playing, register again later.
                        Log.w("WebSocketService", "Registration refused for now ($code): $msg")
                        handler.post { scheduleRegisterRetry() }
                        return@safeOn
                    }
                    gate.lost(conn)
                    stopHeartbeat()
                    Log.w("WebSocketService", "Device auth rejected: $msg — clearing credentials for re-pair")
                    config.clearDeviceCredentials()
                    handler.post { try { onUnpaired?.invoke() } catch (e: Throwable) { Log.e("WebSocketService", "onUnpaired cb: ${e.message}") } }
                }

                safeOn("device:paired") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    val id = data.optString("device_id", "")
                    val name = data.optString("name", "Display")
                    config.setPaired(true)
                    config.deviceName = name
                    Log.i("WebSocketService", "Paired as: $name")
                    handler.post { try { onPaired?.invoke(id, name) } catch (e: Throwable) { Log.e("WebSocketService", "onPaired cb: ${e.message}") } }
                }

                safeOn("device:playlist-update") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: run {
                        Log.w("WebSocketService", "playlist-update with non-JSONObject payload: ${args.firstOrNull()}")
                        return@safeOn
                    }
                    // Any playlist-update, stale or not, means the request that's currently
                    // marked in-flight has been resolved (or superseded) - unblock the next
                    // requestPlaylistRefresh() regardless of what happens below.
                    clearRefreshInFlight()

                    // #<race fix>: only a direct response to our own requestPlaylistRefresh()
                    // carries refresh_gen (unsolicited pushes - wall reassignment, queued-command
                    // flush - never set it and always apply). The server has no per-device
                    // serialization on device:register, so two overlapping refreshes can have
                    // their responses arrive out of send order; drop anything older than the
                    // newest one we've already applied instead of regressing playback state.
                    if (data.has("refresh_gen")) {
                        val gen = data.optLong("refresh_gen", -1)
                        if (gen >= 0) {
                            if (gen < lastAppliedGeneration) {
                                Log.w("WebSocketService", "Dropping stale playlist-update (gen=$gen < lastApplied=$lastAppliedGeneration)")
                                return@safeOn
                            }
                            lastAppliedGeneration = gen
                        }
                    }

                    Log.i("WebSocketService", "Playlist update received, assignments=${data.optJSONArray("assignments")?.length() ?: "null"}")
                    handler.post { try { onPlaylistUpdate?.invoke(data) } catch (e: Throwable) { Log.e("WebSocketService", "onPlaylistUpdate cb: ${e.message}") } }
                }

                // content-removed: Ref 39, sent to every display of the workspace when content is
                // deleted. Its own name because older apps mishandle content-delete with zones.
                for (event in listOf("device:content-delete", "device:content-removed")) safeOn(event) { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    val contentId = data.optString("content_id", "")
                    if (contentId.isNotEmpty()) {
                        handler.post { try { onContentDelete?.invoke(contentId) } catch (e: Throwable) { Log.e("WebSocketService", "onContentDelete cb: ${e.message}") } }
                    }
                }

                safeOn("device:screenshot-request") {
                    captureAndSendScreenshot()
                    handler.post { try { onScreenshotRequest?.invoke() } catch (e: Throwable) { Log.e("WebSocketService", "onScreenshotRequest cb: ${e.message}") } }
                }

                safeOn("device:remote-start") {
                    startScreenshotStream()
                    handler.post { try { onRemoteStart?.invoke() } catch (e: Throwable) { Log.e("WebSocketService", "onRemoteStart cb: ${e.message}") } }
                }

                safeOn("device:remote-stop") {
                    stopScreenshotStream()
                    handler.post { try { onRemoteStop?.invoke() } catch (e: Throwable) { Log.e("WebSocketService", "onRemoteStop cb: ${e.message}") } }
                }

                safeOn("device:remote-touch") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    val x = data.optDouble("x", 0.0).toFloat()
                    val y = data.optDouble("y", 0.0).toFloat()
                    val action = data.optString("action", "tap")
                    val svc = PowerAccessibilityService.instance
                    if (svc != null && action == "tap") {
                        handler.post { try { svc.injectTap(x, y) } catch (e: Throwable) { Log.e("WebSocketService", "injectTap: ${e.message}") } }
                    } else {
                        handler.post { try { onRemoteTouch?.invoke(x, y, action) } catch (e: Throwable) { Log.e("WebSocketService", "onRemoteTouch cb: ${e.message}") } }
                    }
                }

                safeOn("device:remote-key") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    val keycode = data.optString("keycode", "")
                    if (keycode.isEmpty()) return@safeOn
                    injectKey(keycode)
                    handler.post { try { onRemoteKey?.invoke(keycode) } catch (e: Throwable) { Log.e("WebSocketService", "onRemoteKey cb: ${e.message}") } }
                }

                // Video wall. Post to the main thread: the handlers drive ExoPlayer
                // (seek/speed/position), which is main-thread-only.
                safeOn("wall:sync") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    handler.post { try { onWallSync?.invoke(data) } catch (e: Throwable) { Log.e("WebSocketService", "onWallSync cb: ${e.message}") } }
                }

                safeOn("wall:sync-request") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    handler.post { try { onWallSyncRequest?.invoke(data) } catch (e: Throwable) { Log.e("WebSocketService", "onWallSyncRequest cb: ${e.message}") } }
                }

                // #109: PiP overlay. Post to the main thread — the handlers build Views.
                safeOn("device:pip-show") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    handler.post { try { onPipShow?.invoke(data) } catch (e: Throwable) { Log.e("WebSocketService", "onPipShow cb: ${e.message}") } }
                }
                safeOn("device:pip-clear") { args ->
                    val data = (args.firstOrNull() as? JSONObject) ?: JSONObject()
                    handler.post { try { onPipClear?.invoke(data) } catch (e: Throwable) { Log.e("WebSocketService", "onPipClear cb: ${e.message}") } }
                }

                // #129: real-time mute toggle. Post to the main thread — it touches the player.
                safeOn("device:mute-changed") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    handler.post { try { onMuteChanged?.invoke(data) } catch (e: Throwable) { Log.e("WebSocketService", "onMuteChanged cb: ${e.message}") } }
                }

                safeOn("device:command") { args ->
                    val data = args.firstOrNull() as? JSONObject ?: return@safeOn
                    val type = data.optString("type", "")
                    if (type.isEmpty()) return@safeOn
                    val payload = data.optJSONObject("payload")
                    Log.i("WebSocketService", "Command received: $type")

                    when (type) {
                        "launch" -> {
                            handler.post {
                                try {
                                    val intent = Intent(this@WebSocketService, MainActivity::class.java).apply {
                                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                                    }
                                    startActivity(intent)
                                    Log.i("WebSocketService", "Launched MainActivity from service")
                                } catch (e: Throwable) { Log.e("WebSocketService", "launch cmd: ${e.message}") }
                            }
                        }
                        "settings" -> {
                            handler.post {
                                try {
                                    val intent = Intent(android.provider.Settings.ACTION_SETTINGS).apply {
                                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                    }
                                    startActivity(intent)
                                } catch (e: Throwable) { Log.e("WebSocketService", "settings cmd: ${e.message}") }
                            }
                        }
                        "enable_system_capture" -> {
                            handler.post {
                                try {
                                    com.remotedisplay.player.ScreenCapturePermissionActivity.requestPermission(this@WebSocketService)
                                } catch (e: Throwable) { Log.e("WebSocketService", "enable_system_capture: ${e.message}") }
                            }
                        }
                        // Ref 32: post-setup location grant for already-provisioned screens.
                        "request_location" -> {
                            handler.post {
                                try {
                                    com.remotedisplay.player.LocationPermissionActivity.request(this@WebSocketService)
                                } catch (e: Throwable) { Log.e("WebSocketService", "request_location: ${e.message}") }
                            }
                        }
                        "screen_off" -> {
                            val a11y = PowerAccessibilityService.instance
                            if (a11y != null) {
                                handler.post { try { a11y.lockScreen() } catch (e: Throwable) { Log.e("WebSocketService", "lockScreen: ${e.message}") } }
                            } else {
                                Thread { try { Runtime.getRuntime().exec(arrayOf("input", "keyevent", "26")).waitFor() } catch (_: Exception) {} }.start()
                            }
                        }
                        "screen_on" -> {
                            Thread { try { Runtime.getRuntime().exec(arrayOf("input", "keyevent", "224")).waitFor() } catch (_: Exception) {} }.start()
                        }
                        "set_debug" -> {
                            val on = payload?.optBoolean("enabled", false) ?: false
                            // Point the sink at this socket, then flip the flag. When on,
                            // DebugLog.* mirrors player/zone lines to the dashboard.
                            com.remotedisplay.player.util.DebugLog.sink = { tag, level, msg ->
                                if (canSend()) try {
                                    socket?.emit("device:log", JSONObject().apply {
                                        put("tag", tag); put("level", level); put("message", msg)
                                    })
                                } catch (_: Throwable) {}
                            }
                            com.remotedisplay.player.util.DebugLog.enabled = on
                            Log.i("WebSocketService", "Remote debug logging ${if (on) "ENABLED" else "disabled"}")
                            com.remotedisplay.player.util.DebugLog.i("Debug", "Remote debug logging ${if (on) "ON" else "OFF"}")
                        }
                        else -> handler.post { try { onCommand?.invoke(type, payload) } catch (e: Throwable) { Log.e("WebSocketService", "onCommand cb: ${e.message}") } }
                    }
                }

                connect()
            }
        } catch (e: Throwable) {
            Log.e("WebSocketService", "Socket setup error: ${e.message}", e)
            val msg = e.message ?: "Socket setup failed"
            handler.post { try { onConnectionFailed?.invoke(msg) } catch (t: Throwable) { Log.e("WebSocketService", "onConnectionFailed cb: ${t.message}") } }
        }
    }

    private fun register() {
        try {
            val data = JSONObject().apply {
                if (config.isProvisioned && config.isPaired) {
                    put("device_id", config.deviceId)
                    val token = config.deviceToken
                    if (token.isNotEmpty()) {
                        put("device_token", token)
                    }
                } else {
                    val pairingCode = (100000..999999).random().toString()
                    put("pairing_code", pairingCode)
                    config.deviceId = ""
                    getSharedPreferences("remote_display", MODE_PRIVATE)
                        .edit().putString("pairing_code", pairingCode).apply()
                }
                try { put("device_info", deviceInfo.getDeviceInfo()) } catch (e: Throwable) { Log.w("WebSocketService", "device_info: ${e.message}") }
                try { put("fingerprint", deviceInfo.getFingerprint()) } catch (e: Throwable) { Log.w("WebSocketService", "fingerprint: ${e.message}") }
            }
            socket?.emit("device:register", data)
        } catch (e: Throwable) {
            Log.e("WebSocketService", "register failed: ${e.message}", e)
        }
    }

    // Main thread. One retry pending at a time.
    private fun scheduleRegisterRetry() {
        cancelRegisterRetry()
        val delay = AuthError.retryDelayMs(registerRetries++)
        registerRetry = Runnable {
            registerRetry = null
            if (socket?.connected() == true) register()
        }.also { handler.postDelayed(it, delay) }
        Log.i("WebSocketService", "Registering again in ${delay}ms")
    }

    private fun cancelRegisterRetry() {
        registerRetry?.let { handler.removeCallbacks(it) }
        registerRetry = null
    }

    fun getPairingCode(): String {
        return getSharedPreferences("remote_display", MODE_PRIVATE)
            .getString("pairing_code", "") ?: ""
    }

    private var heartbeatCount = 0

    private fun startHeartbeat() {
        stopHeartbeat()
        heartbeatCount = 0
        heartbeatRunnable = object : Runnable {
            override fun run() {
                sendHeartbeat()
                heartbeatCount++
                // Every 4th heartbeat (60s): request a fresh playlist, and re-check for any
                // proof-of-play events still unacked (covers an ack that got lost while the
                // socket otherwise looked fine, so device:registered's flush never re-fires).
                if (heartbeatCount % 4 == 0) {
                    requestPlaylistRefresh()
                    flushPendingPlayEvents()
                }
                handler.postDelayed(this, 15000) // Every 15 seconds
            }
        }
        handler.post(heartbeatRunnable!!)
    }

    fun requestPlaylistRefresh() {
        if (!canSend() || config.deviceId.isEmpty()) return
        // De-dupe: next()-driven and heartbeat-driven refreshes can land close together.
        // At most one refresh in flight at a time - the second trigger just skips, since
        // the in-flight one will pick up whatever's current by the time it resolves.
        if (refreshInFlight) {
            Log.i("WebSocketService", "Playlist refresh already in flight, skipping duplicate request")
            return
        }
        refreshInFlight = true
        refreshTimeoutRunnable = Runnable {
            Log.w("WebSocketService", "Playlist refresh timed out waiting for a response, clearing in-flight flag")
            refreshInFlight = false
            refreshTimeoutRunnable = null
        }
        handler.postDelayed(refreshTimeoutRunnable!!, REFRESH_TIMEOUT_MS)

        val gen = refreshGeneration.incrementAndGet()
        Log.i("WebSocketService", "Requesting playlist refresh (gen=$gen)")
        try {
            val data = org.json.JSONObject().apply {
                put("device_id", config.deviceId)
                val token = config.deviceToken
                if (token.isNotEmpty()) put("device_token", token)
                try { put("device_info", deviceInfo.getDeviceInfo()) } catch (e: Throwable) { Log.w("WebSocketService", "device_info: ${e.message}") }
                put("refresh_gen", gen)
            }
            socket?.emit("device:register", data)
        } catch (e: Throwable) {
            Log.e("WebSocketService", "requestPlaylistRefresh failed: ${e.message}")
            clearRefreshInFlight()
        }
    }

    private fun clearRefreshInFlight() {
        refreshInFlight = false
        refreshTimeoutRunnable?.let { handler.removeCallbacks(it) }
        refreshTimeoutRunnable = null
    }

    private fun stopHeartbeat() {
        heartbeatRunnable?.let { handler.removeCallbacks(it) }
        heartbeatRunnable = null
    }

    private fun sendHeartbeat() {
        if (!canSend()) return
        // Idempotent - only does work if not already started (e.g. permission just granted).
        LocationProvider.start(this)
        try {
            val data = JSONObject().apply {
                put("device_id", config.deviceId)
                try { put("telemetry", deviceInfo.getTelemetry()) } catch (e: Throwable) { Log.w("WebSocketService", "telemetry: ${e.message}") }
            }
            socket?.emit("device:heartbeat", data)
        } catch (e: Throwable) {
            Log.e("WebSocketService", "sendHeartbeat failed: ${e.message}")
        }
    }

    // Screenshot streaming from the service (works even when activity is paused)
    private var streaming = false
    private var streamRunnable: Runnable? = null

    fun startScreenshotStream() {
        stopScreenshotStream()
        streaming = true
        streamRunnable = Runnable { streamLoop() }
        handler.post(streamRunnable!!)
        Log.i("WebSocketService", "Screenshot streaming started")
    }

    private fun streamLoop() {
        if (!streaming) { Log.w("WebSocketService", "streamLoop called but not streaming"); return }
        Thread {
            try {
                val b64 = captureScreen()
                if (b64 != null) {
                    sendScreenshot(b64)
                    Log.d("WebSocketService", "Screenshot streamed: ${b64.length} chars")
                } else {
                    Log.w("WebSocketService", "Screenshot capture returned null")
                }
            } catch (e: Exception) {
                Log.e("WebSocketService", "Stream error: ${e.message}")
            }
            if (streaming) handler.postDelayed(streamRunnable ?: return@Thread, 1000)
        }.start()
    }

    fun stopScreenshotStream() {
        streaming = false
        streamRunnable?.let { handler.removeCallbacks(it) }
        streamRunnable = null
        Log.i("WebSocketService", "Screenshot streaming stopped")
    }

    // Callback for Activity to provide screenshot
    var onCaptureScreenshot: (() -> String?)? = null

    private fun captureScreen(): String? {
        // Priority 1: MediaProjection (system-wide, works in background)
        if (ScreenCaptureService.isReady) {
            val result = ScreenCaptureService.captureScreen(40)
            if (result != null) return result
        }

        // Priority 2: Activity callback (view-based, only when app is foreground)
        val fromActivity = onCaptureScreenshot?.invoke()
        if (fromActivity != null) return fromActivity

        Log.w("WebSocketService", "No screenshot method available")
        return null
    }

    fun captureAndSendScreenshot() {
        Thread {
            val b64 = captureScreen()
            if (b64 != null) sendScreenshot(b64)
        }.start()
    }

    fun sendScreenshot(imageBase64: String) {
        if (!canSend()) return
        try {
            val data = JSONObject().apply {
                put("device_id", config.deviceId)
                put("image_b64", imageBase64)
            }
            socket?.emit("device:screenshot", data)
        } catch (e: Throwable) { Log.w("WebSocketService", "sendScreenshot: ${e.message}") }
    }

    private fun injectKey(keycode: String) {
        val svc = PowerAccessibilityService.instance

        // Use AccessibilityService global actions for system keys (works without INJECT_EVENTS)
        if (svc != null) {
            when (keycode) {
                "KEYCODE_POWER" -> { handler.post { svc.showPowerDialog() }; return }
                "KEYCODE_HOME" -> {
                    // Launch our activity instead of system Home (we ARE the launcher)
                    // This avoids creating duplicate instances
                    handler.post {
                        val intent = Intent(this@WebSocketService, MainActivity::class.java).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                        }
                        startActivity(intent)
                    }
                    return
                }
                "KEYCODE_BACK" -> { handler.post { svc.pressBack() }; return }
                "KEYCODE_APP_SWITCH" -> { handler.post { svc.openRecents() }; return }
            }
        }

        // For other keys, use shell input keyevent (works for volume, d-pad on most devices)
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
            else -> return
        }

        Log.i("WebSocketService", "Injecting key: $keycode ($code)")
        Thread {
            try {
                Runtime.getRuntime().exec(arrayOf("input", "keyevent", code)).waitFor()
            } catch (e: Exception) {
                Log.e("WebSocketService", "Key injection failed: ${e.message}")
            }
        }.start()
    }

    fun sendContentAck(contentId: String, status: String) {
        if (!canSend()) return
        try {
            val data = JSONObject().apply {
                put("device_id", config.deviceId)
                put("content_id", contentId)
                put("status", status)
            }
            socket?.emit("device:content-ack", data)
        } catch (e: Throwable) { Log.w("WebSocketService", "sendContentAck: ${e.message}") }
    }

    // #109: surface a log line to the dashboard device-detail screen (dashboard:device-log).
    // Used for PiP show/clear (tag "pip"); guarded like the other emitters.
    fun sendLog(tag: String, level: String, message: String) {
        if (!canSend()) return
        try {
            socket?.emit("device:log", JSONObject().apply {
                put("device_id", config.deviceId)
                put("tag", tag)
                put("level", level)
                put("message", message)
            })
        } catch (e: Throwable) { Log.w("WebSocketService", "sendLog: ${e.message}") }
    }

    // #139 Phase 2 (Option B): announce an OTA status transition to the server so the dashboard
    // badge updates promptly (not only on reconnect). Reads the just-persisted throttle state —
    // the emit always reflects the stored truth. Called by UpdateChecker at clear / enter-backoff.
    fun sendOtaStatus() {
        if (!canSend()) return
        try {
            val s = OtaThrottle.State(config.otaTargetVersion, config.otaAttempts, config.otaLastAttemptAt, config.otaBackoffReported)
            socket?.emit("device:ota-status", JSONObject().apply {
                put("device_id", config.deviceId)
                put("ota_status", OtaThrottle.statusFor(s, System.currentTimeMillis()))
                put("ota_target_version", config.otaTargetVersion)
                put("ota_attempts", config.otaAttempts)
            })
        } catch (e: Throwable) { Log.w("WebSocketService", "sendOtaStatus: ${e.message}") }
    }

    // Phase 2 Stage B: report a discrete device-side event (playlist_resumed,
    // update_installed, update_failed, ...) for the server-side audit trail
    // (device:report-event -> device_events). Fire-and-forget and fully guarded
    // like every other emitter here — a not-connected socket or a JSON hiccup
    // must never disturb the playback / update logic that calls this.
    /** Ref 38: like [sendDeviceEvent], but says whether it could go out (false when offline). */
    fun trySendDeviceEvent(eventType: String, message: String? = null): Boolean {
        if (eventType.isBlank() || !canSend()) return false
        sendDeviceEvent(eventType, message)
        return true
    }

    fun sendDeviceEvent(eventType: String, message: String? = null) {
        if (eventType.isBlank()) return
        if (!canSend()) return
        try {
            socket?.emit("device:report-event", JSONObject().apply {
                put("device_id", config.deviceId)
                put("event_type", eventType)
                if (!message.isNullOrBlank()) put("message", message)
            })
        } catch (e: Throwable) { Log.w("WebSocketService", "sendDeviceEvent($eventType): ${e.message}") }
    }

    // Ref 44: daily SIM/network data-usage report (device:network-usage ->
    // device_network_usage). Called by NetworkUsageReporter ONLY when it has a
    // genuine reading (Device Owner + querySummary() succeeded) - fire-and-forget
    // and fully guarded like every other emitter here, so a not-connected socket
    // never disturbs the daily check itself (it'll just retry next cycle).
    fun sendNetworkUsage(report: JSONObject) {
        if (!canSend()) return
        try {
            socket?.emit("device:network-usage", JSONObject().apply {
                put("device_id", config.deviceId)
                put("date", report.optString("date"))
                put("bytes_received", report.optLong("bytes_received"))
                put("bytes_sent", report.optLong("bytes_sent"))
                put("sim_provider", report.optString("sim_provider"))
            })
        } catch (e: Throwable) { Log.w("WebSocketService", "sendNetworkUsage: ${e.message}") }
    }

    // Proof-of-play (offline-resilient). MainActivity writes every play_start/play_end to
    // PlayEventQueue BEFORE calling this — this only ever tries to drain what's already
    // durably queued, and never deletes a row itself except via the ack in sendOne(). Only the
    // video-wall leader (or non-walled players) ever enqueue in the first place — that gate
    // lives in PlaylistController, not here.
    fun flushPendingPlayEvents() {
        if (!canSend()) return
        try {
            playEventQueue.getPending().forEach { sendOne(it) }
        } catch (e: Throwable) { Log.w("WebSocketService", "flushPendingPlayEvents: ${e.message}") }
    }

    private fun sendOne(rec: PlayEventRecord) {
        if (!canSend()) return
        try {
            val data = JSONObject().apply {
                put("device_id", config.deviceId)
                put("event", rec.eventType)
                put("session_id", rec.sessionId)
                put("content_id", rec.contentId ?: JSONObject.NULL)
                put("content_name", rec.contentName)
                put("started_at", rec.startedAtMs)
                // Multi-zone plays carry their zone; full-screen plays leave it out (null).
                if (rec.zoneId != null) put("zone_id", rec.zoneId)
                if (rec.eventType == "play_start") {
                    put("duration_sec", rec.durationSec ?: JSONObject.NULL)
                } else {
                    put("ended_at", rec.endedAtMs ?: rec.startedAtMs)
                    put("completed", rec.completed ?: true)
                }
            }
            socket?.emit("device:play-event", data, Ack { args ->
                val ok = (args.firstOrNull() as? JSONObject)?.optBoolean("ok", false) ?: false
                if (ok) playEventQueue.markAcked(rec.sessionId, rec.eventType)
            })
        } catch (e: Throwable) { Log.w("WebSocketService", "sendOne(${rec.eventType}): ${e.message}") }
    }

    fun sendPlaybackState(contentId: String, positionSec: Float) {
        if (!canSend()) return
        try {
            val data = JSONObject().apply {
                put("device_id", config.deviceId)
                put("current_content_id", contentId)
                put("position_sec", positionSec)
            }
            socket?.emit("device:playback-state", data)
        } catch (e: Throwable) { Log.w("WebSocketService", "sendPlaybackState: ${e.message}") }
    }

    // Video-wall senders. Guarded by canSend() like sendPlaybackState, so a
    // pre-register tick is a no-op.
    fun emitWallSync(wallId: String, currentIndex: Int, contentId: String?, positionSec: Float) {
        if (!canSend()) return
        try {
            socket?.emit("wall:sync", JSONObject().apply {
                put("wall_id", wallId)
                put("device_id", config.deviceId)
                put("current_index", currentIndex)
                put("content_id", contentId ?: JSONObject.NULL)
                put("position_sec", positionSec.toDouble())
                put("sent_at", System.currentTimeMillis())
            })
        } catch (e: Throwable) { Log.w("WebSocketService", "emitWallSync: ${e.message}") }
    }

    fun emitWallSyncRequest(wallId: String) {
        if (!canSend()) return
        try {
            socket?.emit("wall:sync-request", JSONObject().apply { put("wall_id", wallId) })
        } catch (e: Throwable) { Log.w("WebSocketService", "emitWallSyncRequest: ${e.message}") }
    }

    fun disconnect() {
        stopHeartbeat()
        cancelReopen()
        cancelRegisterRetry()
        gate.closed()
        socketActive = false
        try { socket?.disconnect() } catch (e: Throwable) { Log.w("WebSocketService", "disconnect: ${e.message}") }
        try { socket?.off() } catch (e: Throwable) { Log.w("WebSocketService", "off: ${e.message}") }
        socket = null
    }

    // #148 reconnect discipline: bring up exactly ONE new connection after an eviction, with a
    // backoff, and only one pending at a time — so a server eviction can't trigger a blind
    // re-open loop. connect() itself is idempotent, so this is safe even if an activity rebind
    // races it.
    private fun scheduleReopen(delayMs: Long) {
        if (reopenRunnable != null) return
        val r = Runnable { reopenRunnable = null; connect() }
        reopenRunnable = r
        handler.postDelayed(r, delayMs)
    }
    private fun cancelReopen() {
        reopenRunnable?.let { handler.removeCallbacks(it) }
        reopenRunnable = null
    }

    fun isConnected(): Boolean = socket?.connected() == true

    override fun onDestroy() {
        wakeLock?.let { if (it.isHeld) it.release() }
        LocationProvider.stop()
        disconnect()
        super.onDestroy()
    }

    private fun createNotification(): Notification {
        val pendingIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, RemoteDisplayApp.CHANNEL_ID)
            .setContentTitle("BeamOS")
            .setContentText("Display service is running")
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .build()
    }
}
