package com.remotedisplay.player.data

/**
 * Keeps a cached playlist that crashes the app from crashing it on every launch. Each
 * restore is counted before it runs, and the count is cleared once the app has stayed up
 * for a while (or closed normally). After [MAX_ATTEMPTS] restores without that, one launch
 * skips the restore, so the app comes up and can receive a fresh playlist. The cache is kept:
 * short power cuts look the same as crashes.
 */
class RestoreGuard(private val load: () -> Int, private val save: (Int) -> Unit) {
    /** True: go ahead and restore. False: skip it this time. */
    fun begin(): Boolean {
        val attempts = load()
        if (attempts >= MAX_ATTEMPTS) { save(0); return false }
        save(attempts + 1)
        return true
    }

    fun survived() = save(0)

    companion object {
        const val MAX_ATTEMPTS = 3
        const val SURVIVED_AFTER_MS = 30_000L
    }
}
