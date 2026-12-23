package com.kura.remote.logic

import com.kura.remote.data.MediaFile
import com.kura.remote.data.ServerCapabilities
import java.util.Locale

/** 播放器质量标签选择: 自动（推荐）/ 原画直连 / 兼容转码。 */
enum class PlaybackPreference(val label: String) {
    AUTO("自动（推荐）"),
    DIRECT("原画直连"),
    TRANSCODE("兼容转码"),
}

/** 真正落到 HTTP 的播放路径 (ADR 0026: libVLC 原生播放内核)。 */
enum class SourcePath {
    /** `/video/:id` 原文件 HTTP Range 直连 (libVLC 解复用 + 硬/软解, HEVC Main10/MKV 等)。 */
    DIRECT,
    /** `/hls/:id/index.m3u8` 服务端 2 秒分段转码 (兼容转码 / 自动回退 / 旧端兼容)。 */
    HLS,
}

/** 播放失败的粗分类: 网络错误不参与自动回退, 避免两条路径来回撞同一个断网。 */
enum class FailureKind {
    NETWORK,
    HTTP,
    DECODE,
    PARSE,
    OTHER,
}

data class PlaybackFailure(
    val kind: FailureKind,
    val statusCode: Int? = null,
)

sealed class HlsAvailability {
    data object Available : HlsAvailability()
    /** 0.6.75/.76 已有 HLS 路由但 /api/item 没新字段: 允许尝试, 失败自动回原画。 */
    data object LegacyUnknown : HlsAvailability()
    data class Unavailable(val reasonCode: String) : HlsAvailability()
}

sealed class SourceDecision {
    data class Play(val path: SourcePath) : SourceDecision()
    data class Unavailable(val reasonCode: String) : SourceDecision()
}

data class QualityOption(
    val preference: PlaybackPreference,
    val label: String,
    val description: String,
    val enabled: Boolean,
    val unavailableReason: String? = null,
    val current: Boolean = false,
)

/** 纯逻辑播放源选择 / 回退 / 文案口径, 不依赖 Android 框架, JVM 单测覆盖。 */
object PlaybackSourceLogic {

    /**
     * 服务端单文件 HLS 能力:
     * - 新端明确 hls=true/false (带有 hlsReason 细分原因);
     * - 旧端字段缺失: 有 capabilities 且缺 ffmpeg/ffprobe 视为不可用; 否则按 0.6.75/.76 兼容认为可尝试;
     * - 旧端按需 HEAD 探测结果 (cached) 优先于兼容假设。
     */
    fun resolveHlsAvailability(
        file: MediaFile,
        capabilities: ServerCapabilities?,
        cachedLegacy: HlsAvailability? = null,
    ): HlsAvailability {
        if (file.hls == true) return HlsAvailability.Available
        if (file.hls == false) {
            return HlsAvailability.Unavailable(file.hlsReason ?: hlsReasonFromCaps(capabilities) ?: "hls-unavailable")
        }
        if (capabilities != null) {
            if (!capabilities.ffmpeg) return HlsAvailability.Unavailable("ffmpeg-missing")
            if (!capabilities.ffprobe) return HlsAvailability.Unavailable("ffprobe-missing")
        }
        if (cachedLegacy != null) return cachedLegacy
        // 旧端字段: directPlay=false && transcode=false 明确表示没 ffmpeg/不可转码。
        if (!file.directPlay && !file.transcode) {
            return HlsAvailability.Unavailable("legacy-transcode-disabled")
        }
        return HlsAvailability.LegacyUnknown
    }

    private fun hlsReasonFromCaps(caps: ServerCapabilities?): String? {
        if (caps == null) return null
        if (!caps.ffmpeg) return "ffmpeg-missing"
        if (!caps.ffprobe) return "ffprobe-missing"
        return null
    }

    fun hlsUnavailableMessage(reasonCode: String, capabilities: ServerCapabilities?): String {
        return when (reasonCode) {
            "ffmpeg-missing" -> "电脑端缺少 ffmpeg，无法转码"
            "ffprobe-missing" -> "电脑端缺少 ffprobe，无法读取时长/分段转码"
            "file-missing" -> "视频文件不在库中或已被移动，无法转码"
            "duration-unknown" -> "无法读取视频时长，电脑端无法分段转码"
            "legacy-transcode-disabled" -> "电脑端未启用转码（缺少 ffmpeg 或旧版未声明能力）"
            "legacy-hls-404" -> "旧版电脑端没有 HLS 路由（HEAD 探测 404）"
            "legacy-hls-503" -> "旧版电脑端 HLS 暂时不可用（HEAD 探测 503）"
            "legacy-hls-400" -> "旧版电脑端无法读取视频时长（HEAD 探测 400）"
            "legacy-hls-unavailable" -> "旧版电脑端 HLS 路由不可用（HEAD 探测）"
            "hls-unavailable" -> "电脑端未启用 HLS 按需转码"
            else -> {
                val capsReason = hlsReasonFromCaps(capabilities)
                if (capsReason != null) hlsUnavailableMessage(capsReason, capabilities)
                else "电脑端未启用 HLS 按需转码"
            }
        }
    }

    /**
     * 默认自动模式选源 (ADR 0026, 对齐 VidHub 的 libVLC 路线):
     * - 自动 = **原画直连优先** (`/video/:id`)：libVLC 自带解复用/解码器，HEVC Main10 / MKV / RMVB
     *   等原文件都直接播，硬件解码优先、失败自动回退软件；
     * - 原画解码/解析失败时由会话回退到兼容转码 HLS（若电脑端可用/旧端可尝试），每条路径每会话最多一次；
     * - 手动「原画直连」= 强制原画不自动切换；
     * - 手动「兼容转码」= HLS 2s 分段（不可用则禁用并说明原因）；
     * - 旧端/无 ffmpeg 时自动仍可播原文件。
     */
    fun chooseInitialPath(
        file: MediaFile,
        preference: PlaybackPreference,
        hls: HlsAvailability,
    ): SourceDecision {
        return when (preference) {
            PlaybackPreference.DIRECT -> SourceDecision.Play(SourcePath.DIRECT)
            PlaybackPreference.TRANSCODE -> {
                if (hls is HlsAvailability.Unavailable) {
                    SourceDecision.Unavailable(hls.reasonCode)
                } else {
                    SourceDecision.Play(SourcePath.HLS)
                }
            }
            PlaybackPreference.AUTO -> SourceDecision.Play(SourcePath.DIRECT)
        }
    }

    /**
     * 失败后是否切到另一条路径 (每条路径每会话最多一次, 防循环):
     * - 网络错误/未知错误不切 (两条路径共享同一网络/同一服务端);
     * - 自动模式: 原画解码/解析/HTTP 失败 → 兼容转码 HLS (可用/旧端可尝试且未试过);
     *   HLS 失败 → 原画 (未试过); 都试过就报错, 不回切;
     * - 手动「原画直连」/「兼容转码」不自动切换 (强制所选路径, 失败给可读原因);
     * - HLS 明确不可用 (缺 ffmpeg/ffprobe/文件缺失/旧端探测 404) 时原画失败不再回退。
     */
    fun decideFallback(
        current: SourcePath,
        failure: PlaybackFailure,
        preference: PlaybackPreference,
        hls: HlsAvailability,
        attempted: Set<SourcePath>,
    ): SourcePath? {
        if (preference != PlaybackPreference.AUTO) return null
        if (failure.kind == FailureKind.NETWORK || failure.kind == FailureKind.OTHER) return null
        val hlsOk = hls !is HlsAvailability.Unavailable
        fun nextHls(): SourcePath? =
            if (hlsOk && SourcePath.HLS !in attempted) SourcePath.HLS else null
        fun nextDirect(): SourcePath? =
            if (SourcePath.DIRECT !in attempted) SourcePath.DIRECT else null
        return when (current) {
            SourcePath.DIRECT -> nextHls()
            SourcePath.HLS -> nextDirect()
        }
    }

    /**
     * 失败后探测 HTTP 状态码的分类:
     * - 探测连不上 → 网络错误 (不切源, 避免两条路径撞同一断网);
     * - 2xx/3xx (服务器正常返回字节但播放器仍失败) → 解码/解析错误 (自动模式可回退 HLS/原画);
     * - >=400 → HTTP 错误 (404/503/400 等, 文案按状态码区分);
     * - 其它 → 未知错误 (不自动切换)。
     */
    fun classifyProbeFailure(statusCode: Int?): PlaybackFailure {
        if (statusCode == null) return PlaybackFailure(FailureKind.NETWORK)
        return when {
            statusCode in 200..399 -> PlaybackFailure(FailureKind.DECODE)
            statusCode >= 400 -> PlaybackFailure(FailureKind.HTTP, statusCode)
            else -> PlaybackFailure(FailureKind.OTHER)
        }
    }

    /**
     * 切换源/失败回退时保留的绝对进度:
     * 只有 READY 后 (readyForProgress) 才信播放器当前位置; 续播尚未 READY 时保留请求起点。
     */
    fun switchPosition(
        readyForProgress: Boolean,
        playerPositionSec: Double?,
        currentPositionSec: Double,
        durationSec: Double,
    ): Double {
        val fallback = if (currentPositionSec.isFinite()) currentPositionSec else 0.0
        val raw = if (readyForProgress && playerPositionSec != null && playerPositionSec.isFinite() &&
            playerPositionSec > 0.0
        ) {
            playerPositionSec
        } else {
            fallback
        }
        val safe = if (raw.isFinite()) raw else 0.0
        return if (durationSec.isFinite() && durationSec > 0) {
            safe.coerceIn(0.0, durationSec)
        } else {
            safe.coerceAtLeast(0.0)
        }
    }

    fun sourceLabel(path: SourcePath): String = when (path) {
        SourcePath.DIRECT -> "原画直连"
        SourcePath.HLS -> "HLS 分段转码"
    }

    /**
     * 实际播放路径:
     * - 原画直连 `/video/:id` 不变;
     * - HLS 可选携带绝对起点提示 `?start=<秒>`: 服务端据此从覆盖目标的真实分段开始预取;
     * - 可选 `session` 只用于只读播放诊断关联 (随机短串, 旧端忽略未知 query)。
     */
    fun playbackPath(
        file: MediaFile,
        path: SourcePath,
        startSec: Double = 0.0,
        sessionId: String? = null,
    ): String = when (path) {
        SourcePath.DIRECT -> "/video/${file.id}"
        SourcePath.HLS -> {
            val query = ArrayList<String>()
            if (startSec.isFinite() && startSec > 0.0) {
                query += "start=" + String.format(Locale.US, "%.3f", startSec)
            }
            val safeSession = sessionId?.trim()?.takeIf {
                it.isNotEmpty() && it.length <= 64 && it.all { ch -> ch.isLetterOrDigit() || ch == '_' || ch == '-' }
            }
            if (safeSession != null) query += "session=$safeSession"
            val base = "/hls/${file.id}/index.m3u8"
            if (query.isEmpty()) base else base + "?" + query.joinToString("&")
        }
    }

    /** 顶部质量胶囊: 自动模式带「自动 · 」前缀并显示实际路径; 强制模式显示所选路径。 */
    fun qualityPillLabel(preference: PlaybackPreference, actualPath: SourcePath?): String {
        if (actualPath == null) return preference.label
        return if (preference == PlaybackPreference.AUTO) {
            "自动 · ${sourceLabel(actualPath)}"
        } else {
            sourceLabel(actualPath)
        }
    }

    fun qualityOptions(
        current: PlaybackPreference,
        file: MediaFile?,
        hls: HlsAvailability,
        capabilities: ServerCapabilities?,
    ): List<QualityOption> {
        val hlsOk = hls !is HlsAvailability.Unavailable
        val autoPreview = if (file != null) {
            when (val decision = chooseInitialPath(file, PlaybackPreference.AUTO, hls)) {
                is SourceDecision.Play -> "当前预测：${sourceLabel(decision.path)}"
                is SourceDecision.Unavailable -> "当前预测：不可用"
            }
        } else {
            "尚未选择文件"
        }
        val autoDesc = buildString {
            append("按 libVLC 原画直连优先（HEVC Main10 / MKV 等直接解复用与解码，硬件优先、失败自动回退软件）；原画解码/解析失败时自动回退兼容转码（HLS 2 秒分段，若电脑端可用），每条路径每会话最多一次。")
            append(autoPreview)
            if (!hlsOk) append("；电脑端兼容转码当前不可用")
        }
        val directEnabled = file != null
        val directDesc = "强制用 libVLC 播放原文件 /video（HTTP Range），不自动切换；解码/解析失败时直接报错"
        val transcodeMessage = when {
            file == null -> "尚未选择文件"
            hlsOk -> null
            else -> hlsUnavailableMessage((hls as HlsAvailability.Unavailable).reasonCode, capabilities)
        }
        val transcodeDesc = when {
            file == null -> "尚未选择文件"
            transcodeMessage != null -> transcodeMessage
            hls is HlsAvailability.LegacyUnknown ->
                "强制兼容转码：服务端 HLS 分段 /hls（2 秒分段 H.264/AAC，libVLC 播放）；旧版电脑端未声明 HLS 能力，将尝试，失败请切回原画直连"
            else -> "强制兼容转码：服务端 HLS 分段 /hls（2 秒分段 H.264/AAC，libVLC 播放），不自动切原画；失败时直接报错"
        }
        val options = ArrayList<QualityOption>(3)
        options += QualityOption(
            preference = PlaybackPreference.AUTO,
            label = PlaybackPreference.AUTO.label,
            description = autoDesc,
            enabled = file != null,
            unavailableReason = if (file == null) "尚未选择文件" else null,
            current = current == PlaybackPreference.AUTO,
        )
        options += QualityOption(
            preference = PlaybackPreference.DIRECT,
            label = PlaybackPreference.DIRECT.label,
            description = directDesc,
            enabled = directEnabled,
            unavailableReason = if (!directEnabled) "尚未选择文件" else null,
            current = current == PlaybackPreference.DIRECT,
        )
        options += QualityOption(
            preference = PlaybackPreference.TRANSCODE,
            label = PlaybackPreference.TRANSCODE.label,
            description = transcodeDesc,
            enabled = file != null && hlsOk,
            unavailableReason = transcodeMessage,
            current = current == PlaybackPreference.TRANSCODE,
        )
        return options
    }

    /** 基于实际错误码/HTTP 状态给可读原因, 不把 404 一概说成缺 ffmpeg; 不泄露 URL/token/路径。 */
    fun describeFailure(path: SourcePath, failure: PlaybackFailure): String {
        return when (failure.kind) {
            FailureKind.NETWORK -> "网络连接中断或超时，请检查手机与电脑在同一 Wi-Fi 后重试"
            FailureKind.HTTP -> {
                val code = failure.statusCode
                when (path) {
                    SourcePath.DIRECT -> when (code) {
                        404 -> "服务器上找不到原文件（HTTP 404）：文件可能已移动或硬盘未连接"
                        503 -> "服务器暂时无法读取原文件（HTTP 503），请稍后重试"
                        null -> "读取原文件时服务器返回错误"
                        else -> "读取原文件失败（HTTP $code）"
                    }
                    SourcePath.HLS -> when (code) {
                        404 -> "找不到 HLS 转码流（HTTP 404）：文件可能已移动，或电脑端版本不支持 HLS 路由"
                        503 -> "电脑端暂时无法提供 HLS 转码（HTTP 503）：可能缺少 ffmpeg/ffprobe、无法读取时长，或转码并发已满"
                        400 -> "电脑端无法读取视频时长（HTTP 400），无法分段转码"
                        null -> "读取 HLS 转码流时服务器返回错误"
                        else -> "读取 HLS 转码流失败（HTTP $code）"
                    }
                }
            }
            FailureKind.DECODE -> when (path) {
                SourcePath.DIRECT ->
                    "libVLC 无法解码原文件：容器/编码不受支持，或硬件解码失败且软件回退不可用（HEVC Main10 等可尝试兼容转码）"
                SourcePath.HLS -> "libVLC 无法解码服务端转码流（H.264/AAC），可重试或复制直链用外部播放器"
            }
            FailureKind.PARSE -> when (path) {
                SourcePath.DIRECT -> "libVLC 无法解析原文件容器或编码（格式不受支持或文件损坏）"
                SourcePath.HLS -> "libVLC 无法解析 HLS 转码清单或分片"
            }
            FailureKind.OTHER -> when (path) {
                SourcePath.DIRECT -> "无法播放原文件（libVLC 播放失败）"
                SourcePath.HLS -> "无法播放 HLS 转码流（libVLC 播放失败）"
            }
        }
    }

    fun combineFailureMessages(order: List<SourcePath>, reasons: Map<SourcePath, String>): String {
        val parts = order.mapNotNull { path ->
            val reason = reasons[path] ?: return@mapNotNull null
            "${sourceLabel(path)}失败：$reason"
        }
        return if (parts.isEmpty()) "无法播放这个文件" else parts.joinToString("；")
    }
}

/** 旧端按需 HEAD 探测得到的 HLS 可用性缓存 (key 不含 token, 切换配置时清空)。 */
object HlsAvailabilityCache {
    private val entries = java.util.concurrent.ConcurrentHashMap<String, HlsAvailability>()

    private fun key(baseUrl: String, file: MediaFile): String = "$baseUrl|${file.id}|${file.size}"

    fun get(baseUrl: String, file: MediaFile): HlsAvailability? = entries[key(baseUrl, file)]

    fun put(baseUrl: String, file: MediaFile, availability: HlsAvailability) {
        entries[key(baseUrl, file)] = availability
    }

    fun clear() {
        entries.clear()
    }
}
