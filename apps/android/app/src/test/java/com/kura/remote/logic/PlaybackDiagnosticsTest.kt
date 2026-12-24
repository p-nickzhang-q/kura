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
    fun pathLabelCoversDirectHlsModesAndOldServer() {
        assertEquals("原画直连", PlaybackDiagnostics.pathLabel(SourcePath.DIRECT, true, null))
        assertEquals("HLS · 无损重封装", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, "remux"))
        assertEquals("HLS · 仅转音频", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, "audio-only"))
        assertEquals("HLS · 全转码", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, "transcode"))
        assertEquals("HLS 分段转码（旧版电脑端未细分）", PlaybackDiagnostics.pathLabel(SourcePath.HLS, true, null))
        assertEquals("尚未播放", PlaybackDiagnostics.pathLabel(null, false, null))
        assertEquals("未知", PlaybackDiagnostics.pathLabel(null, true, null))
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
    fun buildRowsShowsLibVlcInfoServerMetricsAndHonestUnknowns() {
        val info = ServerPlaybackInfo(
            source = source(),
            mode = "transcode",
            encoder = PlaybackEncoderInfo(codec = "h264_nvenc", hardware = true, label = "NVIDIA NVENC"),
            output = output(),
            speed = 2.35,
        )
        val map = rows(
            PlaybackDiagnosticsInput(
                activePath = SourcePath.HLS,
                hasSource = true,
                serverInfo = info,
                fileMedia = source(),
                clientVideoTrack = "HEVC 1920×1080",
                vlcVersion = "3.0.25 Vetinari",
                droppedFrames = 3,
                droppedKnown = true,
                rebufferCount = 2,
                networkCachingMs = VlcPlaybackPolicy.HLS_NETWORK_CACHING_MS,
            ),
        )
        assertEquals("HLS · 全转码", map["实际路径"])
        assertEquals("libVLC 3.0.25 Vetinari", map["播放内核"])
        assertTrue(map["源视频/音频"]!!.contains("HEVC Main 10"))
        assertTrue(map["源视频/音频"]!!.contains("1920×1080"))
        assertTrue(map["源视频/音频"]!!.contains("AC-3"))
        assertTrue(map["输出视频/音频"]!!.contains("H.264 High"))
        assertTrue(map["输出视频/音频"]!!.contains("AAC LC"))
        assertTrue(map["输出视频/音频"]!!.contains("2 声道"))
        assertEquals("NVIDIA NVENC（硬件）", map["服务端编码器"])
        assertEquals("HEVC 1920×1080", map["客户端视频轨"])
        assertTrue(map["解码策略"]!!.contains("MediaCodec 硬件优先"))
        assertTrue(map["解码策略"]!!.contains("实际解码器 libVLC 不公开"))
        assertEquals("4 秒（network-caching）", map["网络缓存"])
        assertTrue(map["缓存策略"]!!.contains("不适用"))
        assertTrue(map["缓存范围"]!!.contains("不适用"))
        assertTrue(map["缓存命中/回源"]!!.contains("不适用"))
        assertEquals("未知（libVLC 不提供前方缓冲秒数）", map["缓冲"])
        assertEquals("3 帧", map["掉帧"])
        assertEquals("2 次", map["重缓冲"])
        assertEquals("2.35x", map["转码速度"])
        // 不再伪造 ExoPlayer 专属字段
        assertFalse(map.containsKey("吞吐量"))
    }

    @Test
    fun directRowsUseFileMediaAndExplicitUnknownsWithoutSensitiveValues() {
        val map = rows(
            PlaybackDiagnosticsInput(
                activePath = SourcePath.DIRECT,
                hasSource = true,
                serverInfo = null,
                fileMedia = source(),
                clientVideoTrack = null,
                vlcVersion = null,
                droppedFrames = 0,
                droppedKnown = false,
                rebufferCount = 0,
            ),
        )
        assertEquals("原画直连", map["实际路径"])
        assertEquals("libVLC（版本未知）", map["播放内核"])
        assertTrue(map["源视频/音频"]!!.contains("HEVC Main 10"))
        // 原画直连输出就是源
        assertEquals(map["源视频/音频"], map["输出视频/音频"])
        assertEquals("不适用（原文件直通）", map["服务端编码器"])
        assertEquals("未知（尚未解析到视频轨）", map["客户端视频轨"])
        assertEquals("未知（libVLC 未提供统计）", map["掉帧"])
        assertEquals("0 次", map["重缓冲"])
        assertEquals("2 秒（network-caching）", map["网络缓存"])
        assertEquals("未启用（直连 / 本地缓存代理不可用）", map["缓存策略"])
        assertTrue(map["缓存范围"]!!.contains("未知"))
        val joined = map.values.joinToString(" ")
        assertFalse(joined.contains("http"))
        assertFalse(joined.contains("token"))
        assertFalse(joined.contains("/video/"))
        assertFalse(joined.contains("/hls/"))
        assertFalse(joined.contains("C:"))
    }

    @Test
    fun oldServerAndUnknownMetricsStayExplicitAndNoSensitiveValues() {
        val map = rows(
            PlaybackDiagnosticsInput(
                activePath = SourcePath.HLS,
                hasSource = true,
                serverInfo = null,
                fileMedia = null,
                clientVideoTrack = null,
                vlcVersion = "3.0.25",
                droppedFrames = 0,
                droppedKnown = false,
                rebufferCount = 0,
            ),
        )
        assertEquals("HLS 分段转码（旧版电脑端未细分）", map["实际路径"])
        assertEquals("libVLC 3.0.25", map["播放内核"])
        assertEquals("未知", map["源视频/音频"])
        assertEquals("未知（旧版电脑端未提供）", map["输出视频/音频"])
        assertEquals("未知（旧版电脑端或当前会话信息不可用）", map["服务端编码器"])
        assertEquals("未知（尚未解析到视频轨）", map["客户端视频轨"])
        assertEquals("未知（libVLC 未提供统计）", map["掉帧"])
        assertEquals("0 次", map["重缓冲"])
        val joined = map.values.joinToString(" ")
        assertFalse(joined.contains("http"))
        assertFalse(joined.contains("token"))
        assertFalse(joined.contains("/video/"))
        assertFalse(joined.contains("/hls/"))
        assertFalse(joined.contains("C:"))
    }

    @Test
    fun clientTrackAndVersionTextSanitizeAndLimitLength() {
        assertEquals("尚未开始播放", PlaybackDiagnostics.clientTrackText(false, null, "HEVC"))
        assertEquals("未知（尚未解析到视频轨）", PlaybackDiagnostics.clientTrackText(true, SourcePath.DIRECT, null))
        assertEquals(
            "HEVC 1920×1080",
            PlaybackDiagnostics.clientTrackText(true, SourcePath.DIRECT, "HEVC\n1920×1080\t"),
        )
        assertEquals(80, PlaybackDiagnostics.clientTrackText(true, SourcePath.DIRECT, "x".repeat(120)).length)
        assertEquals("libVLC（版本未知）", PlaybackDiagnostics.vlcVersionText(null))
        assertEquals("libVLC（版本未知）", PlaybackDiagnostics.vlcVersionText("   "))
        assertEquals("libVLC 3.0.25", PlaybackDiagnostics.vlcVersionText("3.0.25\n"))
        assertEquals(40 + "libVLC ".length, PlaybackDiagnostics.vlcVersionText("v".repeat(80)).length)
    }

    @Test
    fun directCacheRowsReportHonestAheadBytesAndSecondsOrUnknown() {
        val readyCache = VlcCachePolicy.CacheDiagnostics(
            ready = true,
            strategyLabel = VlcCachePolicy.strategyLabel(),
            cachedAheadBytes = 60L * 1024 * 1024,
            cachedAheadSec = 88.5,
            totalCachedBytes = 70L * 1024 * 1024,
            maxCacheBytes = 512L * 1024 * 1024,
            windowStartByte = 100,
            windowEndByte = 300,
            fileSize = 400,
            servedHitBytes = 12L * 1024 * 1024,
            servedMissBytes = 3L * 1024 * 1024,
            upstreamBytes = 40L * 1024 * 1024,
            prefetchBytes = 35L * 1024 * 1024,
            upstreamRequests = 4,
        )
        val map = rows(
            PlaybackDiagnosticsInput(
                activePath = SourcePath.DIRECT,
                hasSource = true,
                cacheDiagnostics = readyCache,
            ),
        )
        assertTrue(map["缓存策略"]!!.contains("本地磁盘缓存代理"))
        assertTrue(map["缓存策略"]!!.contains("分块 1 MB"))
        assertTrue(map["缓存策略"]!!.contains("预读 90 秒 / 回看 30 秒"))
        assertTrue(map["缓存范围"]!!.contains("88.5 秒"))
        assertTrue(map["缓存范围"]!!.contains("60 MB"))
        assertTrue(map["缓存范围"]!!.contains("70 MB"))
        assertTrue(map["缓存范围"]!!.contains("512 MB"))
        assertTrue(map["缓存命中/回源"]!!.contains("12 MB"))
        assertTrue(map["缓存命中/回源"]!!.contains("3 MB"))
        assertTrue(map["缓存命中/回源"]!!.contains("4 次"))
        assertTrue(map["缓存命中/回源"]!!.contains("35 MB"))

        // 时长未知: 不伪造秒数
        val unknownSec = readyCache.copy(cachedAheadSec = null)
        val map2 = rows(
            PlaybackDiagnosticsInput(activePath = SourcePath.DIRECT, hasSource = true, cacheDiagnostics = unknownSec),
        )
        assertTrue(map2["缓存范围"]!!.contains("时长未知，无法换算秒数"))

        // 未就绪: 诚实显示未知
        val notReady = VlcCachePolicy.CacheDiagnostics(ready = false, strategyLabel = VlcCachePolicy.strategyLabel())
        val map3 = rows(
            PlaybackDiagnosticsInput(activePath = SourcePath.DIRECT, hasSource = true, cacheDiagnostics = notReady),
        )
        assertTrue(map3["缓存范围"]!!.contains("未知（尚未建立缓存窗口）"))
        assertTrue(map3["缓存命中/回源"]!!.contains("未知（尚未建立缓存窗口）"))

        // 面板不泄露 URL/token/本地路径
        val joined = (map.values + map2.values + map3.values).joinToString(" ")
        assertFalse(joined.contains("http"))
        assertFalse(joined.contains("token"))
        assertFalse(joined.contains("/video/"))
        assertFalse(joined.contains("/hls/"))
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
    }
}
