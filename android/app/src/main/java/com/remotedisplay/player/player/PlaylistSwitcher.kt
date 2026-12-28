package com.remotedisplay.player.player

import org.json.JSONArray
import org.json.JSONObject

/** Whether a playlist payload can put something on screen right now. */
enum class PayloadState {
    /** At least one item whose schedule allows it now is stored (or needs no file). */
    PLAYABLE,
    /** Only items that are still to be downloaded could play now. */
    WAITING,
    /** Nothing is scheduled now, or nothing can play here. Downloading would not change it. */
    IDLE;

    companion object {
        fun of(items: List<PlaylistItem>, active: (PlaylistItem) -> Boolean, stored: (PlaylistItem) -> Boolean, decodable: (PlaylistItem) -> Boolean): PayloadState {
            var waiting = false
            for (item in items) {
                if (!active(item)) continue
                if (!stored(item)) { waiting = true; continue }
                if (decodable(item)) return PLAYABLE
            }
            return if (waiting) WAITING else IDLE
        }
    }
}

/**
 * Ref 39: which playlist payload is on screen. Normally the server's latest. When none of
 * the latest one's items is stored yet, the previous payload (with its own layout, wall and
 * orientation) stays on screen until one is. Both are saved, so a restart, also offline,
 * continues the same way.
 *
 * An emptied playlist and a suspended account always apply at once, and deleted content is
 * taken out of both payloads ([removeContent]). Main thread only.
 */
class PlaylistSwitcher(
    private val state: (JSONObject) -> PayloadState,
    private val save: (latest: String, previous: String) -> Unit
) {
    var latest: JSONObject? = null
        private set
    /** The payload still on screen while [latest] downloads; null when [latest] is on screen. */
    var previous: JSONObject? = null
        private set

    val showing: JSONObject? get() = previous ?: latest
    val isHolding: Boolean get() = previous != null

    /** A payload arrived from the server. Returns the one to show. Throws if it is malformed. */
    fun receive(payload: JSONObject): JSONObject {
        val current = showing
        val hold = !endsNow(payload) && state(payload) == PayloadState.WAITING && current != null && canStay(current)
        previous = if (hold) current else null
        latest = payload
        persist()
        return showing!!
    }

    /** Start from the saved payloads. An unreadable one is ignored. Returns the one to show. */
    fun restore(latestJson: String, previousJson: String): JSONObject? {
        val l = parse(latestJson)
        val p = parse(previousJson)
        latest = l ?: p
        previous = if (l != null && p != null && !endsNow(l) && state(l) == PayloadState.WAITING && canStay(p)) p else null
        return showing
    }

    /** Something changed (a file was stored, time passed). Returns [latest] if it takes over now. */
    fun recheck(): JSONObject? {
        if (previous == null || !settle()) return null
        persist()
        return latest
    }

    /** Content was deleted on the server. Returns the payload to show again, or null if neither had it. */
    fun removeContent(contentId: String): JSONObject? {
        val l = latest?.let { without(it, contentId) }
        val p = previous?.let { without(it, contentId) }
        if (l == null && p == null) return null
        if (l != null) latest = l
        if (p != null) previous = p
        settle()
        persist()
        return showing
    }

    fun clear() { latest = null; previous = null }

    /** Content ids with a local file in either payload: never evicted from the cache. */
    fun contentIds(): Set<String> = fileIds(latest) + fileIds(previous)

    /** Content only the payload being replaced still uses. */
    fun heldOnlyIds(): Set<String> = fileIds(previous) - fileIds(latest)

    // Drop [previous] when it is no longer needed or can't play any more. True if dropped.
    private fun settle(): Boolean {
        val p = previous ?: return false
        val l = latest ?: return false
        if (!endsNow(l) && state(l) == PayloadState.WAITING && canStay(p)) return false
        previous = null
        return true
    }

    private fun canStay(p: JSONObject) = !endsNow(p) && state(p) == PayloadState.PLAYABLE

    private fun persist() = save(latest?.toString() ?: "", previous?.toString() ?: "")

    private fun parse(json: String): JSONObject? {
        if (json.isEmpty()) return null
        return try { JSONObject(json).also { if (!endsNow(it)) state(it) } } catch (e: Exception) { null }
    }

    companion object {
        fun isSuspended(p: JSONObject?): Boolean = p?.optBoolean("suspended", false) == true

        // Suspended or empty: applies at once, and is never kept in place of a newer payload.
        private fun endsNow(p: JSONObject): Boolean = isSuspended(p) || p.getJSONArray("assignments").length() == 0

        private fun contentId(a: JSONObject) = if (a.isNull("content_id")) "" else a.optString("content_id", "")

        private fun without(p: JSONObject, id: String): JSONObject? {
            val all = p.optJSONArray("assignments") ?: return null
            val kept = JSONArray()
            for (i in 0 until all.length()) all.getJSONObject(i).let { if (contentId(it) != id) kept.put(it) }
            if (kept.length() == all.length()) return null
            return JSONObject(p.toString()).put("assignments", kept)
        }

        private fun fileIds(p: JSONObject?): Set<String> {
            val all = p?.optJSONArray("assignments") ?: return emptySet()
            return PlaylistItem.listOf(all).filter { it.needsFile }.map { it.contentId }.filter { it.isNotEmpty() }.toSet()
        }
    }
}
