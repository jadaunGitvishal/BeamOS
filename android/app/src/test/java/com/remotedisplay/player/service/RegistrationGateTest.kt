package com.remotedisplay.player.service

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ref 39: a reconnecting display sends only device:register, and never unpairs itself. */
class RegistrationGateTest {
    private val gate = RegistrationGate()
    private val a = Any()
    private val b = Any()

    @Test fun closedUntilRegistered_andAgainAfterEveryReconnect() {
        gate.opening(a)
        gate.connected(a)
        assertFalse(gate.isOpen(a))
        gate.registered(a)
        assertTrue(gate.isOpen(a))
        gate.lost(a)
        assertFalse(gate.isOpen(a))
        gate.connected(a) // Socket.IO reconnects the same socket object
        assertFalse(gate.isOpen(a))
        gate.registered(a)
        assertTrue(gate.isOpen(a))
        assertEquals(2, gate.registrations)
    }

    @Test fun reconnectWithoutADisconnectEventStillCloses() {
        gate.opening(a); gate.connected(a); gate.registered(a)
        gate.connected(a)
        assertFalse(gate.isOpen(a))
    }

    @Test fun lateEventsOfAReplacedSocketAreIgnored() {
        gate.opening(a); gate.connected(a)
        gate.opening(b); gate.connected(b)
        gate.registered(a)
        assertFalse(gate.isOpen(b))
        assertFalse(gate.isOpen(a))
        gate.registered(b)
        gate.lost(a)
        assertTrue(gate.isOpen(b))
    }

    @Test fun playlistRefreshIsNotANewRegistration() {
        gate.opening(a); gate.connected(a); gate.registered(a); gate.registered(a)
        assertEquals(1, gate.registrations)
        assertFalse(gate.isOpen(null))
    }

    @Test fun onlyARealRejectionClearsCredentials() {
        assertTrue(AuthError.isRejection("invalid_token", "x"))
        assertTrue(AuthError.isRejection("device_blocked", "x"))
        assertFalse(AuthError.isRejection("registration_failed", "Registration failed, please retry."))
        assertFalse(AuthError.isRejection("recently_active", "x"))
        assertFalse(AuthError.isRejection("something_new", "x"))
    }

    @Test fun serversWithoutCodes() {
        assertTrue(AuthError.isRejection("", "Invalid device token"))
        assertTrue(AuthError.isRejection(null, "Device blocked"))
        assertFalse(AuthError.isRejection("", "Not authenticated. Send device:register first."))
        assertFalse(AuthError.isRejection("", "Registration failed, please retry."))
        assertFalse(AuthError.isRejection(null, null))
    }

    @Test fun retryDelayGrowsToAMinute() {
        assertEquals(listOf(5000L, 10000L, 20000L, 40000L, 60000L, 60000L), (0..5).map { AuthError.retryDelayMs(it) })
        assertEquals(60000L, AuthError.retryDelayMs(Int.MAX_VALUE))
    }
}
