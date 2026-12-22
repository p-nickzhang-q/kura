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
    val clientDecoderName: String? = null,
    val bufferedSec: Double = 0.0,
    val droppedFrames: Long = 0L,
    val droppedKnown: Boolean = true,
    val rebufferCount: Int = 0,
    val bandwidthEstimateBps: Long = 0L,
)

/**
 * 播放信息面板的纯展示口径 (JVM 单测覆盖)。
 * 只消费本机播放器状态 + 新版服务端只读诊断; 不接收 URL/token/文件路径,
 * 不把「硬件可用」当成「正在使用」——服务端编码器只认会话实际返回的 encoder。
 */
object PlaybackDiagnostics {
    private val SAFE_DECODER = Regex("[\\r\\n\\t]")

    fun pathLabel(activePath: SourcePath?, hasSource: Boolean, serverMode: String?): String {
        if (activePath == null) return if (hasSource) "未知" else "尚未播放"
        return when (activePath) {
            SourcePath.DIRECT -> "原画直连"
            SourcePath.HLS -> when (serverMode) {
                "remux" -> "无损重封装"
                "audio-only" -> "仅转音频"
                "transcode" -> "全转码"
                else -> "兼容转码（旧版电脑端未细分）"
            }
        }
    }

    fun buildRows(input: PlaybackDiagnosticsInput): List<DiagnosticsRow> {
        val path = pathLabel(input.activePath, input.hasSource, input.serverInfo?.mode)
        val source = input.serverInfo?.source ?: input.fileMedia
        val sourceText = formatMedia(source)
        val outputText = when {
            input.activePath == SourcePath.DIRECT -> sourceText
            input.activePath == SourcePath.HLS && input.serverInfo?.output != null ->
                formatOutput(input.serverInfo.output)
            input.activePath == SourcePath.HLS && input.serverInfo?.mode == null ->
                "未知（旧版电脑端未提供）"
            input.serverInfo?.output != null -> formatOutput(input.serverInfo.output)
            else -> "未知"
        }
        val rows = ArrayList<DiagnosticsRow>()
        rows += DiagnosticsRow("实际路径", path)
        rows += DiagnosticsRow("源视频/音频", sourceText)
        rows += DiagnosticsRow("输出视频/音频", outputText)
        rows += DiagnosticsRow("服务端编码器", serverEncoderText(input.activePath, input.serverInfo))
        rows += DiagnosticsRow("客户端解码器", clientDecoderText(input.hasSource, input.activePath, input.clientDecoderName))
        val buffered = if (input.bufferedSec.isFinite() && input.bufferedSec > 0) input.bufferedSec else 0.0
        rows += DiagnosticsRow("缓冲", String.format(Locale.US, "%.1f 秒", buffered))
        rows += DiagnosticsRow(
            "掉帧",
            if (input.droppedKnown) "${input.droppedFrames.coerceAtLeast(0L)} 帧" else "未知",
        )
        rows += DiagnosticsRow("重缓冲", "${input.rebufferCount.coerceAtLeast(0)} 次")
        if (input.bandwidthEstimateBps > 0) {
            rows += DiagnosticsRow(
                "吞吐量",
                String.format(Locale.US, "约 %.2f Mbps", input.bandwidthEstimateBps / 1_000_000.0),
            )
        }
        val speed = input.serverInfo?.speed
        if (speed != null && speed.isFinite() && speed > 0) {
            rows += DiagnosticsRow("转码速度", String.format(Locale.US, "%.2fx", speed))
        }
        return rows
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

    fun clientDecoderText(hasSource: Boolean, activePath: SourcePath?, decoderName: String?): String {
        if (!hasSource || activePath == null) return "尚未开始播放"
        val cleaned = decoderName?.replace(SAFE_DECODER, " ")?.trim()?.takeIf { it.isNotEmpty() }
        if (cleaned != null) return cleaned.take(80)
        return "未知（尚未开始解码）"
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
