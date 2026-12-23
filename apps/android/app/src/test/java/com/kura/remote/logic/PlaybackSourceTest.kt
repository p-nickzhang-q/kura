package com.kura.remote.logic

import com.kura.remote.data.MediaFile
import com.kura.remote.data.MediaInfo
import com.kura.remote.data.PlaybackProgress
import com.kura.remote.data.ServerCapabilities
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackSourceTest {

    private fun mediaFile(
        id: Int = 7,
        name: String = "SNOS-503.mp4",
        directPlay: Boolean = false,
        transcode: Boolean = true,
        media: MediaInfo? = null,
        hls: Boolean? = null,
        hlsReason: String? = null,
        progress: PlaybackProgress? = null,
    ): MediaFile = MediaFile(
        id = id,
        name = name,
        size = 1024,
        season = null,
        episode = null,
        url = "/video/$id",
        directPlay = directPlay,
        copyCodecs = null,
        transcode = transcode,
        durationSec = 600.0,
        progress = progress,
        media = media,
        hls = hls,
        hlsReason = hlsReason,
    )

    private fun hevcMain10(): MediaInfo = MediaInfo(
        videoCodec = "hevc",
        pixFmt = "yuv420p10le",
        width = 1920,
        height = 1080,
        audioCodec = "aac",
        profile = "Main 10",
        level = 153,
        audioProfile = "LC",
    )

    private val okCaps = ServerCapabilities(ffmpeg = true, ffprobe = true, transcode = true, duration = true, hls = true)
    private val oldCaps = ServerCapabilities(ffmpeg = true, ffprobe = true, transcode = true, duration = true, hls = null)

    @Test
    fun hlsAvailabilityDistinguishesNewExplicitAndLegacyMissingFields() {
        assertEquals(
            HlsAvailability.Available,
            PlaybackSourceLogic.resolveHlsAvailability(mediaFile(hls = true), okCaps),
        )
        assertEquals(
            HlsAvailability.Unavailable("ffprobe-missing"),
            PlaybackSourceLogic.resolveHlsAvailability(
                mediaFile(hls = false, hlsReason = "ffprobe-missing"),
                okCaps,
            ),
        )
        assertEquals(
            "电脑端缺少 ffprobe，无法读取时长/分段转码",
            PlaybackSourceLogic.hlsUnavailableMessage("ffprobe-missing", okCaps),
        )
        assertEquals(
            HlsAvailability.Unavailable("ffmpeg-missing"),
            PlaybackSourceLogic.resolveHlsAvailability(mediaFile(hls = false, hlsReason = "ffmpeg-missing"), okCaps),
        )
        assertEquals(
            HlsAvailability.Unavailable("duration-unknown"),
            PlaybackSourceLogic.resolveHlsAvailability(mediaFile(hls = false, hlsReason = "duration-unknown"), okCaps),
        )

        // 旧端字段缺失: 0.6.75/.76 支持 HLS 但无新字段 -> 兼容为 LegacyUnknown
        val legacy = mediaFile(directPlay = false, transcode = true, hls = null)
        assertEquals(HlsAvailability.LegacyUnknown, PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps))
        assertEquals(HlsAvailability.LegacyUnknown, PlaybackSourceLogic.resolveHlsAvailability(legacy, null))
        // 旧端 capabilities 明确缺 ffprobe/ffmpeg -> 不可用, 不只是猜测
        assertEquals(
            HlsAvailability.Unavailable("ffprobe-missing"),
            PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps.copy(ffprobe = false)),
        )
        assertEquals(
            HlsAvailability.Unavailable("ffmpeg-missing"),
            PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps.copy(ffmpeg = false)),
        )
        // 旧端 directPlay=false && transcode=false 明确没转码
        assertEquals(
            HlsAvailability.Unavailable("legacy-transcode-disabled"),
            PlaybackSourceLogic.resolveHlsAvailability(mediaFile(directPlay = false, transcode = false), null),
        )
        // 按需 HEAD 探测缓存 (404/503) 优先于兼容假设
        assertEquals(
            HlsAvailability.Unavailable("legacy-hls-404"),
            PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps, HlsAvailability.Unavailable("legacy-hls-404")),
        )
        assertEquals(
            HlsAvailability.Available,
            PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps, HlsAvailability.Available),
        )
        // 新端明确 hls=true 不被旧缓存影响
        assertEquals(
            HlsAvailability.Available,
            PlaybackSourceLogic.resolveHlsAvailability(mediaFile(hls = true), okCaps, HlsAvailability.Unavailable("legacy-hls-404")),
        )
    }

    @Test
    fun autoPrefersDirectFirstRegardlessOfBrowserFlagOrDeviceCodecInfo() {
        // VidHub 路线: libVLC 直接解复用/解码, AUTO 永远先原画直连 (含浏览器 directPlay=false 的 HEVC Main10)
        val hevc = mediaFile(directPlay = false, transcode = true, media = hevcMain10(), hls = true)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(hevc, PlaybackPreference.AUTO, HlsAvailability.Available),
        )
        // 旧端无 media/无 HLS 字段: 仍先尝试原画
        val legacy = mediaFile(directPlay = false, transcode = true, media = null, hls = null)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(legacy, PlaybackPreference.AUTO, HlsAvailability.LegacyUnknown),
        )
        // 没有 ffmpeg / HLS 明确不可用: 自动仍播原文件 (能不能播看 libVLC)
        val noFfmpeg = mediaFile(directPlay = false, transcode = false, media = null, hls = false, hlsReason = "ffmpeg-missing")
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(noFfmpeg, PlaybackPreference.AUTO, HlsAvailability.Unavailable("ffmpeg-missing")),
        )
    }

    @Test
    fun manualPreferenceForcesPathAndExplainsUnavailableReasons() {
        val file = mediaFile(media = hevcMain10(), hls = false, hlsReason = "ffmpeg-missing")
        val hls = PlaybackSourceLogic.resolveHlsAvailability(file, okCaps)
        assertTrue(hls is HlsAvailability.Unavailable)
        // 强制原画永远可选 (libVLC 自带解码器)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.DIRECT, hls),
        )
        // 强制兼容转码: HLS 不可用 -> Unavailable 并给原因
        val unavailable = PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.TRANSCODE, hls)
        assertTrue(unavailable is SourceDecision.Unavailable)
        assertEquals("ffmpeg-missing", (unavailable as SourceDecision.Unavailable).reasonCode)

        val options = PlaybackSourceLogic.qualityOptions(PlaybackPreference.AUTO, file, hls, okCaps)
        assertEquals(3, options.size)
        assertEquals("自动（推荐）", options[0].label)
        assertTrue(options[0].enabled)
        assertTrue(options[0].description.contains("libVLC"))
        assertTrue(options[0].description.contains("原画直连优先"))
        assertEquals("原画直连", options[1].label)
        assertTrue(options[1].enabled)
        assertTrue(options[1].description.contains("libVLC"))
        assertEquals("兼容转码", options[2].label)
        assertFalse(options[2].enabled)
        assertTrue(options[2].unavailableReason!!.contains("ffmpeg"))

        // ffprobe 缺失: HLS 分段不可用 -> 兼容转码禁用 (分段转码需要时长/关键帧)
        val noProbe = mediaFile(media = hevcMain10(), hls = false, hlsReason = "ffprobe-missing")
        val noProbeHls = PlaybackSourceLogic.resolveHlsAvailability(noProbe, okCaps)
        val noProbeOptions = PlaybackSourceLogic.qualityOptions(PlaybackPreference.TRANSCODE, noProbe, noProbeHls, okCaps)
        assertFalse(noProbeOptions[2].enabled)
        assertTrue(noProbeOptions[2].unavailableReason!!.contains("ffprobe"))

        // 旧端字段缺失: 0.6.75+ 支持 HLS -> 兼容转码可尝试, 文案说明旧端
        val legacy = mediaFile(directPlay = false, transcode = true, media = null, hls = null)
        val legacyHls = PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps)
        assertEquals(HlsAvailability.LegacyUnknown, legacyHls)
        val legacyOptions = PlaybackSourceLogic.qualityOptions(PlaybackPreference.AUTO, legacy, legacyHls, oldCaps)
        assertTrue(legacyOptions[2].enabled)
        assertTrue(legacyOptions[2].description.contains("旧版电脑端未声明"))
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(legacy, PlaybackPreference.TRANSCODE, legacyHls),
        )
        // 新端明确 hls=true -> 强制兼容转码走 HLS
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(mediaFile(hls = true), PlaybackPreference.TRANSCODE, HlsAvailability.Available),
        )
    }

    @Test
    fun autoFallbackRulesAndSingleAttemptPerPathPreventLoops() {
        val hls = HlsAvailability.Available
        // 原画解码/解析/HTTP 失败 -> 兼容转码 HLS (libVLC 无法解原文件时的有界回退)
        for (failure in listOf(
            PlaybackFailure(FailureKind.DECODE),
            PlaybackFailure(FailureKind.PARSE),
            PlaybackFailure(FailureKind.HTTP, 404),
            PlaybackFailure(FailureKind.HTTP, 503),
        )) {
            assertEquals(
                SourcePath.HLS,
                PlaybackSourceLogic.decideFallback(
                    SourcePath.DIRECT,
                    failure,
                    PlaybackPreference.AUTO,
                    hls,
                    setOf(SourcePath.DIRECT),
                ),
            )
        }
        // 网络/未知错误不切 (两条路径共享同一网络/服务端)
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.NETWORK),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT),
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.OTHER),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT),
            ),
        )
        // HLS 失败 (HTTP/解析/解码) -> 原画 (未试过时)
        for (failure in listOf(
            PlaybackFailure(FailureKind.HTTP, 404),
            PlaybackFailure(FailureKind.HTTP, 503),
            PlaybackFailure(FailureKind.PARSE),
            PlaybackFailure(FailureKind.DECODE),
        )) {
            assertEquals(
                SourcePath.DIRECT,
                PlaybackSourceLogic.decideFallback(
                    SourcePath.HLS,
                    failure,
                    PlaybackPreference.AUTO,
                    hls,
                    setOf(SourcePath.HLS),
                ),
            )
        }
        // HLS 网络错误不切
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.NETWORK),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.HLS),
            ),
        )
        // 每条路径最多一次: 双失败后不再回切
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.HTTP, 503),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT, SourcePath.HLS),
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT, SourcePath.HLS),
            ),
        )
        // HLS 明确不可用 / 旧端探测 404 时原画失败不回退
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.AUTO,
                HlsAvailability.Unavailable("ffmpeg-missing"),
                setOf(SourcePath.DIRECT),
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.AUTO,
                HlsAvailability.Unavailable("legacy-hls-404"),
                setOf(SourcePath.DIRECT),
            ),
        )
        // 强制模式永不自动切换
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.DIRECT,
                hls,
                setOf(SourcePath.DIRECT),
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.HTTP, 503),
                PlaybackPreference.TRANSCODE,
                hls,
                setOf(SourcePath.HLS),
            ),
        )
    }

    @Test
    fun probeFailureClassifiesHttpStatusWithoutLeakingUrlOrToken() {
        // 探测连不上 -> 网络错误 (不切源)
        assertEquals(PlaybackFailure(FailureKind.NETWORK), PlaybackSourceLogic.classifyProbeFailure(null))
        // 2xx/3xx: 服务器能返回字节但 libVLC 仍失败 -> 解码/解析错误 (自动模式可回退 HLS)
        assertEquals(PlaybackFailure(FailureKind.DECODE), PlaybackSourceLogic.classifyProbeFailure(200))
        assertEquals(PlaybackFailure(FailureKind.DECODE), PlaybackSourceLogic.classifyProbeFailure(206))
        // >=400: 按状态码给可读 HTTP 错误
        assertEquals(PlaybackFailure(FailureKind.HTTP, 404), PlaybackSourceLogic.classifyProbeFailure(404))
        assertEquals(PlaybackFailure(FailureKind.HTTP, 503), PlaybackSourceLogic.classifyProbeFailure(503))
        assertEquals(PlaybackFailure(FailureKind.HTTP, 400), PlaybackSourceLogic.classifyProbeFailure(400))
        // 其它非预期状态 -> 未知错误 (不自动切换)
        assertEquals(PlaybackFailure(FailureKind.OTHER), PlaybackSourceLogic.classifyProbeFailure(0))
    }

    @Test
    fun qualityPillAndPathsShowActualPathAndForceVsAuto() {
        assertEquals("原画直连", PlaybackSourceLogic.sourceLabel(SourcePath.DIRECT))
        assertEquals("HLS 分段转码", PlaybackSourceLogic.sourceLabel(SourcePath.HLS))
        assertEquals("/video/9", PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.DIRECT))
        assertEquals("/hls/9/index.m3u8", PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.HLS))
        assertEquals(
            "/hls/9/index.m3u8?start=12.500&session=abc_123",
            PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.HLS, 12.5, "abc_123"),
        )

        assertEquals("自动 · 原画直连", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, SourcePath.DIRECT))
        assertEquals("自动 · HLS 分段转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, SourcePath.HLS))
        assertEquals("原画直连", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.DIRECT, SourcePath.DIRECT))
        assertEquals("HLS 分段转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.TRANSCODE, SourcePath.HLS))
        assertEquals("自动（推荐）", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, null))
    }

    @Test
    fun failureMessagesUseActualCauseNotAlwaysMissingFfmpeg() {
        val hls404 = PlaybackSourceLogic.describeFailure(SourcePath.HLS, PlaybackFailure(FailureKind.HTTP, 404))
        assertTrue(hls404.contains("404"))
        assertTrue(hls404.contains("HLS"))
        assertFalse(hls404.contains("缺少 ffmpeg"))
        val hls503 = PlaybackSourceLogic.describeFailure(SourcePath.HLS, PlaybackFailure(FailureKind.HTTP, 503))
        assertTrue(hls503.contains("503"))
        assertTrue(hls503.contains("ffmpeg/ffprobe"))
        val direct404 = PlaybackSourceLogic.describeFailure(SourcePath.DIRECT, PlaybackFailure(FailureKind.HTTP, 404))
        assertTrue(direct404.contains("原文件"))
        assertTrue(direct404.contains("404"))
        val network = PlaybackSourceLogic.describeFailure(SourcePath.DIRECT, PlaybackFailure(FailureKind.NETWORK))
        assertTrue(network.contains("网络"))
        val decode = PlaybackSourceLogic.describeFailure(SourcePath.DIRECT, PlaybackFailure(FailureKind.DECODE))
        assertTrue(decode.contains("libVLC"))
        assertTrue(decode.contains("无法解码"))
        val parse = PlaybackSourceLogic.describeFailure(SourcePath.DIRECT, PlaybackFailure(FailureKind.PARSE))
        assertTrue(parse.contains("libVLC"))
        assertTrue(parse.contains("无法解析"))
        val hlsDecode = PlaybackSourceLogic.describeFailure(SourcePath.HLS, PlaybackFailure(FailureKind.DECODE))
        assertTrue(hlsDecode.contains("libVLC"))
        assertTrue(hlsDecode.contains("H.264/AAC"))
        val combined = PlaybackSourceLogic.combineFailureMessages(
            listOf(SourcePath.DIRECT, SourcePath.HLS),
            mapOf(
                SourcePath.DIRECT to decode,
                SourcePath.HLS to hls503,
            ),
        )
        assertTrue(combined.contains("原画直连失败"))
        assertTrue(combined.contains("HLS 分段转码失败"))
        assertTrue(combined.contains("libVLC 无法解码"))
        assertTrue(combined.contains("503"))
        // 错误文案不包含 URL/token/路径
        val all = listOf(hls404, hls503, direct404, network, decode, parse, hlsDecode, combined).joinToString(" ")
        assertFalse(all.contains("http://"))
        assertFalse(all.contains("token"))
        assertFalse(all.contains("/video/"))
        assertFalse(all.contains("/hls/"))
    }

    @Test
    fun legacyHlsProbeCacheAndHlsPathCarryNoToken() {
        val file = mediaFile(id = 7, hls = null)
        HlsAvailabilityCache.clear()
        assertNull(HlsAvailabilityCache.get("http://host:48620", file))
        HlsAvailabilityCache.put("http://host:48620", file, HlsAvailability.Unavailable("legacy-hls-404"))
        assertEquals(
            HlsAvailability.Unavailable("legacy-hls-404"),
            HlsAvailabilityCache.get("http://host:48620", file),
        )
        // key 含 baseUrl/fileId/size, 不含 token
        assertNull(HlsAvailabilityCache.get("http://other:48620", file))
        HlsAvailabilityCache.clear()

        val path = PlaybackSourceLogic.playbackPath(file, SourcePath.HLS, 0.0, "bad session")
        assertEquals("/hls/7/index.m3u8", path)
        assertFalse(path.contains("token"))
        assertEquals("/video/7", PlaybackSourceLogic.playbackPath(file, SourcePath.DIRECT, 12.5, "abc"))
    }
}
