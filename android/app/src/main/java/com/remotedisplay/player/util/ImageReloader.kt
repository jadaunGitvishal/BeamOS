package com.remotedisplay.player.util

import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.ImageView

/** Loads one image again, at another size. */
typealias ImageSource = (w: Int, h: Int, fit: Fit) -> LoadedImage?

/**
 * Ref 46: when to load the image on screen again. Several size changes in a row (entering a
 * wall changes the stage, then the fit) become one load, only one load runs at a time, and a
 * size that couldn't be loaded isn't tried again. (Pure Kotlin: ImageReloader is the shell.)
 *
 * [S] is a size to load; [larger] tells whether the second needs more pixels than the first.
 */
class ReloadPlanner<S : Any>(private val larger: (S, S) -> Boolean) {
    private var have: S? = null
    private var want: S? = null
    private var gen = 0
    private var running = false

    /** A new image is on screen, loaded for [size]; null = no image. */
    fun shown(size: S?) { gen++; have = size; want = null }

    fun wanted(size: S) { want = size }

    /** The load to start now, with a token for [finished]; null = nothing to do. */
    fun next(): Pair<S, Int>? {
        val h = have ?: return null
        val w = want ?: return null
        if (running || !larger(h, w)) return null
        running = true
        return w to gen
    }

    /** A load ended, well or not. True if its image is still the one on screen. Call [next] again. */
    fun finished(size: S, token: Int): Boolean {
        running = false
        if (token != gen) return false
        have = size
        return true
    }
}

/**
 * The image an ImageView shows, loaded again when its area grows (zone resize, screen
 * rotation, wall, fit change). The current image stays on screen until the larger one is
 * ready, and stays if that fails. Main thread only.
 */
class ImageReloader(private val view: ImageView) {
    private data class Size(val w: Int, val h: Int, val fit: Fit, val plan: ImageSizing.Plan)

    private val main = Handler(Looper.getMainLooper())
    private val planner = ReloadPlanner<Size> { a, b -> ImageSizing.needsLarger(a.plan, b.plan) }
    private val start = Runnable { startNext() }
    private var source: ImageSource? = null
    private var loaded: LoadedImage? = null

    fun shown(image: LoadedImage, from: ImageSource) {
        loaded = image
        source = from
        planner.shown(Size(0, 0, Fit.CONTAIN, image.plan))
    }

    fun clear() {
        main.removeCallbacks(start)
        loaded = null
        source = null
        planner.shown(null)
    }

    fun resized(w: Int, h: Int, fit: Fit) {
        val now = loaded ?: return
        if (w <= 0 || h <= 0) return
        planner.wanted(Size(w, h, fit, ImageLoader.planFor(now, w, h, fit)))
        main.removeCallbacks(start)
        main.post(start)
    }

    private fun startNext() {
        val load = source ?: return
        val (size, token) = planner.next() ?: return
        Thread {
            val next = load(size.w, size.h, size.fit)
            main.post {
                val now = loaded
                // Smaller than what is showing: memory ran out, keep the current one.
                if (planner.finished(size, token) && now != null && next != null && next.bitmap.width > now.bitmap.width) {
                    try {
                        view.setImageBitmap(next.bitmap)
                        loaded = next
                        Log.i("ImageReloader", "Image reloaded at ${next.bitmap.width}x${next.bitmap.height}")
                    } catch (e: Throwable) { Log.e("ImageReloader", "setImageBitmap failed: ${e.message}") }
                }
                startNext()
            }
        }.start()
    }
}
