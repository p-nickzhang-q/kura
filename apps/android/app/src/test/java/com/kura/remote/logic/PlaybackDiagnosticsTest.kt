package com.kura.remote.logic

import com.kura.remote.data.MediaFile
import com.kura.remote.data.MediaInfo
import com.kura.remote.data.PlaybackEncoderInfo
import com.kura.remote.data.PlaybackOutputInfo
import com.kura.remote.data.ServerPlaybackInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackDiagnosticsTest {

    private fun source(): MediaInfo = MediaInfo(
        videoCodec = "hevc",
        pixFmt = "yuv420p10le",
        width = 1920,
        height = 1080,
        audioCodec = "ac3",
        profile = "Main 10",
        level = 153,
        audioProfile = null,
    )

    private fun output(): PlaybackOutputInfo = PlaybackOutputInfo(
        videoCodec = "h264",
        pixFmt = "yuv420p",
        width = 1920,
        height = 1080,
        audioCodec = "aac",
        profile = "High",
        level = 42,
        audioProfile = "LC",
        audioChannels = 2,
    )

    private fun rows(input: PlaybackDiagnosticsInput): Map<String, String> =
        PlaybackDiagnostics.buildRows(input).associate { it.label to it.value }

    @Test
    fun pathLabelCoversDirectRemuxAudioOnlyTranscodeAndOldServer() {
        assertEquals("原画直连", PlaybackDiagnostics.pathLabel(SourcePath.DIRECT, true, null))
        assertEquals("流式转码（fMP4）", PlaybackDiagnostics.pathLabel(SourcePath.PROGRESSIVE, true, "transcode"))
        assertEquals("流式转码（fMP4）", PlaybackDiagnostics.pathLabel(SourcePath.PROGRESSIVE, true, null))
        assertEquals("HLS · 无损重封装", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, "remux"))
        assertEquals("HLS · 仅转音频", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, "audio-only"))
        assertEquals("HLS · 全转码", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, "transcode"))
        assertEquals("HLS 分段转码（旧版电脑端未细分）", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, null))
        assertEquals("尚未播放", PlaybackDiagnostics.pathLabel(null, false, null))
    }

    @Test
    fun serverEncoderReportsActualSessionEncoderNotAvailability() {
        assertEquals("不适用（原文件直通）", PlaybackDiagnostics.serverEncoderText(SourcePath.DIRECT, null))
        assertEquals(
            "不适用（视频直通）",
            PlaybackDiagnostics.serverEncoderText(SourcePath.HLS, ServerPlaybackInfo(mode = "remux")),
        )
        assertEquals(
            "不适用（视频直通）",
            PlaybackDiagnostics.serverEncoderText(SourcePath.HLS, ServerPlaybackInfo(mode = "audio-only")),
        )
        assertEquals(
            "libx264（软件）",
            PlaybackDiagnostics.serverEncoderText(
                SourcePath.HLS,
                ServerPlaybackInfo(mode = "transcode", encoder = PlaybackEncoderInfo(codec = "libx264", hardware = false, label = "libx264")),
            ),
        )
        assertEquals(
            "NVIDIA NVENC（硬件）",
            PlaybackDiagnostics.serverEncoderText(
                SourcePath.HLS,
                ServerPlaybackInfo(mode = "transcode", encoder = PlaybackEncoderInfo(codec = "h264_nvenc", hardware = true, label = "NVIDIA NVENC")),
            ),
        )
        // 只有旧端/缺会话信息时才显示未知, 不从“硬件可用”猜测正在使用
        assertEquals(
            "未知（旧版电脑端或当前会话信息不可用）",
            PlaybackDiagnostics.serverEncoderText(SourcePath.HLS, null),
        )
        assertEquals(
            "未知",
            PlaybackDiagnostics.serverEncoderText(SourcePath.HLS, ServerPlaybackInfo(mode = "transcode", encoder = null)),
        )
    }

    @Test
    fun buildRowsShowsSourceOutputMetricsAndOmitsUnavailableThroughput() {
        val info = ServerPlaybackInfo(
            source = source(),
            mode = "transcode",
            encoder = PlaybackEncoderInfo(codec = "h264_nvenc", hardware = true, label = "NVIDIA NVENC"),
            output = output(),
        )
        val map = rows(
            PlaybackDiagnosticsInput(
                activePath = SourcePath.HLS,
                hasSource = true,
                serverInfo = info,
                fileMedia = source(),
                clientDecoderName = "c2.android.avc.decoder",
                bufferedSec = 12.34,
                droppedFrames = 3,
                droppedKnown = true,
                rebufferCount = 2,
                bandwidthEstimateBps = 0,
            ),
        )
        assertEquals("HLS · 全转码", map["实际路径"])
        assertTrue(map["源视频/音频"]!!.contains("HEVC Main 10"))
        assertTrue(map["源视频/音频"]!!.contains("1920×1080"))
        assertTrue(map["源视频/音频"]!!.contains("AC-3"))
        assertTrue(map["输出视频/音频"]!!.contains("H.264 High"))
        assertTrue(map["输出视频/音频"]!!.contains("AAC LC"))
        assertTrue(map["输出视频/音频"]!!.contains("2 声道"))
        assertEquals("NVIDIA NVENC（硬件）", map["服务端编码器"])
        assertEquals("c2.android.avc.decoder", map["客户端解码器"])
        assertEquals("12.3 秒", map["缓冲"])
        assertEquals("3 帧", map["掉帧"])
        assertEquals("2 次", map["重缓冲"])
        assertFalse(map.containsKey("吞吐量"))
        assertFalse(map.containsKey("转码速度"))
    }

    @Test
    fun oldServerAndUnknownMetricsStayExplicitAndNoSensitiveValues() {
        val map = rows(
            PlaybackDiagnosticsInput(
                activePath = SourcePath.HLS,
                hasSource = true,
                serverInfo = null,
                fileMedia = null,
                clientDecoderName = null,
                bufferedSec = Double.NaN,
                droppedFrames = 0,
                droppedKnown = false,
                rebufferCount = 0,
                bandwidthEstimateBps = 12_500_000,
            ),
        )
        assertEquals("HLS 分段转码（旧版电脑端未细分）", map["实际路径"])
        assertEquals("未知", map["源视频/音频"])
        assertEquals("未知（旧版电脑端未提供）", map["输出视频/音频"])
        assertEquals("未知（旧版电脑端或当前会话信息不可用）", map["服务端编码器"])
        assertEquals("未知（尚未开始解码）", map["客户端解码器"])
        assertEquals("0.0 秒", map["缓冲"])
        assertEquals("未知", map["掉帧"])
        assertEquals("0 次", map["重缓冲"])
        assertTrue(map["吞吐量"]!!.contains("Mbps"))
        val joined = map.values.joinToString(" ")
        assertFalse(joined.contains("http"))
        assertFalse(joined.contains("token"))
        assertFalse(joined.contains("/video/"))
        assertFalse(joined.contains("C:"))
    }

    @Test
    fun progressiveRowsShowRealPathOutputAndAbsoluteBufferedAhead() {
        val info = ServerPlaybackInfo(
            source = source(),
            mode = "transcode",
            encoder = PlaybackEncoderInfo(codec = "libx264", hardware = false, label = "libx264"),
            output = output(),
            speed = 2.35,
        )
        val map = rows(
            PlaybackDiagnosticsInput(
                activePath = SourcePath.PROGRESSIVE,
                hasSource = true,
                serverInfo = info,
                fileMedia = source(),
                clientDecoderName = "c2.android.avc.decoder",
                bufferedSec = 8.5,
                droppedFrames = 1,
                droppedKnown = true,
                rebufferCount = 1,
                bandwidthEstimateBps = 0,
            ),
        )
        assertEquals("流式转码（fMP4）", map["实际路径"])
        assertTrue(map["源视频/音频"]!!.contains("HEVC Main 10"))
        assertTrue(map["输出视频/音频"]!!.contains("H.264 High"))
        assertTrue(map["输出视频/音频"]!!.contains("AAC"))
        assertEquals("libx264（软件）", map["服务端编码器"])
        assertEquals("c2.android.avc.decoder", map["客户端解码器"])
        assertEquals("8.5 秒", map["缓冲"])
        assertEquals("1 帧", map["掉帧"])
        assertEquals("1 次", map["重缓冲"])
        assertEquals("2.35x", map["转码速度"])
        val joined = map.values.joinToString(" ")
        assertFalse(joined.contains("http"))
        assertFalse(joined.contains("token"))
        assertFalse(joined.contains("/transcode"))
    }

    @Test
    fun clientDecoderTextSanitizesAndLimitsLength() {
        assertEquals("尚未开始播放", PlaybackDiagnostics.clientDecoderText(false, null, "decoder"))
        assertEquals("未知（尚未开始解码）", PlaybackDiagnostics.clientDecoderText(true, SourcePath.HLS, null))
        assertEquals(
            "decoder name",
            PlaybackDiagnostics.clientDecoderText(true, SourcePath.DIRECT, "decoder\nname\t"),
        )
        assertEquals(80, PlaybackDiagnostics.clientDecoderText(true, SourcePath.DIRECT, "x".repeat(120)).length)
    }

    @Test
    fun hlsPathCarriesOptionalDiagnosticsSessionAndIgnoresUnsafeValue() {
        val file = MediaFile(
            id = 7,
            name = "f.mp4",
            size = 1,
            season = null,
            episode = null,
            url = "/video/7",
            directPlay = false,
            copyCodecs = null,
            transcode = true,
            durationSec = 60.0,
            progress = null,
        )
        assertEquals(
            "/hls/7/index.m3u8?start=12.500&session=abc_123",
            PlaybackSourceLogic.playbackPath(file, SourcePath.HLS, 12.5, "abc_123"),
        )
        assertEquals(
            "/hls/7/index.m3u8?session=abc-123",
            PlaybackSourceLogic.playbackPath(file, SourcePath.HLS, 0.0, "abc-123"),
        )
        assertEquals(
            "/hls/7/index.m3u8?start=1.000",
            PlaybackSourceLogic.playbackPath(file, SourcePath.HLS, 1.0, "bad session"),
        )
        assertNull(
            PlaybackSourceLogic.playbackPath(file, SourcePath.HLS, 0.0, "x".repeat(65))
                .takeIf { it.contains("session=") },
        )
        // 原画直连永远 /video/:id, 不携带诊断 query
        assertEquals("/video/7", PlaybackSourceLogic.playbackPath(file, SourcePath.DIRECT, 12.5, "abc"))
        assertEquals(
            "/transcode/7?start=12.500&session=abc_123",
            PlaybackSourceLogic.playbackPath(file, SourcePath.PROGRESSIVE, 12.5, "abc_123"),
        )
        assertEquals(
            "/transcode/7?start=0.000",
            PlaybackSourceLogic.playbackPath(file, SourcePath.PROGRESSIVE, 0.0, null),
        )
    }
}
