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
 */
class ZonePlayTracker(
    private val onStart: (ZonePlay) -> Unit,
    private val onEnd: (ZonePlay, endedAtMs: Long) -> Unit,
    private val newSessionId: () -> String = { UUID.randomUUID().toString() }
) {
    private val open = mutableMapOf<String, ZonePlay>()

    fun start(zoneId: String, contentId: String?, name: String, durationSec: Int, nowMs: Long): ZonePlay {
        end(zoneId, nowMs)
        val p = ZonePlay(zoneId, contentId?.ifEmpty { null }, name, durationSec, newSessionId(), nowMs)
        open[zoneId] = p
        onStart(p)
        return p
    }

    /** Close and reopen the zone's play for the same item (a loop, or a lone item's next period). */
    fun restart(zoneId: String, nowMs: Long): ZonePlay? {
        val p = open[zoneId] ?: return null
        return start(zoneId, p.contentId, p.name, p.durationSec, nowMs)
    }

    fun end(zoneId: String, nowMs: Long) {
        open.remove(zoneId)?.let { onEnd(it, nowMs) }
    }

    fun endAll(nowMs: Long) {
        open.keys.toList().forEach { end(it, nowMs) }
    }

    fun openPlay(zoneId: String): ZonePlay? = open[zoneId]
}
