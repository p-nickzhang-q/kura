package com.kura.remote.player

import android.content.Context
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import com.kura.remote.logic.DeviceDecodeProfile
import com.kura.remote.logic.VideoDecoderCapability
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * 读取本机 MediaCodec 解码能力 (视频编码/profile/位深/最大尺寸 + 音频编码 + 平台容器),
 * 转成纯逻辑层的 DeviceDecodeProfile。
 *
 * - 在 Dispatchers.Default 上探测并缓存, 不阻塞主线程; 首次播放只等这一小段, 后续瞬时命中。
 * - 探测失败一律返回 probed=false (未知能力): 自动模式仍会先尝试原画, 失败再回退 HLS。
 */
object AndroidDecodeCapabilities {
    private val lock = Any()
    @Volatile
    private var cached: DeviceDecodeProfile? = null

    private val CONTAINERS = setOf("mp4", "mkv", "webm", "ts", "3gp", "3g2")

    fun cachedOrNull(): DeviceDecodeProfile? = cached

    suspend fun load(context: Context): DeviceDecodeProfile {
        cached?.let { return it }
        return withContext(Dispatchers.Default) {
            cached?.let { return@withContext it }
            val probed = synchronized(lock) {
                cached ?: runCatching { probeBlocking() }
                    .getOrElse { DeviceDecodeProfile.UNKNOWN }
                    .also { cached = it }
            }
            probed
        }
    }

    private fun probeBlocking(): DeviceDecodeProfile {
        val list = MediaCodecList(MediaCodecList.REGULAR_CODECS)
        val video = ArrayList<VideoDecoderCapability>()
        val audio = HashSet<String>()
        for (info in list.codecInfos) {
            if (info.isEncoder) continue
            for (mime in info.supportedTypes) {
                val lower = mime.lowercase()
                if (lower.startsWith("video/")) {
                    val codec = videoCodecOf(lower) ?: continue
                    val cap = runCatching { info.getCapabilitiesForType(mime) }.getOrNull() ?: continue
                    val profiles = cap.profileLevels.mapNotNull { profileLabel(codec, it.profile) }.toSet()
                    val bitDepths = bitDepthsOf(codec, profiles)
                    val vc = cap.videoCapabilities
                    val (maxW, maxH) = if (vc != null) {
                        val w = runCatching { vc.supportedWidths.upper }.getOrNull()
                        val h = runCatching { vc.supportedHeights.upper }.getOrNull()
                        (w?.takeIf { it > 0 } ?: 0) to (h?.takeIf { it > 0 } ?: 0)
                    } else {
                        0 to 0
                    }
                    video += VideoDecoderCapability(
                        codec = codec,
                        profiles = profiles,
                        bitDepths = bitDepths,
                        maxWidth = maxW.takeIf { it > 0 },
                        maxHeight = maxH.takeIf { it > 0 },
                    )
                } else if (lower.startsWith("audio/")) {
                    val codec = audioCodecOf(lower) ?: continue
                    audio += codec
                }
            }
        }
        return DeviceDecodeProfile(
            probed = true,
            video = mergeVideoCapabilities(video),
            audioCodecs = audio,
            containers = CONTAINERS,
        )
    }

    private fun mergeVideoCapabilities(items: List<VideoDecoderCapability>): List<VideoDecoderCapability> {
        val grouped = LinkedHashMap<String, MutableList<VideoDecoderCapability>>()
        for (item in items) grouped.getOrPut(item.codec) { ArrayList() }.add(item)
        return grouped.map { (codec, caps) ->
            VideoDecoderCapability(
                codec = codec,
                profiles = caps.flatMap { it.profiles }.toSet(),
                bitDepths = caps.flatMap { it.bitDepths }.toSet().ifEmpty { setOf(8) },
                maxWidth = caps.mapNotNull { it.maxWidth }.maxOrNull(),
                maxHeight = caps.mapNotNull { it.maxHeight }.maxOrNull(),
            )
        }
    }

    private fun videoCodecOf(mime: String): String? = when (mime) {
        "video/avc" -> "h264"
        "video/hevc" -> "hevc"
        "video/x-vnd.on2.vp9" -> "vp9"
        "video/av01" -> "av1"
        "video/mp4v-es" -> "mpeg4"
        "video/mpeg2" -> "mpeg2"
        else -> null
    }

    private fun audioCodecOf(mime: String): String? = when (mime) {
        "audio/mp4a-latm" -> "aac"
        "audio/mpeg" -> "mp3"
        "audio/ac3" -> "ac3"
        "audio/eac3" -> "eac3"
        "audio/vnd.dts" -> "dts"
        "audio/flac" -> "flac"
        "audio/opus" -> "opus"
        "audio/vorbis" -> "vorbis"
        "audio/raw" -> "pcm"
        else -> null
    }

    private fun profileLabel(codec: String, profile: Int): String? {
        return when (codec) {
            "h264" -> when (profile) {
                MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline -> "baseline"
                MediaCodecInfo.CodecProfileLevel.AVCProfileConstrainedBaseline -> "baseline"
                MediaCodecInfo.CodecProfileLevel.AVCProfileMain -> "main"
                MediaCodecInfo.CodecProfileLevel.AVCProfileHigh -> "high"
                MediaCodecInfo.CodecProfileLevel.AVCProfileConstrainedHigh -> "high"
                MediaCodecInfo.CodecProfileLevel.AVCProfileHigh10 -> "high10"
                MediaCodecInfo.CodecProfileLevel.AVCProfileHigh422 -> "high422"
                MediaCodecInfo.CodecProfileLevel.AVCProfileHigh444 -> "high444"
                MediaCodecInfo.CodecProfileLevel.AVCProfileExtended -> "extended"
                else -> null
            }
            "hevc" -> when (profile) {
                MediaCodecInfo.CodecProfileLevel.HEVCProfileMain -> "main"
                MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10 -> "main10"
                MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10HDR10 -> "main10"
                MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10HDR10Plus -> "main10"
                MediaCodecInfo.CodecProfileLevel.HEVCProfileMainStill -> "mainstill"
                else -> null
            }
            "vp9" -> when (profile) {
                MediaCodecInfo.CodecProfileLevel.VP9Profile0 -> "profile0"
                MediaCodecInfo.CodecProfileLevel.VP9Profile1 -> "profile1"
                MediaCodecInfo.CodecProfileLevel.VP9Profile2 -> "profile2"
                MediaCodecInfo.CodecProfileLevel.VP9Profile2HDR -> "profile2"
                MediaCodecInfo.CodecProfileLevel.VP9Profile2HDR10Plus -> "profile2"
                MediaCodecInfo.CodecProfileLevel.VP9Profile3 -> "profile3"
                MediaCodecInfo.CodecProfileLevel.VP9Profile3HDR -> "profile3"
                MediaCodecInfo.CodecProfileLevel.VP9Profile3HDR10Plus -> "profile3"
                else -> null
            }
            "av1" -> when (profile) {
                MediaCodecInfo.CodecProfileLevel.AV1ProfileMain8 -> "main"
                MediaCodecInfo.CodecProfileLevel.AV1ProfileMain10 -> "main10"
                MediaCodecInfo.CodecProfileLevel.AV1ProfileMain10HDR10 -> "main10"
                MediaCodecInfo.CodecProfileLevel.AV1ProfileMain10HDR10Plus -> "main10"
                else -> null
            }
            else -> null
        }
    }

    private fun bitDepthsOf(codec: String, profiles: Set<String>): Set<Int> {
        val depths = linkedSetOf(8)
        when (codec) {
            "hevc" -> if ("main10" in profiles) depths += 10
            "h264" -> if ("high10" in profiles) depths += 10
            "vp9" -> {
                if ("profile2" in profiles || "profile3" in profiles) depths += 10
                if ("profile3" in profiles) depths += 12
            }
            "av1" -> if ("main10" in profiles) depths += 10
        }
        return depths
    }
}
