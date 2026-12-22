package com.kura.remote.logic

import com.kura.remote.data.MediaFile
import com.kura.remote.data.MediaInfo
import com.kura.remote.data.ServerCapabilities
import java.util.Locale

/** 播放器质量标签选择: 自动（推荐）/ 原画直连 / 兼容转码；HLS 仅 DEBUG 测试构建可见。 */
enum class PlaybackPreference(val label: String) {
    AUTO("自动（推荐）"),
    DIRECT("原画直连"),
    TRANSCODE("兼容转码"),
    /** 仅 BuildConfig.DEBUG 可见/生效: 强制走现有 2s HLS 分段，供真机对比流式转码。 */
    HLS("强制 HLS 2s（调试）"),
}

/** 真正落到 HTTP 的播放路径。 */
enum class SourcePath {
    DIRECT,
    /** 服务端 `/transcode?start=` 的 fMP4 渐进流（ADR 0024，原生 ExoPlayer 边转边播）。 */
    PROGRESSIVE,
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

/** 设备解码能力快照 (由 Android MediaCodecList 异步探测转换而来, 单测可直接构造)。 */
data class VideoDecoderCapability(
    val codec: String,
    val profiles: Set<String> = emptySet(),
    val bitDepths: Set<Int> = setOf(8),
    val maxWidth: Int? = null,
    val maxHeight: Int? = null,
)

data class DeviceDecodeProfile(
    val probed: Boolean = false,
    val video: List<VideoDecoderCapability> = emptyList(),
    val audioCodecs: Set<String> = emptySet(),
    val containers: Set<String> = emptySet(),
) {
    companion object {
        val UNKNOWN = DeviceDecodeProfile(probed = false)
    }
}

sealed class DirectCompatibility {
    data object Compatible : DirectCompatibility()
    data object Unknown : DirectCompatibility()
    data class Incompatible(val reason: String) : DirectCompatibility()
}

sealed class HlsAvailability {
    data object Available : HlsAvailability()
    /** 0.6.75/.76 已有 HLS 路由但 /api/item 没新字段: 允许尝试, 失败自动回原画。 */
    data object LegacyUnknown : HlsAvailability()
    data class Unavailable(val reasonCode: String) : HlsAvailability()
}

/**
 * `/transcode/:id?start=` 流式转码（fMP4 渐进流）可用性。
 * 只依赖电脑端 ffmpeg 与文件存在（0.6.72+ 已支持该路由，不需要 ffprobe/时长）。
 */
sealed class ProgressiveAvailability {
    data object Available : ProgressiveAvailability()
    data class Unavailable(val reasonCode: String) : ProgressiveAvailability()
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

    fun normalizeVideoCodec(raw: String?): String {
        val v = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return when (v) {
            "h264", "avc", "avc1", "x264" -> "h264"
            "hevc", "h265", "hvc1", "hev1", "x265" -> "hevc"
            "vp9", "vp09" -> "vp9"
            "av1", "av01" -> "av1"
            "mpeg4", "mp4v" -> "mpeg4"
            "mpeg2video", "mpeg2" -> "mpeg2"
            else -> v
        }
    }

    fun normalizeAudioCodec(raw: String?): String {
        val a = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return when {
            a.isEmpty() -> ""
            a == "aac" || a.startsWith("mp4a") -> "aac"
            a == "mp3" || a == "mp3float" -> "mp3"
            a == "ac3" || a == "ac-3" -> "ac3"
            a == "eac3" || a == "e-ac-3" -> "eac3"
            a.startsWith("pcm") -> "pcm"
            else -> a
        }
    }

    fun normalizeContainer(fileName: String): String? {
        val dot = fileName.lastIndexOf('.')
        if (dot <= 0 || dot == fileName.length - 1) return null
        val ext = fileName.substring(dot + 1).lowercase(Locale.ROOT)
            .takeWhile { it.isLetterOrDigit() }
        if (ext.isEmpty()) return null
        return when (ext) {
            "m4v", "mov" -> "mp4"
            "m2ts", "m2t", "mts" -> "ts"
            else -> ext
        }
    }

    fun normalizeProfile(videoCodec: String, raw: String?): String? {
        val text = raw?.trim()?.lowercase(Locale.ROOT)?.replace(Regex("\\s+"), " ") ?: return null
        if (text.isEmpty()) return null
        val compact = text.replace(" ", "").replace("-", "").replace("_", "")
        return when (normalizeVideoCodec(videoCodec)) {
            "hevc" -> when {
                compact.contains("main10") -> "main10"
                compact.contains("mainstill") -> "mainstill"
                compact.startsWith("main") -> "main"
                else -> compact
            }
            "h264" -> when {
                compact.contains("high444") || compact.contains("high4:4:4") -> "high444"
                compact.contains("high422") || compact.contains("high4:2:2") -> "high422"
                compact.contains("high10") -> "high10"
                compact.contains("high") -> "high"
                compact.contains("baseline") -> "baseline"
                compact.contains("main") -> "main"
                compact.contains("extended") -> "extended"
                else -> compact
            }
            "vp9" -> when {
                compact.contains("profile3") -> "profile3"
                compact.contains("profile2") -> "profile2"
                compact.contains("profile1") -> "profile1"
                compact.contains("profile0") -> "profile0"
                else -> compact
            }
            "av1" -> when {
                compact.contains("main10") -> "main10"
                compact.contains("professional") -> "professional"
                compact.contains("high") -> "high"
                compact.contains("main") -> "main"
                else -> compact
            }
            else -> compact
        }
    }

    fun bitDepthOf(media: MediaInfo): Int? {
        val fmt = media.pixFmt?.trim()?.lowercase(Locale.ROOT) ?: return null
        if (fmt.isEmpty()) return null
        if (fmt.contains("12")) return 12
        if (fmt.contains("10") || fmt.startsWith("p010")) return 10
        return 8
    }

    private fun displayCodec(codec: String): String = when (codec) {
        "h264" -> "H.264"
        "hevc" -> "HEVC"
        "vp9" -> "VP9"
        "av1" -> "AV1"
        "mpeg4" -> "MPEG-4"
        "mpeg2" -> "MPEG-2"
        else -> codec.uppercase(Locale.ROOT)
    }

    private fun displayAudio(codec: String): String = when (codec) {
        "aac" -> "AAC"
        "mp3" -> "MP3"
        "ac3" -> "AC-3"
        "eac3" -> "E-AC-3"
        else -> codec.uppercase(Locale.ROOT)
    }

    private fun profileAllowed(codec: String, profile: String, supported: Set<String>): Boolean {
        if (supported.isEmpty()) return true
        if (profile in supported) return true
        return when (codec) {
            "h264" -> when (profile) {
                "baseline" -> supported.any { it in setOf("baseline", "main", "high", "high10", "high422", "high444") }
                "main" -> supported.any { it in setOf("main", "high", "high10", "high422", "high444") }
                "high" -> supported.any { it in setOf("high", "high10", "high422", "high444") }
                else -> false
            }
            "hevc" -> when (profile) {
                "main" -> "main" in supported || "main10" in supported
                "main10" -> "main10" in supported
                else -> false
            }
            "vp9" -> when (profile) {
                "profile0" -> supported.any { it in setOf("profile0", "profile1", "profile2", "profile3") }
                "profile1" -> supported.any { it in setOf("profile1", "profile2", "profile3") }
                "profile2" -> supported.any { it in setOf("profile2", "profile3") }
                else -> profile in supported
            }
            "av1" -> when (profile) {
                "main" -> supported.any { it in setOf("main", "main10", "high", "professional") }
                "main10" -> supported.any { it in setOf("main10", "high", "professional") }
                else -> profile in supported
            }
            else -> false
        }
    }

    /** 按设备真实解码能力评估原文件能否直连: 容器 + 视频编码/profile/位深/尺寸 + 音频。 */
    fun evaluateDirectCompatibility(
        media: MediaInfo?,
        fileName: String,
        device: DeviceDecodeProfile,
    ): DirectCompatibility {
        if (!device.probed) return DirectCompatibility.Unknown
        val container = normalizeContainer(fileName)
        if (container != null && device.containers.isNotEmpty() && container !in device.containers) {
            return DirectCompatibility.Incompatible("设备不支持 .$container 容器")
        }
        if (media == null) return DirectCompatibility.Unknown
        val videoCodec = normalizeVideoCodec(media.videoCodec)
        if (videoCodec.isNotEmpty()) {
            val cap = device.video.firstOrNull { normalizeVideoCodec(it.codec) == videoCodec }
                ?: return DirectCompatibility.Incompatible("设备没有 ${displayCodec(videoCodec)} 解码器")
            val depth = bitDepthOf(media)
            if (depth != null && cap.bitDepths.isNotEmpty() && depth !in cap.bitDepths) {
                return DirectCompatibility.Incompatible("设备不支持 ${displayCodec(videoCodec)} ${depth}-bit 解码")
            }
            val profile = normalizeProfile(videoCodec, media.profile)
            if (profile != null && cap.profiles.isNotEmpty() && !profileAllowed(videoCodec, profile, cap.profiles)) {
                val label = media.profile?.trim()?.ifEmpty { profile } ?: profile
                return DirectCompatibility.Incompatible("设备不支持 ${displayCodec(videoCodec)} $label 解码")
            }
            val width = media.width
            val height = media.height
            val maxWidth = cap.maxWidth
            val maxHeight = cap.maxHeight
            if (width != null && height != null && width > 0 && height > 0 &&
                maxWidth != null && maxHeight != null && maxWidth > 0 && maxHeight > 0 &&
                (width > maxWidth || height > maxHeight)
            ) {
                return DirectCompatibility.Incompatible(
                    "分辨率 ${width}×${height} 超出设备解码上限 ${maxWidth}×${maxHeight}",
                )
            }
        }
        val audio = normalizeAudioCodec(media.audioCodec)
        if (audio.isNotEmpty() && device.audioCodecs.isNotEmpty() && audio !in device.audioCodecs) {
            return DirectCompatibility.Incompatible("设备不支持音频编码 ${displayAudio(audio)}")
        }
        if (videoCodec.isEmpty() && audio.isEmpty()) return DirectCompatibility.Unknown
        return DirectCompatibility.Compatible
    }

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

    /**
     * 流式转码（`/transcode/:id?start=`，0.6.72+）可用性:
     * - 新版 `/api/capabilities` 明确 ffmpeg/transcode 才可用；缺 ffprobe/duration 不影响流式转码；
     * - 文件被移动/缺失（hlsReason=file-missing）或声明缺 ffmpeg -> 不可用；
     * - 旧端字段缺失/capabilities 不可用: 只要旧端声明可转码或可尝试 HLS（0.6.75+ 必有 `/transcode`）就允许尝试，
     *   运行时 404/503 再由有界回退处理。
     */
    fun resolveProgressiveAvailability(
        file: MediaFile?,
        capabilities: ServerCapabilities?,
        hls: HlsAvailability? = null,
    ): ProgressiveAvailability {
        if (file == null) return ProgressiveAvailability.Unavailable("no-file")
        val reason = file.hlsReason
        if (file.hls == false && (reason == "ffmpeg-missing" || reason == "file-missing")) {
            return ProgressiveAvailability.Unavailable(reason)
        }
        if (capabilities != null) {
            if (!capabilities.ffmpeg) return ProgressiveAvailability.Unavailable("ffmpeg-missing")
            if (!capabilities.transcode) return ProgressiveAvailability.Unavailable("legacy-transcode-disabled")
            return ProgressiveAvailability.Available
        }
        if (hls is HlsAvailability.Unavailable) {
            when (hls.reasonCode) {
                "ffmpeg-missing" -> return ProgressiveAvailability.Unavailable("ffmpeg-missing")
                "file-missing" -> return ProgressiveAvailability.Unavailable("file-missing")
                "legacy-transcode-disabled" -> return ProgressiveAvailability.Unavailable("legacy-transcode-disabled")
                else -> Unit
            }
        }
        if (file.transcode || file.hls == true) return ProgressiveAvailability.Available
        if (file.hls == false) {
            return when (reason) {
                // ffprobe 缺失/时长未知只挡 HLS 分段，流式转码只依赖 ffmpeg 与文件。
                "ffprobe-missing", "duration-unknown" -> ProgressiveAvailability.Available
                null -> ProgressiveAvailability.Available
                else -> ProgressiveAvailability.Unavailable(reason)
            }
        }
        if (hls is HlsAvailability.Available || hls is HlsAvailability.LegacyUnknown) {
            return ProgressiveAvailability.Available
        }
        return if (file.directPlay) {
            ProgressiveAvailability.Unavailable("legacy-transcode-unknown")
        } else {
            ProgressiveAvailability.Unavailable("legacy-transcode-disabled")
        }
    }

    fun progressiveUnavailableMessage(reasonCode: String, capabilities: ServerCapabilities?): String {
        return when (reasonCode) {
            "ffmpeg-missing" -> "电脑端缺少 ffmpeg，无法流式转码"
            "ffprobe-missing" -> "电脑端缺少 ffprobe，无法读取时长/分段转码"
            "file-missing" -> "视频文件不在库中或已被移动，无法转码"
            "duration-unknown" -> "无法读取视频时长，无法分段转码"
            "legacy-transcode-disabled" -> "电脑端未启用转码（缺少 ffmpeg 或旧版未声明能力）"
            "legacy-transcode-unknown" -> "旧版电脑端无法确认是否支持流式转码"
            "no-file" -> "尚未选择文件"
            else -> {
                val capsReason = hlsReasonFromCaps(capabilities)
                if (capsReason != null) progressiveUnavailableMessage(capsReason, capabilities)
                else "电脑端未启用流式转码（/transcode）"
            }
        }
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
     * 默认自动模式选源:
     * - 原画优先: 设备能解码原文件就直连 (不套用浏览器 directPlay 规则);
     * - 设备明确不能解码且可转码 -> 优先流式转码（/transcode fMP4），否则 HLS 分段；都不可用仍尝试原文件；
     * - 旧端没有编码信息时沿用原有字段语义 (!directPlay && transcode 需要转码), 失败由会话回退兜底;
     * - 无转码可用仍尝试原文件。
     */
    fun chooseInitialPath(
        file: MediaFile,
        preference: PlaybackPreference,
        device: DeviceDecodeProfile,
        hls: HlsAvailability,
        progressive: ProgressiveAvailability = resolveProgressiveAvailability(file, null, hls),
        debugHlsEnabled: Boolean = false,
    ): SourceDecision {
        val progressiveOk = progressive !is ProgressiveAvailability.Unavailable
        val hlsOk = hls !is HlsAvailability.Unavailable
        when (preference) {
            PlaybackPreference.DIRECT -> return SourceDecision.Play(SourcePath.DIRECT)
            PlaybackPreference.HLS -> {
                if (!debugHlsEnabled) return SourceDecision.Unavailable("debug-only")
                if (hls is HlsAvailability.Unavailable) return SourceDecision.Unavailable(hls.reasonCode)
                return SourceDecision.Play(SourcePath.HLS)
            }
            PlaybackPreference.TRANSCODE -> {
                if (progressiveOk) return SourceDecision.Play(SourcePath.PROGRESSIVE)
                if (hlsOk) return SourceDecision.Play(SourcePath.HLS)
                val reason = (progressive as? ProgressiveAvailability.Unavailable)?.reasonCode
                    ?: (hls as HlsAvailability.Unavailable).reasonCode
                return SourceDecision.Unavailable(reason)
            }
            PlaybackPreference.AUTO -> {}
        }
        val compat = evaluateDirectCompatibility(file.media, file.name, device)
        if (compat is DirectCompatibility.Incompatible) {
            return when {
                progressiveOk -> SourceDecision.Play(SourcePath.PROGRESSIVE)
                hlsOk -> SourceDecision.Play(SourcePath.HLS)
                else -> SourceDecision.Play(SourcePath.DIRECT)
            }
        }
        if (compat is DirectCompatibility.Compatible) {
            return SourceDecision.Play(SourcePath.DIRECT)
        }
        // Unknown: 无媒体信息 (旧端/探测失败) 时按旧字段判断, 需要转码时优先流式转码。
        if (file.media == null) {
            if (!file.directPlay && (file.transcode || hlsOk)) {
                return when {
                    progressiveOk -> SourceDecision.Play(SourcePath.PROGRESSIVE)
                    hlsOk -> SourceDecision.Play(SourcePath.HLS)
                    else -> SourceDecision.Play(SourcePath.DIRECT)
                }
            }
            return SourceDecision.Play(SourcePath.DIRECT)
        }
        return SourceDecision.Play(SourcePath.DIRECT)
    }

    /**
     * 失败后是否切到另一条路径 (每条路径每会话最多一次, 防循环):
     * - 网络错误/未知错误不切 (各路径共享同一网络);
     * - 原画解码/解析失败 -> 优先流式转码，其次 HLS;
     * - 流式转码失败 (HTTP/解析/解码) -> 先试 HLS，自动模式再兜底原画；手动「兼容转码」允许在两条转码传输间回退，但不擅自切原画;
     * - HLS 失败 (HTTP 404/503、解析/解码) -> 未试过且可用的流式转码，或自动模式回原画；
     * - 强制原画永不自动切换。
     */
    fun decideFallback(
        current: SourcePath,
        failure: PlaybackFailure,
        preference: PlaybackPreference,
        hls: HlsAvailability,
        attempted: Set<SourcePath>,
        progressive: ProgressiveAvailability = ProgressiveAvailability.Unavailable("not-specified"),
    ): SourcePath? {
        if (preference == PlaybackPreference.DIRECT || preference == PlaybackPreference.HLS) return null
        if (failure.kind == FailureKind.NETWORK || failure.kind == FailureKind.OTHER) return null
        val progressiveOk = progressive !is ProgressiveAvailability.Unavailable
        val hlsOk = hls !is HlsAvailability.Unavailable
        fun nextProgressive(): SourcePath? =
            if (progressiveOk && SourcePath.PROGRESSIVE !in attempted) SourcePath.PROGRESSIVE else null
        fun nextHls(): SourcePath? =
            if (hlsOk && SourcePath.HLS !in attempted) SourcePath.HLS else null
        fun nextDirect(): SourcePath? =
            if (SourcePath.DIRECT !in attempted) SourcePath.DIRECT else null
        return when (current) {
            SourcePath.DIRECT -> {
                if (failure.kind != FailureKind.DECODE && failure.kind != FailureKind.PARSE) return null
                nextProgressive() ?: nextHls()
            }
            SourcePath.PROGRESSIVE -> {
                if (failure.kind != FailureKind.HTTP && failure.kind != FailureKind.DECODE &&
                    failure.kind != FailureKind.PARSE
                ) return null
                val hlsNext = nextHls()
                if (hlsNext != null) hlsNext
                else if (preference == PlaybackPreference.AUTO) nextDirect()
                else null
            }
            SourcePath.HLS -> {
                if (failure.kind != FailureKind.HTTP && failure.kind != FailureKind.DECODE &&
                    failure.kind != FailureKind.PARSE
                ) return null
                val progressiveNext = nextProgressive()
                if (progressiveNext != null) progressiveNext
                else if (preference == PlaybackPreference.AUTO) nextDirect()
                else null
            }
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
        SourcePath.PROGRESSIVE -> "流式转码"
        SourcePath.HLS -> "HLS 分段转码"
    }

    /**
     * 实际播放路径:
     * - 流式转码 `/transcode/:id?start=<秒>`（fMP4 渐进流，旧端不支持时由会话回退到 HLS/直连）；
     * - HLS 可选携带绝对起点提示 `?start=<秒>`: 服务端据此从覆盖目标的真实分段开始预取；
     * - 原画直连 `/video/:id` 不变。
     */
    fun playbackPath(
        file: MediaFile,
        path: SourcePath,
        startSec: Double = 0.0,
        sessionId: String? = null,
    ): String = when (path) {
        SourcePath.DIRECT -> "/video/${file.id}"
        SourcePath.PROGRESSIVE -> ProgressivePlayback.streamPath(file.id, startSec, sessionId)
        SourcePath.HLS -> {
            val query = ArrayList<String>()
            if (startSec.isFinite() && startSec > 0.0) {
                query += "start=" + String.format(Locale.US, "%.3f", startSec)
            }
            // 只读诊断会话关联键 (随机短串); 旧版电脑端忽略未知 query, 不影响播放。
            val safeSession = sessionId?.trim()?.takeIf { it.isNotEmpty() && it.length <= 64 && it.all { ch -> ch.isLetterOrDigit() || ch == '_' || ch == '-' } }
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
        device: DeviceDecodeProfile,
        hls: HlsAvailability,
        capabilities: ServerCapabilities?,
        progressive: ProgressiveAvailability? = null,
        debugHlsEnabled: Boolean = false,
    ): List<QualityOption> {
        val progressiveAvailability = progressive
            ?: resolveProgressiveAvailability(file, capabilities, hls)
        val progressiveOk = progressiveAvailability !is ProgressiveAvailability.Unavailable
        val hlsOk = hls !is HlsAvailability.Unavailable
        val compat = if (file != null) {
            evaluateDirectCompatibility(file.media, file.name, device)
        } else {
            DirectCompatibility.Unknown
        }
        val directReason = (compat as? DirectCompatibility.Incompatible)?.reason
        val autoPreview = if (file != null) {
            when (val decision = chooseInitialPath(file, PlaybackPreference.AUTO, device, hls, progressiveAvailability)) {
                is SourceDecision.Play -> "当前预测：${sourceLabel(decision.path)}"
                is SourceDecision.Unavailable -> "当前预测：不可用"
            }
        } else {
            "尚未选择文件"
        }
        val autoDesc = buildString {
            append("按本机解码能力选源，兼容原画优先；需要转码时优先流式转码（fMP4 连续流），失败在原画 / 流式转码 / HLS 分段间自动回退（每条路径每会话最多一次）。")
            append(autoPreview)
            if (directReason != null) append("；设备预测无法解码：").append(directReason)
        }
        val directEnabled = file != null
        val directDesc = when {
            file == null -> "尚未选择文件"
            directReason != null -> "强制播放原文件 /video，不自动切换；设备可能无法解码：$directReason"
            else -> "强制播放原文件 /video，不自动切换；设备解码失败时直接报错"
        }
        val transcodeMessage = when {
            file == null -> "尚未选择文件"
            progressiveOk || hlsOk -> null
            else -> {
                val progReason = (progressiveAvailability as? ProgressiveAvailability.Unavailable)?.reasonCode
                if (progReason != null) progressiveUnavailableMessage(progReason, capabilities)
                else hlsUnavailableMessage((hls as HlsAvailability.Unavailable).reasonCode, capabilities)
            }
        }
        val transcodeDesc = when {
            file == null -> "尚未选择文件"
            transcodeMessage != null -> transcodeMessage
            progressiveOk -> "强制服务端转码：优先流式转码 /transcode（fMP4 连续流，边转边播，H.264/AAC）；旧端不支持时回退 HLS 分段；不自动切原画"
            hls is HlsAvailability.LegacyUnknown ->
                "强制服务端 HLS 分段转码 /hls（H.264/AAC）；旧版电脑端未声明 HLS 能力，将尝试，失败请切回原画"
            else -> "强制服务端 HLS 分段转码 /hls（2 秒分段 H.264/AAC），不自动切换；失败时直接报错"
        }
        val options = ArrayList<QualityOption>(4)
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
            enabled = file != null && (progressiveOk || hlsOk),
            unavailableReason = transcodeMessage,
            current = current == PlaybackPreference.TRANSCODE,
        )
        if (debugHlsEnabled) {
            val hlsUnavailableCode = (hls as? HlsAvailability.Unavailable)?.reasonCode
            val hlsDebugMessage = when {
                file == null -> "尚未选择文件"
                hlsUnavailableCode != null -> hlsUnavailableMessage(hlsUnavailableCode, capabilities)
                else -> null
            }
            val hlsDebugDesc = when {
                file == null -> "尚未选择文件"
                hlsDebugMessage != null -> hlsDebugMessage
                hls is HlsAvailability.LegacyUnknown ->
                    "DEBUG 测试：强制 HLS 2s（/hls，2 秒分段 H.264/AAC），旧版电脑端未声明 HLS 能力，将尝试；不自动切换"
                else -> "DEBUG 测试：强制 HLS 2s（/hls，2 秒分段 H.264/AAC），不自动切换；用于真机对比缓冲内/远距 seek 与缓冲"
            }
            options += QualityOption(
                preference = PlaybackPreference.HLS,
                label = PlaybackPreference.HLS.label,
                description = hlsDebugDesc,
                enabled = file != null && hlsUnavailableCode == null,
                unavailableReason = hlsDebugMessage,
                current = current == PlaybackPreference.HLS,
            )
        }
        return options
    }

    /** 基于实际错误码/HTTP 状态给可读原因, 不把 404 一概说成缺 ffmpeg。 */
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
                    SourcePath.PROGRESSIVE -> when (code) {
                        404 -> "找不到流式转码流（HTTP 404）：文件可能已移动，或电脑端版本过旧不支持 /transcode"
                        503 -> "电脑端暂时无法提供流式转码（HTTP 503）：可能缺少 ffmpeg，或转码并发已满（最多 3 路）"
                        400 -> "电脑端拒绝了流式转码请求（HTTP 400），无法转码"
                        null -> "读取流式转码流时服务器返回错误"
                        else -> "读取流式转码流失败（HTTP $code）"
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
                SourcePath.DIRECT -> "设备无法解码原文件：解码器不支持该编码/profile/分辨率（如 HEVC Main10 / 超出能力）"
                SourcePath.PROGRESSIVE -> "设备无法解码流式转码流（H.264/AAC），可重试或复制直链用外部播放器"
                SourcePath.HLS -> "设备无法解码服务端转码流（H.264/AAC），可重试或复制直链用外部播放器"
            }
            FailureKind.PARSE -> when (path) {
                SourcePath.DIRECT -> "无法解析原文件容器或编码（格式不受设备/ExoPlayer 支持）"
                SourcePath.PROGRESSIVE -> "无法解析流式转码的 fMP4 分片流"
                SourcePath.HLS -> "无法解析 HLS 转码清单或分片"
            }
            FailureKind.OTHER -> when (path) {
                SourcePath.DIRECT -> "无法播放原文件（播放器或系统限制）"
                SourcePath.PROGRESSIVE -> "无法播放流式转码流（播放器或系统限制）"
                SourcePath.HLS -> "无法播放 HLS 转码流（播放器或系统限制）"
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
