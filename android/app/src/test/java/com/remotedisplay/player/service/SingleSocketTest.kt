package com.remotedisplay.player.service

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Connect on the setup screen always registers again, and there is never a second socket (#148). */
class SingleSocketTest {
    private val url = "http://server"
    private val gate = RegistrationGate()
    private val opened = mutableListOf<FakeSocket>()

    private inner class FakeSocket { var open = true; var registers = 0 }
    private val sockets = SingleSocket<FakeSocket>(close = { it.open = false })

    // As WebSocketService.connect() does it; the fake server connects at once.
    private fun connect(registerAgain: Boolean = false, to: String = url): Boolean {
        val isNew = sockets.connect(to, registerAgain, closing = { gate.closed() }) {
            assertEquals("the old socket is closed before a new one opens", 0, opened.count { it.open })
            FakeSocket().also { opened += it; gate.opening(it) }
        }
        if (isNew) sockets.current!!.let { gate.connected(it); it.registers++ }
        assertEquals(1, opened.count { it.open })
        return isNew
    }

    @Test fun connectAfterARejection_registersAgain_withTheOldSocketStillOpen() {
        connect()
        val old = sockets.current!!
        gate.registered(old)
        gate.lost(old) // device:auth-error (rejected) or device:unpaired: the socket stays open
        assertTrue(old.open)
        assertFalse("the setup screen starting the service reuses it", connect())

        assertTrue(connect(registerAgain = true))
        val new = sockets.current!!
        assertFalse(old.open)
        assertEquals(1, new.registers)
        gate.registered(new)
        assertTrue(gate.isOpen(new))
    }

    @Test fun everyConnectRegistersAgain_oneSocketAtATime() {
        repeat(4) { connect(registerAgain = true) }
        assertEquals(4, opened.size)
        assertTrue(opened.all { it.registers == 1 })
        assertEquals(1, opened.count { it.open })
    }

    @Test fun lateEventsOfTheReplacedSocketAreIgnored() {
        connect()
        val old = sockets.current!!
        connect(registerAgain = true)
        assertFalse(gate.isCurrent(old))
        assertTrue(gate.isCurrent(sockets.current!!))
    }

    @Test fun bindsAndRestartsStillReuseTheSocket() {
        connect()
        val s = sockets.current
        repeat(8) { assertFalse(connect()) }
        assertSame(s, sockets.current)
        sockets.inert(s!!) // closed by the server
        assertTrue(connect())
        sockets.inert(s) // late event of the old socket
        assertFalse(connect())
        assertTrue(connect(to = "http://other"))
        sockets.close()
        assertNull(sockets.current)
        assertEquals(0, opened.count { it.open })
        assertFalse(gate.isCurrent(opened.first()))
    }
}
