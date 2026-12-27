package com.remotedisplay.player.remote

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import androidx.annotation.RequiresApi
import com.remotedisplay.player.player.render.FrameFallback
import com.remotedisplay.player.player.render.FrameSource
import java.io.ByteArrayOutputStream
import java.util.WeakHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Ref 38 (rendering, auto only): remote-view screenshots that never build a full-size
 * bitmap and never show a black video area.
 *  - Every image is made at the size that is sent (at most 960 px wide): the view tree
 *    is drawn through a scaled canvas, a TextureView is read with getBitmap(small), a
 *    SurfaceView with PixelCopy (Android 7+) on a background thread.
 *  - Draw order matches the screen: view tree, then video, then the overlays above the
 *    video (intro, status, PiP, stats) again.
 *  - A failed SurfaceView copy is retried once; then the last good frame of that view
 *    (under 30 s old, labelled with its age); then a labelled card.
 * Legacy mode never comes here: it keeps ScreenshotCapture's existing code.
 */
class FrameCapture(
    private val overlays: () -> List<View>,
    private val videoLabel: () -> String?,
    /** A SurfaceView copy failed twice in a row (feeds the session TextureView fallback). */
    private val onCopyFailure: () -> Unit
) {
    companion object {
        private const val TAG = "FrameCapture"
        private const val MAX_WIDTH = 960
    }

    private val main = Handler(Looper.getMainLooper())
    private val copyThread: HandlerThread by lazy { HandlerThread("frame-copy").apply { start() } }
    private val copyHandler: Handler by lazy { Handler(copyThread.looper) }

    private class LastGood(val bitmap: Bitmap, val atMs: Long)
    private val lastGood = WeakHashMap<View, LastGood>()

    private class Target(val view: View, val rect: Rect)
    private class Stage(val bitmap: Bitmap, val canvas: Canvas, val scale: Float, val targets: List<Target>)

    fun capture(root: View, quality: Int): String? {
        val onMain = Looper.myLooper() == Looper.getMainLooper()
        val stage = onMainSync { drawStage(root) } ?: return null
        try {
            for (t in stage.targets) drawVideo(stage, t, onMain)
            onMainSync { drawOverlays(root, stage) }
            return encode(stage.bitmap, quality)
        } catch (t: Throwable) {
            Log.e(TAG, "capture failed: ${t.message}", t)
            return null
        } finally {
            stage.bitmap.recycle()
        }
    }

    // ---- main thread ------------------------------------------------------------

    private fun drawStage(root: View): Stage? {
        val (sw, sh) = FrameFallback.scaledSize(root.width, root.height, MAX_WIDTH)
        if (sw <= 0 || sh <= 0) { Log.w(TAG, "root has no size"); return null }
        val scale = sw.toFloat() / root.width
        val bmp = Bitmap.createBitmap(sw, sh, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        canvas.drawColor(Color.BLACK)
        canvas.save()
        canvas.scale(scale, scale)
        root.draw(canvas)
        canvas.restore()
        val targets = ArrayList<Target>()
        collectVideoViews(root, root, scale, targets)
        return Stage(bmp, canvas, scale, targets)
    }

    private fun collectVideoViews(v: View, root: View, scale: Float, out: MutableList<Target>) {
        if (v.visibility != View.VISIBLE) return
        if (v is TextureView || v is SurfaceView) {
            if (v.isShown && v.width > 0 && v.height > 0) out.add(Target(v, rectIn(root, v, scale)))
            return
        }
        if (v is ViewGroup) for (i in 0 until v.childCount) collectVideoViews(v.getChildAt(i), root, scale, out)
    }

    private fun rectIn(root: View, v: View, scale: Float): Rect {
        val a = IntArray(2); val r = IntArray(2)
        v.getLocationInWindow(a); root.getLocationInWindow(r)
        val x = ((a[0] - r[0]) * scale).toInt()
        val y = ((a[1] - r[1]) * scale).toInt()
        return Rect(x, y, x + (v.width * scale).toInt().coerceAtLeast(1), y + (v.height * scale).toInt().coerceAtLeast(1))
    }

    private fun drawOverlays(root: View, stage: Stage) {
        if (stage.targets.isEmpty() || stage.bitmap.isRecycled) return
        for (o in overlays()) {
            if (!o.isShown || o.width <= 0 || o.height <= 0 || !axisAligned(o, root)) continue
            val a = IntArray(2); val r = IntArray(2)
            o.getLocationInWindow(a); root.getLocationInWindow(r)
            stage.canvas.save()
            stage.canvas.scale(stage.scale, stage.scale)
            stage.canvas.translate((a[0] - r[0]).toFloat(), (a[1] - r[1]).toFloat())
            o.draw(stage.canvas)
            stage.canvas.restore()
        }
    }

    /** Overlays inside a rotated stage are left as drawn by the view tree (as before). */
    private fun axisAligned(v: View, root: View): Boolean {
        var cur: View? = v
        while (cur != null) {
            if (cur.rotation != 0f || cur.scaleX != 1f || cur.scaleY != 1f) return false
            if (cur === root) return true
            cur = cur.parent as? View
        }
        return true
    }

    // ---- video areas --------------------------------------------------------------

    private fun drawVideo(stage: Stage, t: Target, onMain: Boolean) {
        val w = t.rect.width(); val h = t.rect.height()
        val frame: Bitmap? = when (val v = t.view) {
            is TextureView -> onMainSync {
                if (!v.isAvailable) null else Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also { v.getBitmap(it) }
            }
            is SurfaceView -> if (onMain || Build.VERSION.SDK_INT < 24) null else {
                copySurface(v, w, h) ?: run { SystemClock.sleep(50); copySurface(v, w, h) }
                    ?: run { onCopyFailure(); null }
            }
            else -> null
        }
        val now = SystemClock.elapsedRealtime()
        val last = synchronized(lastGood) { lastGood[t.view] }
        when (FrameFallback.choose(frame != null, last?.let { now - it.atMs })) {
            FrameSource.FRESH -> {
                stage.canvas.drawBitmap(frame!!, null, t.rect, null)
                synchronized(lastGood) { lastGood.put(t.view, LastGood(frame, now))?.bitmap?.recycle() }
            }
            FrameSource.LAST_GOOD -> {
                stage.canvas.drawBitmap(last!!.bitmap, null, t.rect, null)
                label(stage.canvas, t.rect, "frame from ${(now - last.atMs) / 1000}s ago")
            }
            FrameSource.CARD -> card(stage.canvas, t.rect)
        }
    }

    @RequiresApi(24)
    private fun copySurface(v: SurfaceView, w: Int, h: Int): Bitmap? {
        if (!v.holder.surface.isValid) return null
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val latch = CountDownLatch(1)
        var result = -1
        try {
            PixelCopy.request(v, bmp, { r -> result = r; latch.countDown() }, copyHandler)
        } catch (t: Throwable) {
            Log.w(TAG, "PixelCopy request failed: ${t.message}")
            bmp.recycle(); return null
        }
        if (!latch.await(1, TimeUnit.SECONDS) || result != PixelCopy.SUCCESS) {
            Log.w(TAG, "PixelCopy result=$result")
            bmp.recycle(); return null
        }
        return bmp
    }

    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE }
    private val boxPaint = Paint().apply { color = Color.argb(170, 0, 0, 0) }

    private fun label(c: Canvas, r: Rect, text: String) {
        textPaint.textSize = (r.height() / 18f).coerceIn(10f, 22f)
        val pad = textPaint.textSize / 2
        val tw = textPaint.measureText(text)
        c.drawRect(r.left.toFloat(), r.top.toFloat(), r.left + tw + pad * 2, r.top + textPaint.textSize + pad * 2, boxPaint)
        c.drawText(text, r.left + pad, r.top + pad + textPaint.textSize * 0.85f, textPaint)
    }

    private fun card(c: Canvas, r: Rect) {
        c.drawRect(r, Paint().apply { color = Color.rgb(30, 41, 59) })
        textPaint.textSize = (r.height() / 14f).coerceIn(10f, 26f)
        val lines = listOfNotNull("Video playing", videoLabel(), "frame not capturable")
        var y = r.exactCenterY() - (lines.size - 1) * textPaint.textSize * 0.6f
        for (line in lines) {
            val tw = textPaint.measureText(line)
            c.drawText(line, r.exactCenterX() - tw / 2, y, textPaint)
            y += textPaint.textSize * 1.2f
        }
    }

    // ---- helpers --------------------------------------------------------------------

    private fun encode(bitmap: Bitmap, quality: Int): String {
        val stream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, stream)
        val out = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
        Log.i(TAG, "Encoded ${bitmap.width}x${bitmap.height}, size=${out.length} chars")
        return out
    }

    private fun <T> onMainSync(block: () -> T?): T? {
        if (Looper.myLooper() == Looper.getMainLooper()) return block()
        val latch = CountDownLatch(1)
        var result: T? = null
        main.post {
            try { result = block() } catch (t: Throwable) { Log.w(TAG, "main-thread step failed: ${t.message}") }
            latch.countDown()
        }
        return if (latch.await(3, TimeUnit.SECONDS)) result else null
    }
}
