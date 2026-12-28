package com.remotedisplay.player.player

import com.remotedisplay.player.player.ZoneSizing.Rect
import com.remotedisplay.player.player.ZoneSizing.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Ref 39: zones get the size the container has AFTER a rotation or wall change. */
class ZoneSizingTest {
    // The left half and the top-right quarter.
    private val zones = listOf(zone("a", 0f, 0f, 50f, 100f), zone("b", 50f, 0f, 50f, 50f))
    private fun zone(id: String, x: Float, y: Float, w: Float, h: Float) = Zone(id, id, x, y, w, h, 0, "content", "cover")

    /** The container as Android behaves: the new size arrives with the layout, not before. */
    private inner class Stage(var w: Int, var h: Int) {
        val sizing = ZoneSizing()
        var gen = 0
        var pending = false
        private var next = w to h
        /** What is on screen: the content name and each zone's rectangle. */
        var content: String? = null
        var rects: List<Rect>? = null
        var renders = 0
        private var toRender: String? = null

        fun requestSize(w: Int, h: Int) { next = w to h; pending = true }
        fun remove() { gen++; sizing.clear(); content = null; rects = null }
        fun show(name: String) { gen++; toRender = name; render() }
        private fun render() {
            if (sizing.render(gen, pending, w, h) != Step.RENDER) return
            renders++; content = toRender; place()
        }
        private fun place() { rects = zones.map { ZoneSizing.rect(it, w, h) } }
        fun layout(): Step {
            w = next.first; h = next.second; pending = false
            return sizing.laidOut(gen, pending, w, h).also {
                if (it == Step.RENDER) render()
                if (it == Step.RESIZE) place()
            }
        }
    }
    private val landscape = listOf(Rect(0, 0, 960, 1080), Rect(960, 0, 960, 540))
    private val portrait = listOf(Rect(0, 0, 540, 1920), Rect(540, 0, 540, 960))

    @Test fun landscapeToPortrait_newZonesWaitForTheLayout() {
        val s = Stage(1920, 1080)
        s.show("old")
        assertEquals(landscape, s.rects)
        s.requestSize(1080, 1920); s.remove(); s.show("new")
        assertNull("not at the old size", s.rects)
        assertEquals(Step.RENDER, s.layout())
        assertEquals("new", s.content)
        assertEquals(portrait, s.rects)
        assertEquals("rendered once", 2, s.renders)
    }

    @Test fun landscapeToPortrait_sameZonesAreResizedNotRestarted() {
        val s = Stage(1920, 1080)
        s.show("same")
        s.requestSize(1080, 1920) // unchanged content: show() doesn't render again
        assertEquals(Step.RESIZE, s.layout())
        assertEquals(portrait, s.rects)
        assertEquals(1, s.renders)
        assertEquals("the resize's own layout changes nothing", Step.NONE, s.layout())
        s.requestSize(1920, 1080)
        assertEquals(Step.RESIZE, s.layout())
        assertEquals(landscape, s.rects)
    }

    @Test fun wallToPortraitZones() {
        val s = Stage(3840, 2160) // this screen's slice of a 2x2 wall; no zones
        s.requestSize(1920, 1080) // leaving the wall
        s.requestSize(1080, 1920) // then the orientation, before any layout
        s.show("zones")
        assertNull(s.rects)
        s.layout()
        assertEquals(portrait, s.rects)
    }

    @Test fun restoreAtStartup_containerHasNoSizeYet() {
        val s = Stage(0, 0)
        s.requestSize(1080, 1920)
        s.show("restored")
        assertNull(s.rects)
        s.layout()
        assertEquals("restored", s.content)
        assertEquals(portrait, s.rects)
        assertEquals(Step.NONE, s.layout())
    }

    @Test fun startupLayoutWithoutASizeKeepsWaiting() {
        val z = ZoneSizing()
        assertEquals(Step.WAIT, z.render(1, false, 0, 0))
        assertEquals(Step.WAIT, z.laidOut(1, false, 0, 0))
        assertEquals("another layout was requested meanwhile", Step.WAIT, z.laidOut(1, true, 1920, 1080))
        assertEquals(Step.RENDER, z.laidOut(1, false, 1080, 1920))
    }

    @Test fun waitingRenderIsDroppedWhenTheZonesAreGone_andOnlyTheNewestRuns() {
        val s = Stage(1920, 1080)
        s.requestSize(1080, 1920); s.show("a"); s.remove()
        assertEquals(Step.NONE, s.layout())
        assertNull(s.content)
        s.requestSize(1920, 1080); s.show("b"); s.show("c")
        s.layout()
        assertEquals("c", s.content)
        assertEquals(1, s.renders)
        val z = ZoneSizing()
        z.render(1, true, 1920, 1080)
        assertEquals("a newer update came in", Step.NONE, z.laidOut(2, false, 1080, 1920))
    }

    @Test fun noPendingLayout_rendersAtOnce() {
        val s = Stage(1920, 1080)
        s.show("x")
        assertEquals("x", s.content)
        assertEquals(Step.NONE, s.layout())
    }
}
