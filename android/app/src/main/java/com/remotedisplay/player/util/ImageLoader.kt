package com.remotedisplay.player.util

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.util.Log
import androidx.exifinterface.media.ExifInterface
import java.io.ByteArrayInputStream
import java.io.File
import java.net.URL

/** A decoded image: [srcW] x [srcH] is the upright original, [plan] the size asked for. */
class LoadedImage(val bitmap: Bitmap, val srcW: Int, val srcH: Int, val plan: ImageSizing.Plan)

/**
 * Safe bitmap loader. Reads the dimensions first, then decodes to the pixels the image covers
 * on screen (ImageSizing), upright (EXIF). A 4000x3000 photo shown whole on a 1080p screen
 * becomes 1440x1080. Memory stays bounded by [limits]; if it runs out anyway, the next smaller
 * size is used.
 *
 * All exceptions, including OutOfMemoryError, return null so the caller can skip the
 * item rather than crashing the whole app.
 */
object ImageLoader {
    private const val TAG = "ImageLoader"
    // Android refuses to draw a bitmap over 100 MB (it throws while drawing).
    private const val MAX_DRAWABLE_BYTES = 96L * 1024 * 1024
    // BitmapFactory ignores EXIF for these; for others (HEIF) it applies the turn itself.
    private val EXIF_TYPES = setOf("image/jpeg", "image/png", "image/webp")

    // A third of the app's heap: the image on screen and the next one fit side by side.
    private val limits: ImageSizing.Limits by lazy {
        ImageSizing.Limits(minOf(Runtime.getRuntime().maxMemory() / 3, MAX_DRAWABLE_BYTES), TextureLimit.maxSide)
    }

    fun screenWidth(ctx: Context): Int = ctx.resources.displayMetrics.widthPixels
    fun screenHeight(ctx: Context): Int = ctx.resources.displayMetrics.heightPixels

    /** The size [w] x [h] with [fit] needs, for an image already loaded as [image]. */
    fun planFor(image: LoadedImage, w: Int, h: Int, fit: Fit): ImageSizing.Plan =
        ImageSizing.plan(image.srcW, image.srcH, w, h, fit, limits)

    fun decodeFile(file: File, w: Int, h: Int, fit: Fit): LoadedImage? =
        decode(file.name, w, h, fit,
            decoder = { BitmapFactory.decodeFile(file.absolutePath, it) },
            exif = { ExifInterface(file.absolutePath) })

    fun decodeUrl(url: String, w: Int, h: Int, fit: Fit): LoadedImage? {
        // Reject anything that isn't HTTP/HTTPS. URL.openConnection() otherwise
        // happily handles file://, jar:, ftp:, etc. — which would let a server-supplied
        // remote_url read local files off the device or talk to internal services.
        val scheme = try { URL(url).protocol?.lowercase() } catch (_: Throwable) { null }
        if (scheme != "http" && scheme != "https") {
            Log.w(TAG, "Rejecting non-http(s) URL scheme: $scheme")
            return null
        }
        return try {
            val bytes = URL(url).openConnection().apply {
                connectTimeout = 10_000
                readTimeout = 30_000
            }.getInputStream().use { it.readBytes() }
            decode(url, w, h, fit,
                decoder = { BitmapFactory.decodeByteArray(bytes, 0, bytes.size, it) },
                exif = { ExifInterface(ByteArrayInputStream(bytes)) })
        } catch (e: OutOfMemoryError) {
            Log.e(TAG, "OOM downloading $url: ${e.message}")
            null
        } catch (e: Throwable) {
            Log.e(TAG, "Failed to download $url: ${e.message}")
            null
        }
    }

    private fun decode(
        name: String, w: Int, h: Int, fit: Fit,
        decoder: (BitmapFactory.Options) -> Bitmap?, exif: () -> ExifInterface
    ): LoadedImage? {
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            decoder(bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                Log.w(TAG, "Invalid image dimensions for $name")
                return null
            }
            val turn = if (bounds.outMimeType !in EXIF_TYPES) ExifTurn.of(1) else try {
                ExifTurn.of(exif().getAttributeInt(ExifInterface.TAG_ORIENTATION, 1))
            } catch (e: Throwable) { ExifTurn.of(1) }
            val srcW = if (turn.swapsSides) bounds.outHeight else bounds.outWidth
            val srcH = if (turn.swapsSides) bounds.outWidth else bounds.outHeight
            val plan = ImageSizing.plan(srcW, srcH, w, h, fit, limits)
            val bitmap = ImageSizing.decode(plan, srcW, srcH) { p ->
                if (p != plan) Log.w(TAG, "Not enough memory for $name, trying ${p.width}x${p.height}")
                decoder(options(p, srcW, srcH))?.let { upright(it, turn) }
            }
            if (bitmap == null) { Log.e(TAG, "Failed to decode $name"); null }
            else LoadedImage(bitmap, srcW, srcH, plan)
        } catch (e: Throwable) {
            Log.e(TAG, "Failed to decode $name: ${e.message}")
            null
        }
    }

    // inSampleSize only halves; the density pair makes the decoder scale the rest of the way,
    // so the larger intermediate image never lands on the app's heap.
    private fun options(p: ImageSizing.Plan, srcW: Int, srcH: Int) = BitmapFactory.Options().apply {
        inSampleSize = p.sample
        val from = maxOf(srcW, srcH) / p.sample
        val to = maxOf(p.width, p.height)
        if (to < from) { inScaled = true; inDensity = from; inTargetDensity = to }
    }

    private fun upright(b: Bitmap, turn: ExifTurn): Bitmap {
        val out = if (turn.isNone) b else {
            val m = Matrix().apply {
                setRotate(turn.degrees.toFloat())
                if (turn.mirror) postScale(-1f, 1f)
            }
            try { Bitmap.createBitmap(b, 0, 0, b.width, b.height, m, true) } finally { b.recycle() }
        }
        out.density = Bitmap.DENSITY_NONE // the densities above were only for scaling
        return out
    }
}
