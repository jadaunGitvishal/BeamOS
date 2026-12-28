package com.remotedisplay.player.data

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

class ServerConfig(context: Context) {

    private val prefs: SharedPreferences = try {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            context,
            "remote_display_secure",
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    } catch (e: Exception) {
        // Fallback to regular prefs if encryption not available
        Log.w("ServerConfig", "EncryptedSharedPreferences unavailable, using regular: ${e.message}")
        context.getSharedPreferences("remote_display", Context.MODE_PRIVATE)
    }

    var serverUrl: String
        get() = prefs.getString("server_url", "") ?: ""
        set(value) = prefs.edit().putString("server_url", value).apply()

    var deviceId: String
        get() = prefs.getString("device_id", "") ?: ""
        set(value) = prefs.edit().putString("device_id", value).apply()

    var deviceToken: String
        get() = prefs.getString("device_token", "") ?: ""
        set(value) = prefs.edit().putString("device_token", value).apply()

    var deviceName: String
        get() = prefs.getString("device_name", "Unnamed Display") ?: "Unnamed Display"
        set(value) = prefs.edit().putString("device_name", value).apply()

    // Organization name for the per-org video intro screen. Persisted (not in-memory) so an
    // offline cold-start restoring the cached playlist still shows the right intro before the
    // socket reconnects and re-sends it.
    var organizationName: String
        get() = prefs.getString("organization_name", "") ?: ""
        set(value) = prefs.edit().putString("organization_name", value).apply()

    val isProvisioned: Boolean
        get() = deviceId.isNotEmpty() && serverUrl.isNotEmpty()

    val isPaired: Boolean
        get() = prefs.getBoolean("is_paired", false)

    fun setPaired(paired: Boolean) {
        prefs.edit().putBoolean("is_paired", paired).apply()
    }

    fun clearDeviceCredentials() {
        prefs.edit()
            .remove("device_id")
            .remove("device_token")
            .remove("is_paired")
            .apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
    }

    // Playlist cache for offline cold-start
    val cachedPlaylist: String
        get() = prefs.getString("cached_playlist", "") ?: ""

    // Ref 39: the payload still on screen while cachedPlaylist's files download ("" if none).
    val previousPlaylist: String
        get() = prefs.getString("previous_playlist", "") ?: ""

    fun savePlaylists(latest: String, previous: String) {
        prefs.edit().putString("cached_playlist", latest).apply {
            if (previous.isEmpty()) remove("previous_playlist") else putString("previous_playlist", previous)
        }.apply()
    }

    fun clearPlaylistCache() {
        prefs.edit().remove("cached_playlist").remove("previous_playlist").apply()
    }

    // #139 OTA attempt state. Persisted (not in-memory) on purpose: the OTA loop is driven
    // by Fire OS restarting the app, which re-fires the update check; an in-memory counter
    // would reset on every restart and never back off. `otaTargetVersion` is the version we
    // are currently trying to install; `otaAttempts` counts install attempts for it;
    // `otaLastAttemptAt` gates the post-cap retry backoff.
    var otaTargetVersion: String
        get() = prefs.getString("ota_target_version", "") ?: ""
        set(value) = prefs.edit().putString("ota_target_version", value).apply()

    var otaAttempts: Int
        get() = prefs.getInt("ota_attempts", 0)
        set(value) = prefs.edit().putInt("ota_attempts", value).apply()

    var otaLastAttemptAt: Long
        get() = prefs.getLong("ota_last_attempt_at", 0L)
        set(value) = prefs.edit().putLong("ota_last_attempt_at", value).apply()

    // #139: true once the "entering backoff" status has been reported for the current target,
    // so the dashboard line fires on the transition only — not on every backed-off poll (Fire OS
    // restarts re-fire the check constantly). Reset on a new target / on clear.
    var otaBackoffReported: Boolean
        get() = prefs.getBoolean("ota_backoff_reported", false)
        set(value) = prefs.edit().putBoolean("ota_backoff_reported", value).apply()

    fun clearOtaState() {
        prefs.edit()
            .remove("ota_target_version")
            .remove("ota_attempts")
            .remove("ota_last_attempt_at")
            .remove("ota_backoff_reported")
            .apply()
    }

    // Ref 35 Stage B: set by DeviceAdminReceiver.onProfileProvisioningComplete() when the
    // app was just made Device Owner via QR provisioning and the QR's ADMIN_EXTRAS_BUNDLE
    // carried our registration code + server URL. That callback is a BroadcastReceiver -
    // no UI, and must return quickly - so it only persists these fields and starts
    // ProvisioningActivity, which does the actual claim POST (reusing its existing
    // claimActivationCode network path) and clears them once consumed.
    var pendingClaimCode: String
        get() = prefs.getString("pending_claim_code", "") ?: ""
        set(value) = prefs.edit().putString("pending_claim_code", value).apply()

    var pendingClaimServerUrl: String
        get() = prefs.getString("pending_claim_server_url", "") ?: ""
        set(value) = prefs.edit().putString("pending_claim_server_url", value).apply()

    fun clearPendingClaim() {
        prefs.edit()
            .remove("pending_claim_code")
            .remove("pending_claim_server_url")
            .apply()
    }

    // Ref 35 Stage C: true once an admin has deliberately turned on USB + kiosk (lock
    // task) lockdown (service.KioskLockdown.enable()). Persisted so MainActivity re-enters
    // lock task mode on every launch/reboot while kiosk mode is on - that re-entry is NOT
    // a fresh automatic activation, only the original enable() call is.
    var kioskLockdownEnabled: Boolean
        get() = prefs.getBoolean("kiosk_lockdown_enabled", false)
        set(value) = prefs.edit().putBoolean("kiosk_lockdown_enabled", value).apply()
}
