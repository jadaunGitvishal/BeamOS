package com.remotedisplay.player.player

/**
 * Ref 39: when zones may be rendered, and when they must be resized. The container's size is
 * only right once its pending layout has run: after a rotation or a wall change it still
 * reports the old size until then. (Pure Kotlin: ZoneManager is the shell.)
 */
class ZoneSizing {
    enum class Step {
        /** Not possible yet: wait for the container's next layout. */
        WAIT,
        RENDER,
        /** Same content, new container size: only the zones' sizes and positions change. */
        RESIZE,
        NONE
    }

    data class Rect(val x: Int, val y: Int, val w: Int, val h: Int)

    private var shown: Pair<Int, Int>? = null
    private var waitingGen: Int? = null

    /** Zones are to be rendered. [gen] identifies the update, see [laidOut]. RENDER or WAIT. */
    fun render(gen: Int, layoutPending: Boolean, w: Int, h: Int): Step {
        if (layoutPending || w <= 0 || h <= 0) { waitingGen = gen; return Step.WAIT }
        waitingGen = null
        shown = w to h
        return Step.RENDER
    }

    /** The container was laid out. A render that waited for it is dropped if [gen] has moved on. */
    fun laidOut(gen: Int, layoutPending: Boolean, w: Int, h: Int): Step {
        if (layoutPending || w <= 0 || h <= 0) return Step.WAIT
        val waited = waitingGen
        waitingGen = null
        if (waited == gen) return Step.RENDER
        if (shown == null || shown == w to h) return Step.NONE
        shown = w to h
        return Step.RESIZE
    }

    /** The zones were removed. */
    fun clear() { shown = null; waitingGen = null }

    companion object {
        /** Where a zone goes in a container of [w] x [h]. */
        fun rect(z: Zone, w: Int, h: Int) = Rect(
            (z.xPercent / 100f * w).toInt(), (z.yPercent / 100f * h).toInt(),
            (z.widthPercent / 100f * w).toInt(), (z.heightPercent / 100f * h).toInt()
        )
    }
}
