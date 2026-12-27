package com.remotedisplay.player.player

import java.util.UUID

/** One play of one item in one zone (proof-of-play for multi-zone layouts). */
data class ZonePlay(
    val zoneId: String,
    val contentId: String?,   // null for widgets
    val name: String,
    val durationSec: Int,
    val sessionId: String,
    val startedAtMs: Long
)

/**
 * Proof-of-play for zones: at most one open play per zone. Starting a play in a zone
 * first closes the zone's open one, so a zone can never have two plays counting at
 * once, and every start gets exactly one end (on the next item, a loop, an idle zone,
 * a re-render or cleanup). Pure (no Android), so it is unit-tested directly.
 *
 * A play is only logged once its item is really on screen: [prepare] holds it as pending,
 * and [showing] (first video frame drawn, image bitmap set) logs its start. An item that
 * fails before it shows logs nothing. Each end says whether the play completed: false for
 * a failure or an interruption.
 */
class ZonePlayTracker(
    private val onStart: (ZonePlay) -> Unit,
    private val onEnd: (ZonePlay, endedAtMs: Long, completed: Boolean) -> Unit,
    private val newSessionId: () -> String = { UUID.randomUUID().toString() }
) {
    private class Pending(val token: Long, val contentId: String?, val name: String, val durationSec: Int)

    private val open = mutableMapOf<String, ZonePlay>()
    private val pending = mutableMapOf<String, Pending>()
    private var seq = 0L

    /**
     * A new item is about to show in the zone. Closes the zone's open play (completed as
     * [prevCompleted]) and holds the new one until [showing] is called with the returned token.
     */
    fun prepare(zoneId: String, contentId: String?, name: String, durationSec: Int, nowMs: Long, prevCompleted: Boolean = true): Long {
        end(zoneId, nowMs, prevCompleted)
        val token = ++seq
        pending[zoneId] = Pending(token, contentId?.ifEmpty { null }, name, durationSec)
        return token
    }

    /**
     * The prepared item is on screen: log its start. Ignored when the zone has moved on to
     * another item since (a late image load or frame), or when it was already logged.
     */
    fun showing(zoneId: String, token: Long, nowMs: Long): ZonePlay? {
        val p = pending[zoneId]?.takeIf { it.token == token } ?: return null
        pending.remove(zoneId)
        val play = ZonePlay(zoneId, p.contentId, p.name, p.durationSec, newSessionId(), nowMs)
        open[zoneId] = play
        onStart(play)
        return play
    }

    /** Prepare and log at once, for an item that is on screen as soon as it is set up. */
    fun start(zoneId: String, contentId: String?, name: String, durationSec: Int, nowMs: Long, prevCompleted: Boolean = true): ZonePlay =
        showing(zoneId, prepare(zoneId, contentId, name, durationSec, nowMs, prevCompleted), nowMs)!!

    /** Close (completed) and reopen the zone's play for the same item (a loop, or a lone item's next period). */
    fun restart(zoneId: String, nowMs: Long): ZonePlay? {
        val p = open[zoneId] ?: return null
        return start(zoneId, p.contentId, p.name, p.durationSec, nowMs)
    }

    /** Close the zone's play, if one was logged, and drop a pending one. */
    fun end(zoneId: String, nowMs: Long, completed: Boolean = true) {
        pending.remove(zoneId)
        open.remove(zoneId)?.let { onEnd(it, nowMs, completed) }
    }

    fun endAll(nowMs: Long, completed: Boolean = true) {
        (open.keys + pending.keys).toList().forEach { end(it, nowMs, completed) }
    }

    fun openPlay(zoneId: String): ZonePlay? = open[zoneId]

    /** The zone has a logged play or one waiting to show. */
    fun active(zoneId: String): Boolean = open.containsKey(zoneId) || pending.containsKey(zoneId)
}
