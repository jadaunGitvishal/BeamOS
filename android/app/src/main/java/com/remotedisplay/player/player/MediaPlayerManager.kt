package com.remotedisplay.player.player

import android.content.Context
import android.net.Uri
import android.util.Log
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ImageView
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.SeekParameters
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import com.remotedisplay.player.util.Fit
import com.remotedisplay.player.util.ImageLoader
import com.remotedisplay.player.util.ImageReloader
import com.remotedisplay.player.util.ImageSource
import com.remotedisplay.player.util.LoadedImage
import java.io.File

class MediaPlayerManager(
    private val context: Context,
    private val playerView: PlayerView,
    private val imageView: ImageView,
    private val youtubeWebView: WebView? = null,
    private val onVideoComplete: () -> Unit,
    private val onImageError: (() -> Unit)? = null,
    // Player error (decode failure, etc). Distinct from onVideoComplete so callers can
    // tell "finished normally" apart from "failed" and avoid retrying with zero delay.
    // Falls back to onVideoComplete if not supplied.
    private val onVideoError: (() -> Unit)? = null,
    // A live stream (RTSP, live HLS) started showing. It never reaches STATE_ENDED, so
    // the caller times it by the item's duration instead. Once per item.
    private val onLiveStreamStarted: (() -> Unit)? = null,
    // The current item is on screen: first video frame drawn, image bitmap set, or a
    // widget/YouTube embed loading. Proof-of-play logs the play from here.
    private val onShowing: (() -> Unit)? = null,
    // Ref 46: the area full-screen content fills, in pixels: width and height swapped when
    // turned to portrait, the whole wall's stage on a video wall.
    private val stageSize: () -> Pair<Int, Int> = { ImageLoader.screenWidth(context) to ImageLoader.screenHeight(context) }
) {
    // Bumped by every play/show/stop, so a slow remote image load can't land on a later item.
    private var showGen = 0
    private var exoPlayer: ExoPlayer? = null
    // Ref 46: this display's fit. A video wall always stretches over its stage instead.
    private var fitMode = Fit.CONTAIN
    private var wallMode = false
    private val fit: Fit get() = if (wallMode) Fit.FILL else fitMode
    private val imageReloader = ImageReloader(imageView)
    private var currentType: MediaType = MediaType.NONE
    // Wall mode: followers must stay muted even as the leader's sync switches them
    // to a new (possibly unmuted) item, so the mute has to survive each playVideo.
    private var wallMute = false
    // Whether the current item's first READY was already checked for a live stream.
    private var liveChecked = false

    // Ref 38 (rendering): the view the video is drawn into. Always [playerView] (TextureView)
    // in legacy. In auto, MainActivity may attach a SurfaceView PlayerView and switch to it.
    private var surfacePlayerView: PlayerView? = null
    private var activeView: PlayerView = playerView
    /** Player errors (Media3 error code) while drawing into the SurfaceView, and READY on it (feed the session fallback). */
    var onSurfaceError: ((Int) -> Unit)? = null
    var onSurfaceReady: (() -> Unit)? = null

    val usingSurface: Boolean get() = activeView !== playerView

    enum class MediaType { NONE, VIDEO, IMAGE, YOUTUBE, WIDGET }

    init {
        setupExoPlayer()
    }

    private fun setupExoPlayer() {
        exoPlayer = ExoPlayer.Builder(context, DefaultRenderersFactory(context).setEnableDecoderFallback(true)).build().also { player ->
            playerView.player = player
            // Ref 38 (PR 1): passive playback measurement (frames, decoder, format). No behaviour change.
            player.addAnalyticsListener(com.remotedisplay.player.player.stats.VideoStatsTracker("main", player))
            player.addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(playbackState: Int) {
                    // TEMP DEBUG (bug: 2-item fullscreen playlist stuck on item 1): logs every
                    // state transition with the current position/duration so we can tell
                    // whether STATE_ENDED is a real completion (position ~= duration) or an
                    // instant/spurious one (position ~0). Remove once root cause is confirmed.
                    val stateName = when (playbackState) {
                        Player.STATE_IDLE -> "IDLE"
                        Player.STATE_BUFFERING -> "BUFFERING"
                        Player.STATE_READY -> "READY"
                        Player.STATE_ENDED -> "ENDED"
                        else -> "UNKNOWN($playbackState)"
                    }
                    com.remotedisplay.player.util.DebugLog.i("MediaPlayerManager", "TEMP_DEBUG onPlaybackStateChanged: $stateName pos=${player.currentPosition}ms dur=${player.duration}ms item=${player.currentMediaItem?.localConfiguration?.uri}")
                    if (playbackState == Player.STATE_ENDED) {
                        onVideoComplete()
                    }
                    if (playbackState == Player.STATE_READY && usingSurface) onSurfaceReady?.invoke()
                    if (playbackState == Player.STATE_READY && !liveChecked) {
                        liveChecked = true
                        if (LiveStream.isLive(player.isCurrentMediaItemLive, player.duration)) {
                            Log.i("MediaPlayerManager", "Live stream: ${player.currentMediaItem?.localConfiguration?.uri}")
                            onLiveStreamStarted?.invoke()
                        }
                    }
                }

                override fun onRenderedFirstFrame() {
                    if (currentType == MediaType.VIDEO) onShowing?.invoke()
                }

                override fun onPlayerError(error: PlaybackException) {
                    Log.e("MediaPlayerManager", "Player error: ${error.message}", error)
                    if (usingSurface) onSurfaceError?.invoke(error.errorCode)
                    (onVideoError ?: onVideoComplete)()
                }
            })
        }
    }

    // #129: remembered so the live device:mute-changed toggle knows YouTube's current
    // state and the IFrame API bridge can flip it without reloading the embed.
    private var youtubeMuted = false

    fun playYoutube(embedUrl: String, durationSec: Int = 0, muted: Boolean = false) {
        Log.i("MediaPlayerManager", "Playing YouTube: $embedUrl (muted=$muted)")
        currentType = MediaType.YOUTUBE
        showGen++
        youtubeMuted = muted || wallMute

        activeView.visibility = android.view.View.GONE
        imageView.visibility = android.view.View.GONE
        dropImage()
        youtubeWebView?.visibility = android.view.View.VISIBLE

        exoPlayer?.stop()

        youtubeWebView?.apply {
            com.remotedisplay.player.util.WebViewSupport.configure(this, "YouTube")
            setBackgroundColor(android.graphics.Color.BLACK)
            // Load via an embed wrapper with a valid youtube.com origin (Error 153 fix).
            // #129: initial mute comes from the per-item flag (no longer hardcoded).
            val html = com.remotedisplay.player.util.WebViewSupport.youtubeEmbedHtml(embedUrl, youtubeMuted)
            if (html != null) loadDataWithBaseURL(com.remotedisplay.player.util.WebViewSupport.EMBED_BASE, html, "text/html", "UTF-8", null)
            else loadUrl(embedUrl)
        }
        // No reliable on-screen signal from inside the embed: the video counts from here.
        onShowing?.invoke()
    }

    // #129: live mute for the YouTube embed via the IFrame API postMessage bridge
    // (enablejsapi=1 is set on the embed). Avoids a full reload of the player, which
    // would restart the video and flicker. Main thread only (WebView access).
    private fun setYoutubeMuted(muted: Boolean) {
        youtubeMuted = muted
        val func = if (muted) "mute" else "unMute"
        val js = "(function(){try{var f=document.querySelector('iframe');" +
            "if(f&&f.contentWindow){f.contentWindow.postMessage(" +
            "JSON.stringify({event:'command',func:'$func',args:[]}),'*');}}catch(e){}})()"
        youtubeWebView?.let { wv -> wv.post { try { wv.evaluateJavascript(js, null) } catch (_: Throwable) {} } }
    }

    // Fullscreen widget render (single-zone / "fullscreen" layouts). Reuses the
    // full-screen WebView; ZoneManager handles widgets in multi-zone layouts.
    fun showWidget(url: String) {
        Log.i("MediaPlayerManager", "Showing widget: $url")
        currentType = MediaType.WIDGET

        activeView.visibility = android.view.View.GONE
        imageView.visibility = android.view.View.GONE
        dropImage()
        youtubeWebView?.visibility = android.view.View.VISIBLE

        exoPlayer?.stop()

        youtubeWebView?.apply {
            com.remotedisplay.player.util.WebViewSupport.configure(this, "Widget")
            loadUrl(url)
        }
        showGen++
        // No reliable on-screen signal from inside a WebView: the widget counts from here.
        onShowing?.invoke()
    }

    fun playVideoFromUrl(url: String, muted: Boolean = false) {
        Log.i("MediaPlayerManager", "Streaming video from URL: $url (muted=$muted)")
        currentType = MediaType.VIDEO
        showGen++

        activeView.visibility = android.view.View.VISIBLE
        imageView.visibility = android.view.View.GONE
        dropImage()
        youtubeWebView?.visibility = android.view.View.GONE

        exoPlayer?.apply {
            volume = if (muted || wallMute) 0f else 1f
            liveChecked = false
            setMediaItem(MediaItem.fromUri(Uri.parse(url)))
            prepare()
            playWhenReady = true
        }
    }

    fun showImageFromUrl(url: String) {
        Log.i("MediaPlayerManager", "Loading remote image: $url")
        currentType = MediaType.IMAGE

        activeView.visibility = android.view.View.GONE
        imageView.visibility = android.view.View.VISIBLE
        youtubeWebView?.visibility = android.view.View.GONE

        exoPlayer?.stop()
        val gen = ++showGen
        imageReloader.clear()
        val (w, h) = stageSize()
        val f = fit
        val source: ImageSource = { sw, sh, sf -> ImageLoader.decodeUrl(url, sw, sh, sf) }

        Thread {
            val image = source(w, h, f)
            if (image != null) {
                imageView.post {
                    if (gen != showGen) return@post // another item is showing now
                    try { setImage(image, source); onShowing?.invoke() }
                    catch (e: Throwable) { Log.e("MediaPlayerManager", "setImageBitmap failed: ${e.message}"); onImageError?.invoke() }
                }
            } else {
                Log.w("MediaPlayerManager", "Skipping unloadable remote image: $url")
                imageView.post { if (gen == showGen) onImageError?.invoke() }
            }
        }.start()
    }

    fun playVideo(file: File, muted: Boolean = false) {
        Log.i("MediaPlayerManager", "Playing video: ${file.absolutePath} (muted=$muted)")
        currentType = MediaType.VIDEO
        showGen++

        // Show player, hide image
        activeView.visibility = android.view.View.VISIBLE
        imageView.visibility = android.view.View.GONE
        dropImage()
        youtubeWebView?.visibility = android.view.View.GONE

        exoPlayer?.apply {
            volume = if (muted || wallMute) 0f else 1f
            liveChecked = false
            setMediaItem(MediaItem.fromUri(Uri.fromFile(file)))
            prepare()
            playWhenReady = true
        }
    }

    fun showImage(file: File) {
        Log.i("MediaPlayerManager", "Showing image: ${file.absolutePath}")
        currentType = MediaType.IMAGE
        showGen++

        activeView.visibility = android.view.View.GONE
        imageView.visibility = android.view.View.VISIBLE
        youtubeWebView?.visibility = android.view.View.GONE

        exoPlayer?.stop()

        imageReloader.clear()
        val source: ImageSource = { w, h, f -> ImageLoader.decodeFile(file, w, h, f) }
        val (w, h) = stageSize()
        val image = source(w, h, fit)
        if (image == null) {
            Log.w("MediaPlayerManager", "Skipping unloadable image: ${file.name}")
            onImageError?.invoke()
            return
        }
        try {
            setImage(image, source)
            onShowing?.invoke()
        } catch (e: Throwable) {
            Log.e("MediaPlayerManager", "setImageBitmap failed: ${e.message}")
            onImageError?.invoke()
        }
    }

    private fun setImage(image: LoadedImage, source: ImageSource) {
        imageView.setImageBitmap(image.bitmap)
        imageReloader.shown(image, source)
        stageChanged() // it may have changed while a remote image loaded
    }

    // Something else is showing: don't keep the last image in memory behind it.
    private fun dropImage() {
        imageReloader.clear()
        imageView.setImageBitmap(null)
    }

    /** The stage was rotated or resized, or the fit changed: load the image again if it is now too small. */
    fun stageChanged() {
        val (w, h) = stageSize()
        imageReloader.resized(w, h, fit)
    }

    fun stop() {
        showGen++
        exoPlayer?.stop()
        dropImage()
        youtubeWebView?.loadUrl("about:blank")
        youtubeWebView?.visibility = android.view.View.GONE
        currentType = MediaType.NONE
    }

    fun release() {
        exoPlayer?.release()
        exoPlayer = null
    }

    /**
     * Ref 38: attach the SurfaceView PlayerView (auto mode only; legacy never calls this).
     * It stays hidden next to [playerView] until [useSurface] moves the player onto it.
     */
    fun attachSurfaceView(view: PlayerView) {
        surfacePlayerView = view
        view.useController = false
        view.resizeMode = playerView.resizeMode
    }

    /**
     * Draw the video into the SurfaceView (true) or the TextureView (false). Moves the
     * player with PlayerView.switchTargetView, keeping the current visibility, so a
     * playing video continues. No-op without an attached SurfaceView.
     */
    fun useSurface(on: Boolean) {
        val surface = surfacePlayerView ?: return
        val target = if (on) surface else playerView
        if (target === activeView) return
        val old = activeView
        val player = exoPlayer
        if (player != null) PlayerView.switchTargetView(player, old, target)
        target.visibility = old.visibility
        old.visibility = android.view.View.GONE
        activeView = target
        com.remotedisplay.player.player.stats.StatsRegistry.renderPaths["main"] = if (on) "surface_view" else "texture_view"
        Log.i("MediaPlayerManager", "Render target: ${if (on) "surface_view" else "texture_view"}")
    }

    fun isPlayingVideo(): Boolean = currentType == MediaType.VIDEO && (exoPlayer?.isPlaying == true)

    // #129: live per-item mute. Applies a dashboard mute toggle to the CURRENTLY playing
    // item in real time (decoupled from a playlist reload). Native video -> ExoPlayer
    // volume; YouTube -> the IFrame API mute()/unMute() bridge (setYoutubeMuted), which
    // previously this method ignored so YouTube could never be un/muted live. Images/
    // widgets are silent. Persistence across the next play comes from the playlist
    // payload's per-item `muted` (honored in playVideo/playYoutube). Main thread only.
    fun setVideoMuted(muted: Boolean) {
        when (currentType) {
            MediaType.VIDEO -> exoPlayer?.volume = if (muted) 0f else 1f
            MediaType.YOUTUBE -> setYoutubeMuted(muted)   // #129: was a no-op for YouTube
            else -> {}
        }
    }

    // ---- Video-wall (wall:sync) accessors. All must be called on the main thread. ----

    /** Current video position in ms (0 when no video). */
    fun currentPositionMs(): Long = exoPlayer?.currentPosition ?: 0L

    /** Video duration in ms, or -1 when unknown/unprepared. */
    fun durationMs(): Long {
        val d = exoPlayer?.duration ?: C.TIME_UNSET
        return if (d == C.TIME_UNSET) -1L else d
    }

    /** Exact (frame-accurate) seek for the follower drift controller's hard-seek path. */
    fun seekExact(positionMs: Long) {
        exoPlayer?.apply {
            setSeekParameters(SeekParameters.EXACT)
            seekTo(positionMs)
        }
    }

    /** Playback rate — followers nudge ±3% to converge on the leader's clock. */
    fun setSpeed(rate: Float) { exoPlayer?.setPlaybackSpeed(rate) }

    /**
     * Wall follower mute. Persists across item switches (the leader's sync can move a
     * follower to an unmuted item, and N copies of the same audio out of phase flange),
     * and enforces the mute on whatever is playing right now.
     */
    fun setWallMute(mute: Boolean) {
        wallMute = mute
        if (mute) exoPlayer?.volume = 0f
    }

    /**
     * Loop the current video for wall followers so they never freeze on the last frame
     * if the leader's next index sync is slightly late; the leader plays through normally.
     */
    fun setVideoLooping(loop: Boolean) {
        exoPlayer?.repeatMode = if (loop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    }

    /**
     * In wall mode the content fills its slice (object-fit:fill parity with the web/Tizen
     * players); back to the display's fit on exit.
     */
    fun setWallMode(enabled: Boolean) {
        wallMode = enabled
        applyFit()
    }

    /** Ref 46: the display's fit for full-screen images and videos. Applies to what is showing now. */
    fun setFitMode(mode: Fit) {
        if (mode == fitMode) return
        fitMode = mode
        applyFit()
    }

    private fun applyFit() {
        playerView.resizeMode = fit.resizeMode
        surfacePlayerView?.resizeMode = fit.resizeMode
        imageView.scaleType = fit.scaleType
        stageChanged()
    }
}

internal val Fit.resizeMode: Int get() = when (this) {
    Fit.CONTAIN -> AspectRatioFrameLayout.RESIZE_MODE_FIT
    Fit.COVER -> AspectRatioFrameLayout.RESIZE_MODE_ZOOM
    Fit.FILL -> AspectRatioFrameLayout.RESIZE_MODE_FILL
}

internal val Fit.scaleType: ImageView.ScaleType get() = when (this) {
    Fit.CONTAIN -> ImageView.ScaleType.FIT_CENTER
    Fit.COVER -> ImageView.ScaleType.CENTER_CROP
    Fit.FILL -> ImageView.ScaleType.FIT_XY
}

/** A stream with no end: live per Media3, or no known duration once it is ready. */
internal object LiveStream {
    fun isLive(isCurrentMediaItemLive: Boolean, durationMs: Long): Boolean =
        isCurrentMediaItemLive || durationMs == C.TIME_UNSET || durationMs <= 0L
}
