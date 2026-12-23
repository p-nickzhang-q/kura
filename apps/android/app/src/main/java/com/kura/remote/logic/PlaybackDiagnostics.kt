package com.kura.remote.logic

import com.kura.remote.data.MediaInfo
import com.kura.remote.data.PlaybackOutputInfo
import com.kura.remote.data.ServerPlaybackInfo
import java.util.Locale

data class DiagnosticsRow(
    val label: String,
    val value: String,
)

data class PlaybackDiagnosticsInput(
    val activePath: SourcePath?,
    val hasSource: Boolean,
    val serverInfo: ServerPlaybackInfo? = null,
    val fileMedia: MediaInfo? = null,
    /** libVLC 当前视频轨 (codec + 分辨率), 来自 MediaPlayer.getCurrentVideoTrack(); 未解析到为 null。 */
    val clientVideoTrack: String? = null,
    /** libVLC 原生库版本 (LibVLC.version()), 拿不到为 null。 */
    val vlcVersion: String? = null,
    val decoderPolicy: String = VlcPlaybackPolicy.decoderPolicyLabel(),
    val networkCachingMs: Int = VlcPlaybackPolicy.DIRECT_NETWORK_CACHING_MS,
    val droppedFrames: Long = 0L,
    val droppedKnown: Boolean = false,
    val rebufferCount: Int = 0,
    /** 直连本地缓存代理快照 (ADR 0027); null 表示未运行/HLS 不适用。 */
    val cacheDiagnostics: VlcCachePolicy.CacheDiagnostics? = null,
)

/**
 * 播放信息面板的纯展示口径 (JVM 单测覆盖, ADR 0026)。
 * 只消费本机 libVLC 状态 + 新版服务端只读诊断; 不接收 URL/token/文件路径。
 * libVLC 不公开实际解码器与前方缓冲秒数 —— 这两项诚实显示「未知」, 不伪造 ExoPlayer 字段;
 * 服务端编码器只认会话实际返回的 encoder。
 */
object PlaybackDiagnostics {
    private val SAFE_TEXT = Regex("[\\r\\n\\t]")

    fun pathLabel(activePath: SourcePath?, hasSource: Boolean, serverMode: String?): String {
        if (activePath == null) return if (hasSource) "未知" else "尚未播放"
        return when (activePath) {
            SourcePath.DIRECT -> "原画直连"
            SourcePath.HLS -> when (serverMode) {
                "remux" -> "HLS · 无损重封装"
                "audio-only" -> "HLS · 仅转音频"
                "transcode" -> "HLS · 全转码"
                else -> "HLS 分段转码（旧版电脑端未细分）"
            }
        }
    }

    fun vlcVersionText(version: String?): String {
        val cleaned = version?.replace(SAFE_TEXT, " ")?.trim()?.take(40)
        return if (cleaned.isNullOrEmpty()) "libVLC（版本未知）" else "libVLC $cleaned"
    }

    fun clientTrackText(hasSource: Boolean, activePath: SourcePath?, track: String?): String {
        if (!hasSource || activePath == null) return "尚未开始播放"
        val cleaned = track?.replace(SAFE_TEXT, " ")?.trim()?.takeIf { it.isNotEmpty() }
        return cleaned?.take(80) ?: "未知（尚未解析到视频轨）"
    }

    fun buildRows(input: PlaybackDiagnosticsInput): List<DiagnosticsRow> {
        val path = pathLabel(input.activePath, input.hasSource, input.serverInfo?.mode)
        val source = input.serverInfo?.source ?: input.fileMedia
        val sourceText = formatMedia(source)
        val outputText = when {
            input.activePath == SourcePath.DIRECT -> sourceText
            input.serverInfo?.output != null -> formatOutput(input.serverInfo.output)
            input.activePath == SourcePath.HLS ->
                if (input.serverInfo?.mode == null) "未知（旧版电脑端未提供）" else "未知"
            else -> "未知"
        }
        val rows = ArrayList<DiagnosticsRow>()
        rows += DiagnosticsRow("实际路径", path)
        rows += DiagnosticsRow("播放内核", vlcVersionText(input.vlcVersion))
        rows += DiagnosticsRow("源视频/音频", sourceText)
        rows += DiagnosticsRow("输出视频/音频", outputText)
        rows += DiagnosticsRow("服务端编码器", serverEncoderText(input.activePath, input.serverInfo))
        rows += DiagnosticsRow("客户端视频轨", clientTrackText(input.hasSource, input.activePath, input.clientVideoTrack))
        rows += DiagnosticsRow("解码策略", input.decoderPolicy.replace(SAFE_TEXT, " ").trim())
        rows += DiagnosticsRow("网络缓存", VlcPlaybackPolicy.networkCachingLabel(input.networkCachingMs))
        rows += DiagnosticsRow("缓存策略", cacheStrategyText(input.activePath, input.cacheDiagnostics))
        rows += DiagnosticsRow("缓存范围", cacheRangeTextFor(input.activePath, input.cacheDiagnostics))
        rows += DiagnosticsRow("缓存命中/回源", cacheTrafficTextFor(input.activePath, input.cacheDiagnostics))
        rows += DiagnosticsRow("缓冲", "未知（libVLC 不提供前方缓冲秒数）")
        rows += DiagnosticsRow(
            "掉帧",
            if (input.droppedKnown) "${input.droppedFrames.coerceAtLeast(0L)} 帧" else "未知（libVLC 未提供统计）",
        )
        rows += DiagnosticsRow("重缓冲", "${input.rebufferCount.coerceAtLeast(0)} 次")
        val speed = input.serverInfo?.speed
        if (speed != null && speed.isFinite() && speed > 0) {
            rows += DiagnosticsRow("转码速度", String.format(Locale.US, "%.2fx", speed))
        }
        return rows
    }

    /** 本地缓存策略 (ADR 0027): 直连显示代理策略; HLS 明确不适用; 未播放/代理不可用诚实说明。 */
    fun cacheStrategyText(activePath: SourcePath?, cache: VlcCachePolicy.CacheDiagnostics?): String {
        if (activePath == null) return if (cache != null) "未知" else "尚未播放"
        return when (activePath) {
            SourcePath.DIRECT -> cache?.strategyLabel?.takeIf { it.isNotBlank() } ?: "未启用（直连 / 本地缓存代理不可用）"
            SourcePath.HLS -> "不适用（HLS 兼容转码不经本地缓存代理，由服务端分片缓存/预取）"
        }
    }

    fun cacheRangeTextFor(activePath: SourcePath?, cache: VlcCachePolicy.CacheDiagnostics?): String {
        if (activePath == null) return "未知（尚未播放）"
        return when (activePath) {
            SourcePath.DIRECT -> VlcCachePolicy.cacheRangeText(cache)
            SourcePath.HLS -> "不适用（HLS 不经本地缓存代理）"
        }
    }

    fun cacheTrafficTextFor(activePath: SourcePath?, cache: VlcCachePolicy.CacheDiagnostics?): String {
        if (activePath == null) return "未知（尚未播放）"
        return when (activePath) {
            SourcePath.DIRECT -> VlcCachePolicy.cacheTrafficText(cache)
            SourcePath.HLS -> "不适用（HLS 不经本地缓存代理）"
        }
    }

    fun serverEncoderText(activePath: SourcePath?, serverInfo: ServerPlaybackInfo?): String {
        if (activePath == null) return "尚未播放"
        if (activePath == SourcePath.DIRECT) return "不适用（原文件直通）"
        val mode = serverInfo?.mode
        if (mode == "remux" || mode == "audio-only" || mode == "copy") return "不适用（视频直通）"
        if (mode == "transcode" || serverInfo?.encoder != null) {
            val encoder = serverInfo?.encoder ?: return "未知"
            val name = encoder.label?.takeIf { it.isNotBlank() } ?: encoder.codec?.takeIf { it.isNotBlank() } ?: "未知"
            return name + if (encoder.hardware) "（硬件）" else "（软件）"
        }
        return "未知（旧版电脑端或当前会话信息不可用）"
    }

    private fun codecLabel(codec: String?): String {
        val lower = codec?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return when (lower) {
            "h264", "avc", "avc1" -> "H.264"
            "hevc", "h265" -> "HEVC"
            "vp9" -> "VP9"
            "av1" -> "AV1"
            "aac" -> "AAC"
            "mp3" -> "MP3"
            "ac3" -> "AC-3"
            "eac3" -> "E-AC-3"
            else -> lower.uppercase(Locale.ROOT)
        }
    }

    private fun formatMedia(media: MediaInfo?): String {
        if (media == null) return "未知"
        val bits = ArrayList<String>()
        val videoCodec = media.videoCodec?.trim().orEmpty()
        if (videoCodec.isNotEmpty()) {
            val video = StringBuilder(codecLabel(videoCodec))
            media.profile?.trim()?.takeIf { it.isNotEmpty() }?.let { video.append(" ").append(it) }
            val w = media.width
            val h = media.height
            if (w != null && h != null && w > 0 && h > 0) video.append(" ").append(w).append("×").append(h)
            media.pixFmt?.trim()?.takeIf { it.isNotEmpty() }?.let { video.append("（").append(it).append("）") }
            bits += video.toString()
        }
        val audioCodec = media.audioCodec?.trim().orEmpty()
        if (audioCodec.isNotEmpty()) {
            val audio = StringBuilder(codecLabel(audioCodec))
            media.audioProfile?.trim()?.takeIf { it.isNotEmpty() }?.let { audio.append(" ").append(it) }
            bits += audio.toString()
        }
        return if (bits.isEmpty()) "未知" else bits.joinToString(" · ")
    }

    private fun formatOutput(output: PlaybackOutputInfo?): String {
        if (output == null) return "未知"
        val bits = ArrayList<String>()
        val videoCodec = output.videoCodec?.trim().orEmpty()
        if (videoCodec.isNotEmpty()) {
            val video = StringBuilder(codecLabel(videoCodec))
            output.profile?.trim()?.takeIf { it.isNotEmpty() }?.let { video.append(" ").append(it) }
            val w = output.width
            val h = output.height
            if (w != null && h != null && w > 0 && h > 0) video.append(" ").append(w).append("×").append(h)
            output.pixFmt?.trim()?.takeIf { it.isNotEmpty() }?.let { video.append("（").append(it).append("）") }
            bits += video.toString()
        }
        val audioCodec = output.audioCodec?.trim().orEmpty()
        if (audioCodec.isNotEmpty()) {
            val audio = StringBuilder(codecLabel(audioCodec))
            output.audioProfile?.trim()?.takeIf { it.isNotEmpty() }?.let { audio.append(" ").append(it) }
            val channels = output.audioChannels
            if (channels != null && channels > 0) audio.append(" ").append(channels).append(" 声道")
            bits += audio.toString()
        }
        return if (bits.isEmpty()) "未知" else bits.joinToString(" · ")
    }
}
