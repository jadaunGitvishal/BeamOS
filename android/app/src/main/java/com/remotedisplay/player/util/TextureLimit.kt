package com.remotedisplay.player.util

import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.GLES20
import android.util.Log

/**
 * The largest image side the GPU can draw. A larger bitmap isn't drawn at all (black screen),
 * which a video wall's stage could otherwise reach on older chips (4096).
 */
internal object TextureLimit {
    private const val FALLBACK = 4096

    val maxSide: Int by lazy {
        val v = try { query() } catch (t: Throwable) { Log.w("TextureLimit", "query failed: ${t.message}"); 0 }
        if (v >= 2048) v else FALLBACK
    }

    private fun query(): Int {
        val display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        // Not terminated afterwards: the display connection is shared with the app's own UI.
        if (!EGL14.eglInitialize(display, IntArray(2), 0, IntArray(2), 1)) return 0
        val configs = arrayOfNulls<EGLConfig>(1)
        val count = IntArray(1)
        val attrs = intArrayOf(
            EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
            EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT, EGL14.EGL_NONE
        )
        if (!EGL14.eglChooseConfig(display, attrs, 0, configs, 0, 1, count, 0) || count[0] == 0) return 0
        val context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT,
            intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0)
        val surface = EGL14.eglCreatePbufferSurface(display, configs[0],
            intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE), 0)
        // Put back what was current on this thread (the main thread may be drawing the UI).
        val oldDisplay = EGL14.eglGetCurrentDisplay()
        val oldDraw = EGL14.eglGetCurrentSurface(EGL14.EGL_DRAW)
        val oldRead = EGL14.eglGetCurrentSurface(EGL14.EGL_READ)
        val oldContext = EGL14.eglGetCurrentContext()
        try {
            if (!EGL14.eglMakeCurrent(display, surface, surface, context)) return 0
            val out = IntArray(1)
            GLES20.glGetIntegerv(GLES20.GL_MAX_TEXTURE_SIZE, out, 0)
            return out[0]
        } finally {
            if (oldContext != EGL14.EGL_NO_CONTEXT) EGL14.eglMakeCurrent(oldDisplay, oldDraw, oldRead, oldContext)
            else EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
            EGL14.eglDestroySurface(display, surface)
            EGL14.eglDestroyContext(display, context)
        }
    }
}
