package com.remotedisplay.player.player.stats

import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.os.Build
import android.util.Log
import com.remotedisplay.player.util.DebugLog

/**
 * Ref 38 (PR 1, measurement only): reads what the device says it can decode, with
 * guards for older Android versions:
 *  - size + rate          (VideoCapabilities.areSizeAndRateSupported, API 21)
 *  - achievable rates     (getAchievableFrameRatesFor, API 23, often unreported)
 *  - max decoder instances (CodecCapabilities.getMaxSupportedInstances, API 23)
 *  - performance points   (VideoCapabilities.getSupportedPerformancePoints, API 29)
 *  - hardware / software  (MediaCodecInfo.isHardwareAccelerated/isSoftwareOnly, API 29;
 *                          name-only below that, unknown = treated as hardware)
 * Read once per process (MediaCodecList enumeration can take a few hundred ms) and
 * never on the main thread from app code.
 */
object DecoderCapabilities {
    private const val TAG = "DecoderCaps"

    @Volatile private var cached: List<CodecCaps>? = null
    // name -> HwStatus for every video decoder, so the tracker can label the decoder
    // ExoPlayer actually picked (including ones not in our four-codec report).
    @Volatile private var hwByName: Map<String, HwStatus> = emptyMap()

    @Synchronized
    fun probe(): List<CodecCaps> {
        cached?.let { return it }
        val out = ArrayList<CodecCaps>()
        val hw = HashMap<String, HwStatus>()
        val infos: Array<MediaCodecInfo> = try {
            MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
        } catch (t: Throwable) {
            Log.w(TAG, "MediaCodecList failed: ${t.message}")
            emptyArray()
        }
        for (info in infos) {
            try {
                if (info.isEncoder) continue
                if (Build.VERSION.SDK_INT >= 29 && info.isAlias) continue
                val status = classify(info)
                for (type in info.supportedTypes) {
                    if (!type.startsWith("video/", ignoreCase = true)) continue
                    hw[info.name] = status
                    if (CapabilityReport.MIMES.none { it.equals(type, ignoreCase = true) }) continue
                    caps(info, type, status)?.let { out.add(it) }
                }
            } catch (t: Throwable) {
                Log.w(TAG, "skip ${info.name}: ${t.message}")
            }
        }
        hwByName = hw
        cached = out
        return out
    }

    /** The probe result if it has already run (never probes - safe on the main thread). */
    fun cachedOrNull(): List<CodecCaps>? = cached

    /**
     * Hardware status of a decoder by name (as reported by onVideoDecoderInitialized,
     * which runs on the main thread). Never probes: until the background scan has
     * finished this is the name-only result; callers re-read it later to pick up the
     * scan's answer.
     */
    fun hwStatusFor(decoderName: String): HwStatus =
        DecoderClassifier.resolve(decoderName, Build.VERSION.SDK_INT, if (cached == null) null else hwByName)

    fun reportLines(): List<String> = CapabilityReport.build(probe(), Build.VERSION.SDK_INT)

    /** Logs the full report to logcat, and to the dashboard device log if debug is on. */
    fun logReport(toDebugLog: Boolean) {
        for (line in reportLines()) {
            if (toDebugLog) DebugLog.i(TAG, line) else Log.i(TAG, line)
        }
    }

    private fun classify(info: MediaCodecInfo): HwStatus =
        if (Build.VERSION.SDK_INT >= 29) {
            DecoderClassifier.classify(info.name, Build.VERSION.SDK_INT, info.isHardwareAccelerated, info.isSoftwareOnly)
        } else {
            DecoderClassifier.classify(info.name, Build.VERSION.SDK_INT, null, null)
        }

    private fun caps(info: MediaCodecInfo, type: String, status: HwStatus): CodecCaps? {
        val cc = try { info.getCapabilitiesForType(type) } catch (_: Throwable) { return null }
        val vc = cc.videoCapabilities ?: return null
        val maxInstances = if (Build.VERSION.SDK_INT >= 23) runCatching { cc.maxSupportedInstances }.getOrNull() else null
        val pps: List<MediaCodecInfo.VideoCapabilities.PerformancePoint>? =
            if (Build.VERSION.SDK_INT >= 29) runCatching { vc.supportedPerformancePoints }.getOrNull() else null
        val ppCovers: ((Int, Int, Double) -> Boolean)? =
            if (Build.VERSION.SDK_INT >= 29 && !pps.isNullOrEmpty()) { w, h, fps ->
                val want = MediaCodecInfo.VideoCapabilities.PerformancePoint(w, h, Math.round(fps).toInt())
                pps.any { it.covers(want) }
            } else null
        val achievable: ((Int, Int) -> String?)? =
            if (Build.VERSION.SDK_INT >= 23) { w, h ->
                vc.getAchievableFrameRatesFor(w, h)?.let { "${fmt2(it.lower)}-${fmt2(it.upper)}" }
            } else null
        return CodecCaps(
            name = info.name,
            mime = type,
            hw = status,
            maxWidth = runCatching { vc.supportedWidths.upper }.getOrDefault(-1),
            maxHeight = runCatching { vc.supportedHeights.upper }.getOrDefault(-1),
            maxInstances = maxInstances,
            performancePoints = pps?.map { it.toString() },
            sizeAndRate = { w, h, fps -> vc.areSizeAndRateSupported(w, h, fps) },
            ppCovers = ppCovers,
            achievable = achievable
        )
    }
}
