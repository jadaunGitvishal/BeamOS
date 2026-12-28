package com.remotedisplay.player.service

/**
 * Whether the server has answered device:registered on the CURRENT connection. Until then
 * nothing except device:register may be sent: an event that overtakes the registration is
 * unauthenticated, and older servers answer it with an auth-error.
 *
 * Connections are compared by identity, so a late callback of a replaced socket never opens
 * or closes the gate of the new one. (Pure Kotlin: unit-tested without Socket.IO.)
 */
class RegistrationGate {
    private var current: Any? = null
    private var open = false

    /** How many connections have registered; changes on every reconnect, not on a refresh. */
    @get:Synchronized var registrations = 0
        private set

    /** A new socket is about to connect. */
    @Synchronized fun opening(conn: Any) { current = conn; open = false }

    /** [conn] connected, or reconnected: it has to register again. */
    @Synchronized fun connected(conn: Any) { if (conn === current) open = false }

    @Synchronized fun registered(conn: Any) {
        if (conn !== current || open) return
        open = true
        registrations++
    }

    /** Disconnected, rejected or removed from the server. */
    @Synchronized fun lost(conn: Any) { if (conn === current) open = false }

    /** False for a socket that was replaced or closed: its late events must be ignored. */
    @Synchronized fun isCurrent(conn: Any): Boolean = conn === current

    @Synchronized fun closed() { current = null; open = false }

    @Synchronized fun isOpen(conn: Any?): Boolean = open && conn != null && conn === current
}

/** What a device:auth-error means. */
object AuthError {
    private val REJECTED_CODES = setOf("invalid_token", "device_blocked")
    // Servers from before the codes: recognised by their message.
    private val REJECTED_MESSAGES = setOf("Invalid device token", "Device blocked")
    private const val RETRY_MIN_MS = 5_000L
    private const val RETRY_MAX_MS = 60_000L

    /**
     * True for a real rejection, the only case that clears the credentials. Anything unknown
     * is temporary: a display that keeps retrying can recover by itself, one that dropped its
     * credentials needs a person on site.
     */
    fun isRejection(code: String?, message: String?): Boolean =
        if (!code.isNullOrEmpty()) code in REJECTED_CODES else message in REJECTED_MESSAGES

    /** 5s, 10s, 20s, 40s, then every 60s ([attempt] is 0 for the first retry). */
    fun retryDelayMs(attempt: Int): Long =
        (RETRY_MIN_MS shl attempt.coerceIn(0, 10)).coerceAtMost(RETRY_MAX_MS)
}
