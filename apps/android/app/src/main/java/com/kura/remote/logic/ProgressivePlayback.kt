package com.kura.remote.logic

import java.util.Locale

/**
 * 安卓「流式转码」路径（progressive fMP4，ADR 0024）的纯逻辑。
 *
 * 服务端 `/transcode/:id?start=<秒>` 已输出 `video/mp4` 的分片 fMP4 连续流：
 * ffmpeg `-ss <start> -i ...` 让输出时间戳从 ~0 开始，因此客户端时间轴是相对的，
 * 绝对位置 = 本次会话流起点 offset + 播放器相对位置。
 *
 * Media3 1.4.1 的 FragmentedMp4Extractor 对无 sidx/无 mehd 的 fMP4 只产出
 * SeekMap.Unseekable，ProgressiveMediaPeriod 在不可 seek 时会把 seek 位置强制归 0
 * 并重新发起同一个 HTTP 请求。所以流式转码不做原生 seek：
 * 所有需要跳转的场景都从目标绝对秒重建一个 `/transcode?start=<target>` 会话。
 */
object ProgressivePlayback {
    /** `/transcode` 的路由前缀。 */
    const val STREAM_PATH_PREFIX = "/transcode/"

    /** 目标与当前位置相差不超过该阈值时视为「点在同一处」，避免无意义重建流。 */
    const val SEEK_NOOP_TOLERANCE_SEC = 0.05

    /** 服务端 `clampTranscodeStart` 会把 start 钳到 `[0, duration - 0.5]`，客户端请求用更保守的 `duration - 0.1`。 */
    const val END_GUARD_SEC = 0.1

    enum class SeekAction { NOOP, REBUILD }

    /** 把请求的绝对起点规范成流起点：非负有限数，按真实时长钳制并落到毫秒精度（与 URL 的 3 位小数一致）。 */
    fun normalizeStart(startSec: Double, durationSec: Double): Double {
        val raw = if (startSec.isFinite() && startSec > 0.0) startSec else 0.0
        val clamped = if (durationSec.isFinite() && durationSec > 0.0) {
            val max = maxOf(0.0, durationSec - END_GUARD_SEC)
            raw.coerceIn(0.0, max)
        } else {
            raw.coerceAtLeast(0.0)
        }
        return round3(clamped)
    }

    fun round3(sec: Double): Double =
        if (!sec.isFinite()) 0.0 else Math.round(sec * 1000.0) / 1000.0

    /**
     * 流式转码请求路径（不含 token；调用方用 authUrl 追加 token）：
     * `start` 始终带 3 位小数（0 也写 `0.000`），可选 `session` 只用于只读播放诊断关联。
     * 旧版电脑端忽略未知的 session query；`start` 自 0.6.72 起支持。
     */
    fun streamPath(fileId: Int, startSec: Double, sessionId: String? = null): String {
        val start = if (startSec.isFinite() && startSec > 0.0) startSec else 0.0
        val query = ArrayList<String>()
        query += "start=" + String.format(Locale.US, "%.3f", start)
        val safeSession = sessionId?.trim()?.takeIf { it.isNotEmpty() && it.length <= 64 && it.all { ch -> ch.isLetterOrDigit() || ch == '_' || ch == '-' } }
        if (safeSession != null) query += "session=$safeSession"
        return STREAM_PATH_PREFIX + fileId + "?" + query.joinToString("&")
    }

    /** 相对时间轴 -> 绝对位置（按真实时长钳制；时长未知时只保证非负）。 */
    fun toAbsolute(offsetSec: Double, relativeSec: Double, durationSec: Double): Double {
        val offset = if (offsetSec.isFinite()) offsetSec.coerceAtLeast(0.0) else 0.0
        val relative = if (relativeSec.isFinite()) relativeSec.coerceAtLeast(0.0) else 0.0
        return clampToDuration(offset + relative, durationSec)
    }

    /** 绝对位置 -> 当前流会话的相对时间轴位置（诊断/映射用）。 */
    fun toRelative(offsetSec: Double, absoluteSec: Double, durationSec: Double): Double {
        val absolute = clampToDuration(absoluteSec, durationSec)
        val offset = if (offsetSec.isFinite()) offsetSec.coerceAtLeast(0.0) else 0.0
        return (absolute - offset).coerceAtLeast(0.0)
    }

    /** 已缓冲前沿（相对）映射成绝对位置；尚未有缓冲时就是流起点 offset，不是 0。 */
    fun bufferedEndAbsolute(offsetSec: Double, relativeBufferedSec: Double, durationSec: Double): Double {
        val offset = if (offsetSec.isFinite()) offsetSec.coerceAtLeast(0.0) else 0.0
        if (!relativeBufferedSec.isFinite() || relativeBufferedSec < 0.0) {
            return clampToDuration(offset, durationSec)
        }
        return toAbsolute(offset, relativeBufferedSec, durationSec)
    }

    /**
     * 流式转码的绝对进度口径：
     * - 已结束（自然播完/State.ENDED）就是真实总时长（activeFile.durationSec，而非 ExoPlayer 相对流时长）；
     * - READY 后使用 offset + 播放器相对位置；
     * - 缓冲中/重建中/未 READY 保留最后已知绝对位置（请求起点或 seek 目标），绝不写 0 或相对 offset。
     */
    fun progressPosition(
        ended: Boolean,
        stateEnded: Boolean,
        readyForProgress: Boolean,
        offsetSec: Double,
        playerRelativeSec: Double?,
        lastKnownAbsoluteSec: Double,
        durationSec: Double,
    ): Double {
        if (ended || stateEnded) {
            return clampToDuration(if (durationSec.isFinite() && durationSec > 0.0) durationSec else lastKnownAbsoluteSec, durationSec)
        }
        val relative = playerRelativeSec
        if (readyForProgress && relative != null && relative.isFinite() && relative >= 0.0) {
            return toAbsolute(offsetSec, relative, durationSec)
        }
        return clampToDuration(lastKnownAbsoluteSec, durationSec)
    }

    /**
     * 流式转码的 seek 决策：progressive fMP4 不可原生 seek，任何有效跳转都要重建
     * `/transcode?start=<target>`；点在同一位置附近不重建，避免白起一次转码。
     * 播放结束后重播/定位总是重建（即使目标等于片尾）。
     */
    fun seekAction(
        targetAbs: Double,
        currentAbs: Double,
        durationSec: Double,
        ended: Boolean,
        toleranceSec: Double = SEEK_NOOP_TOLERANCE_SEC,
    ): SeekAction {
        if (!durationSec.isFinite() || durationSec <= 0.0) return SeekAction.NOOP
        if (!targetAbs.isFinite()) return SeekAction.NOOP
        val target = PlaybackLogic.clampSeekTarget(targetAbs, durationSec)
        if (ended) return SeekAction.REBUILD
        val current = if (currentAbs.isFinite()) PlaybackLogic.clampSeekTarget(currentAbs, durationSec) else 0.0
        val tolerance = if (toleranceSec.isFinite() && toleranceSec >= 0.0) toleranceSec else SEEK_NOOP_TOLERANCE_SEC
        return if (Math.abs(target - current) <= tolerance) SeekAction.NOOP else SeekAction.REBUILD
    }

    private fun clampToDuration(value: Double, durationSec: Double): Double {
        val raw = if (value.isFinite()) value else 0.0
        return if (durationSec.isFinite() && durationSec > 0.0) {
            raw.coerceIn(0.0, durationSec)
        } else {
            raw.coerceAtLeast(0.0)
        }
    }
}
