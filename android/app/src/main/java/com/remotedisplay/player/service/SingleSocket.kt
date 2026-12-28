package com.remotedisplay.player.service

/**
 * #148: holds the ONE socket of this display. Every open goes through here and closes the
 * previous socket first, so there are never two. Whether to open at all is [ConnectionGuard]'s
 * decision, except for a [connect] with fresh = true. (Pure Kotlin: unit-tested without
 * Socket.IO.)
 */
class SingleSocket<S : Any>(private val close: (S) -> Unit) {
    @Volatile var current: S? = null
        private set
    /** Connected, or Socket.IO is reconnecting it by itself. */
    @Volatile private var active = false
    private var url: String? = null

    /**
     * Opens a socket to [url] unless the current one can be reused.
     * [fresh]: someone asked for a new registration (Connect or an activation code on the setup
     * screen). A socket whose registration was rejected or removed stays connected and never
     * registers again, so it is always replaced.
     * [closing] runs before the old socket is closed. Returns false if the socket was reused.
     */
    @Synchronized
    fun connect(url: String, fresh: Boolean, closing: () -> Unit = {}, open: () -> S): Boolean {
        if (!fresh && !ConnectionGuard.shouldOpenNewSocket(current != null, this.url == url, active)) return false
        closing()
        close()
        this.url = url
        active = true
        current = open()
        return true
    }

    /** The server closed [s]: Socket.IO won't reconnect it, the next connect() opens a new one. */
    @Synchronized
    fun inert(s: S) { if (s === current) active = false }

    @Synchronized
    fun close() {
        active = false
        val s = current ?: return
        current = null
        close(s)
    }
}
