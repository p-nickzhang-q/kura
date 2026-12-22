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

    private fun hevcMain10(
        width: Int = 1920,
        height: Int = 1080,
        audio: String? = "aac",
        profile: String = "Main 10",
        pixFmt: String = "yuv420p10le",
    ): MediaInfo = MediaInfo(
        videoCodec = "hevc",
        pixFmt = pixFmt,
        width = width,
        height = height,
        audioCodec = audio,
        profile = profile,
        level = 153,
        audioProfile = "LC",
    )

    private fun profile(
        video: List<VideoDecoderCapability>,
        audio: Set<String> = setOf("aac", "mp3"),
        containers: Set<String> = setOf("mp4", "mkv", "ts"),
        probed: Boolean = true,
    ): DeviceDecodeProfile = DeviceDecodeProfile(
        probed = probed,
        video = video,
        audioCodecs = audio,
        containers = containers,
    )

    private fun hevcDevice(
        profiles: Set<String> = setOf("main", "main10"),
        bitDepths: Set<Int> = setOf(8, 10),
        maxWidth: Int = 3840,
        maxHeight: Int = 2160,
        audio: Set<String> = setOf("aac", "mp3", "ac3"),
        probed: Boolean = true,
    ): DeviceDecodeProfile = profile(
        video = listOf(
            VideoDecoderCapability(
                codec = "hevc",
                profiles = profiles,
                bitDepths = bitDepths,
                maxWidth = maxWidth,
                maxHeight = maxHeight,
            ),
            VideoDecoderCapability(codec = "h264", profiles = setOf("high", "main", "baseline"), bitDepths = setOf(8), maxWidth = 3840, maxHeight = 2160),
        ),
        audio = audio,
        probed = probed,
    )

    private val okCaps = ServerCapabilities(ffmpeg = true, ffprobe = true, transcode = true, duration = true, hls = true)
    private val oldCaps = ServerCapabilities(ffmpeg = true, ffprobe = true, transcode = true, duration = true, hls = null)

    @Test
    fun hlsAvailabilityDistinguishesNewExplicitAndLegacyMissingFields() {
        // 新端明确可用/不可用及具体原因
        assertEquals(
            HlsAvailability.Available,
            PlaybackSourceLogic.resolveHlsAvailability(mediaFile(hls = true), okCaps),
        )
        val missingProbe = PlaybackSourceLogic.resolveHlsAvailability(
            mediaFile(hls = false, hlsReason = "ffprobe-missing"),
            okCaps,
        )
        assertEquals(HlsAvailability.Unavailable("ffprobe-missing"), missingProbe)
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
    fun deviceDecodeChecksHevcMain10ProfileBitDepthAndSizeNotExtensionOrBrowserFlag() {
        // 浏览器 directPlay=false 的 HEVC Main10, 但设备真支持 -> 兼容原画
        val file = mediaFile(directPlay = false, transcode = true, media = hevcMain10(), hls = true)
        val support = profile(
            video = listOf(
                VideoDecoderCapability("hevc", setOf("main", "main10"), setOf(8, 10), 3840, 2160),
            ),
            audio = setOf("aac"),
        )
        assertEquals(
            DirectCompatibility.Compatible,
            PlaybackSourceLogic.evaluateDirectCompatibility(file.media, file.name, support),
        )
        val decision = PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.AUTO, support, HlsAvailability.Available)
        assertEquals(SourceDecision.Play(SourcePath.DIRECT), decision)

        // 设备只有 HEVC Main (8-bit): 10-bit 需要转码
        val main8 = profile(
            video = listOf(VideoDecoderCapability("hevc", setOf("main"), setOf(8), 3840, 2160)),
            audio = setOf("aac"),
        )
        val incompat = PlaybackSourceLogic.evaluateDirectCompatibility(file.media, file.name, main8)
        assertTrue(incompat is DirectCompatibility.Incompatible)
        assertTrue((incompat as DirectCompatibility.Incompatible).reason.contains("10-bit"))
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.AUTO, main8, HlsAvailability.Available),
        )

        // 支持 Main10 但最大 1080p: 4K 超出尺寸
        val small = hevcDevice(maxWidth = 1920, maxHeight = 1080)
        val fourK = file.copy(media = hevcMain10(width = 3840, height = 2160))
        val sizeIncompat = PlaybackSourceLogic.evaluateDirectCompatibility(fourK.media, fourK.name, small)
        assertTrue(sizeIncompat is DirectCompatibility.Incompatible)
        assertTrue((sizeIncompat as DirectCompatibility.Incompatible).reason.contains("3840×2160"))

        // 音频 AC3 设备没有 -> 原画不能直连
        val ac3 = file.copy(media = hevcMain10(audio = "ac3"))
        val noAc3 = hevcDevice(audio = setOf("aac"))
        val audioIncompat = PlaybackSourceLogic.evaluateDirectCompatibility(ac3.media, ac3.name, noAc3)
        assertTrue(audioIncompat is DirectCompatibility.Incompatible)
        assertTrue((audioIncompat as DirectCompatibility.Incompatible).reason.contains("AC-3"))

        // 容器不只看后缀: 设备不支持 rmvb 容器
        val rmvb = mediaFile(name = "ABC-001.rmvb", media = MediaInfo(videoCodec = "rv40", audioCodec = "aac"))
        val containerIncompat = PlaybackSourceLogic.evaluateDirectCompatibility(rmvb.media, rmvb.name, hevcDevice())
        assertTrue(containerIncompat is DirectCompatibility.Incompatible)
        assertTrue((containerIncompat as DirectCompatibility.Incompatible).reason.contains("容器"))

        // H.264 8-bit MP4 用设备真实能力判断 (不再套浏览器 directPlay)
        val h264 = mediaFile(
            name = "ABC-002.mp4",
            directPlay = false,
            transcode = true,
            media = MediaInfo(videoCodec = "h264", pixFmt = "yuv420p", width = 1920, height = 1080, profile = "High", audioCodec = "aac"),
            hls = true,
        )
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(h264, PlaybackPreference.AUTO, hevcDevice(), HlsAvailability.Available),
        )
    }

    @Test
    fun seekLabelAndUnknownCapabilitiesFallBackToDirectFirstAndAllowOriginalWithoutTranscode() {
        val media = mediaFile(media = hevcMain10(), hls = true)
        // 设备探测失败/未知: 不阻塞, 先尝试原画, 解码失败再回退 HLS
        val unknown = DeviceDecodeProfile.UNKNOWN
        val unknownCompat = PlaybackSourceLogic.evaluateDirectCompatibility(media.media, media.name, unknown)
        assertEquals(DirectCompatibility.Unknown, unknownCompat)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(media, PlaybackPreference.AUTO, unknown, HlsAvailability.Available),
        )
        // 设备探测成功但没有任何视频解码器: 明确不能解码 -> HLS
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(media, PlaybackPreference.AUTO, profile(emptyList()), HlsAvailability.Available),
        )

        // 没有转码 (显式不可用) 时, 设备明确不能解码也仍尝试原文件
        val oldFile = mediaFile(directPlay = false, transcode = true, media = hevcMain10(), hls = false, hlsReason = "ffmpeg-missing")
        val main8 = hevcDevice(profiles = setOf("main"), bitDepths = setOf(8))
        val hls = PlaybackSourceLogic.resolveHlsAvailability(oldFile, okCaps)
        assertTrue(hls is HlsAvailability.Unavailable)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(oldFile, PlaybackPreference.AUTO, main8, hls),
        )
    }

    @Test
    fun oldServerMissingFieldsKeepsLegacyCompatibility() {
        val oldNonDirect = mediaFile(directPlay = false, transcode = true, media = null, hls = null)
        val legacyHls = PlaybackSourceLogic.resolveHlsAvailability(oldNonDirect, oldCaps)
        assertEquals(HlsAvailability.LegacyUnknown, legacyHls)
        // 旧端字段 + 无新编码字段: 沿用 !directPlay && transcode -> 先试 HLS (0.6.75/.76)
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(oldNonDirect, PlaybackPreference.AUTO, hevcDevice(), legacyHls),
        )
        // 旧端 directPlay=true -> 原画直连
        val oldDirect = mediaFile(directPlay = true, transcode = false, media = null, hls = null)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(
                oldDirect,
                PlaybackPreference.AUTO,
                hevcDevice(),
                PlaybackSourceLogic.resolveHlsAvailability(oldDirect, oldCaps),
            ),
        )
        // 旧端没 ffmpeg (transcode=false) 且非直连 -> HLS 不可用但自动仍尝试原画
        val noTranscode = mediaFile(directPlay = false, transcode = false, media = null, hls = null)
        val noHls = PlaybackSourceLogic.resolveHlsAvailability(noTranscode, oldCaps.copy(ffmpeg = false, transcode = false))
        assertTrue(noHls is HlsAvailability.Unavailable)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(noTranscode, PlaybackPreference.AUTO, hevcDevice(), noHls),
        )
    }

    @Test
    fun autoFallbackRulesAndSingleAttemptPerPathPreventLoops() {
        val hls = HlsAvailability.Available
        // 原画解码/解析失败 -> HLS
        assertEquals(
            SourcePath.HLS,
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT),
            ),
        )
        assertEquals(
            SourcePath.HLS,
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.PARSE),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT),
            ),
        )
        // 原画 HTTP/网络失败不切 (404 文件缺失/断网两条路径都一样)
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.HTTP, 404),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT),
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.NETWORK),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT),
            ),
        )
        // HLS 404/503/解析失败 -> 原画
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
        // HLS 明确不可用 / 旧端缓存 404 时? LegacyUnknown 允许先试, 但一旦 Unavailable 就不选
        assertEquals(
            SourcePath.DIRECT,
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.HTTP, 404),
                PlaybackPreference.AUTO,
                HlsAvailability.Unavailable("legacy-hls-404"),
                setOf(SourcePath.HLS),
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.AUTO,
                HlsAvailability.Unavailable("ffmpeg-missing"),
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
    fun manualPreferenceForcesPathAndExplainsUnavailableReasons() {
        val file = mediaFile(media = hevcMain10(), hls = false, hlsReason = "ffprobe-missing")
        val main8 = hevcDevice(profiles = setOf("main"), bitDepths = setOf(8))
        val hls = PlaybackSourceLogic.resolveHlsAvailability(file, okCaps)
        assertTrue(hls is HlsAvailability.Unavailable)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.DIRECT, main8, hls),
        )
        val unavailable = PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.TRANSCODE, main8, hls)
        assertTrue(unavailable is SourceDecision.Unavailable)
        assertEquals("ffprobe-missing", (unavailable as SourceDecision.Unavailable).reasonCode)

        val options = PlaybackSourceLogic.qualityOptions(PlaybackPreference.AUTO, file, main8, hls, okCaps)
        assertEquals(3, options.size)
        assertEquals("自动（推荐）", options[0].label)
        assertTrue(options[0].enabled)
        assertEquals("原画直连", options[1].label)
        assertTrue(options[1].enabled)
        assertTrue(options[1].description.contains("设备可能无法解码"))
        assertEquals("兼容转码", options[2].label)
        assertFalse(options[2].enabled)
        assertTrue(options[2].unavailableReason!!.contains("ffprobe"))

        // 旧端字段缺失: 兼容转码可尝试, 但文案明确是旧端未声明
        val legacy = mediaFile(directPlay = false, transcode = true, media = null, hls = null)
        val legacyOptions = PlaybackSourceLogic.qualityOptions(
            PlaybackPreference.AUTO,
            legacy,
            hevcDevice(),
            HlsAvailability.LegacyUnknown,
            oldCaps,
        )
        assertTrue(legacyOptions[2].enabled)
        assertTrue(legacyOptions[2].description.contains("旧版电脑端未声明"))
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(legacy, PlaybackPreference.TRANSCODE, hevcDevice(), HlsAvailability.LegacyUnknown),
        )
    }

    @Test
    fun qualityPillAndPathsShowActualPathAndForceVsAuto() {
        assertEquals("原画直连", PlaybackSourceLogic.sourceLabel(SourcePath.DIRECT))
        assertEquals("兼容转码", PlaybackSourceLogic.sourceLabel(SourcePath.HLS))
        assertEquals("/video/9", PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.DIRECT))
        assertEquals("/hls/9/index.m3u8", PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.HLS))

        assertEquals("自动 · 原画直连", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, SourcePath.DIRECT))
        assertEquals("自动 · 兼容转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, SourcePath.HLS))
        assertEquals("原画直连", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.DIRECT, SourcePath.DIRECT))
        assertEquals("兼容转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.TRANSCODE, SourcePath.HLS))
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
        assertTrue(decode.contains("设备无法解码"))
        val combined = PlaybackSourceLogic.combineFailureMessages(
            listOf(SourcePath.DIRECT, SourcePath.HLS),
            mapOf(
                SourcePath.DIRECT to decode,
                SourcePath.HLS to hls503,
            ),
        )
        assertTrue(combined.contains("原画直连失败"))
        assertTrue(combined.contains("兼容转码失败"))
        assertTrue(combined.contains("设备无法解码"))
        assertTrue(combined.contains("503"))
    }

    @Test
    fun switchPositionKeepsResumeTargetBeforeReadyAndClampsAfterReady() {
        // 续播尚未 READY 就失败: 保留请求起点 120s, 不被播放器 0 冲掉
        assertEquals(
            120.0,
            PlaybackSourceLogic.switchPosition(
                readyForProgress = false,
                playerPositionSec = 0.0,
                currentPositionSec = 120.0,
                durationSec = 600.0,
            ),
            0.0,
        )
        // READY 后按实际播放位置保留
        assertEquals(
            180.5,
            PlaybackSourceLogic.switchPosition(
                readyForProgress = true,
                playerPositionSec = 180.5,
                currentPositionSec = 120.0,
                durationSec = 600.0,
            ),
            0.0,
        )
        // 超界钳制; 无时长只保证非负
        assertEquals(
            600.0,
            PlaybackSourceLogic.switchPosition(true, 900.0, 0.0, 600.0),
            0.0,
        )
        assertEquals(
            0.0,
            PlaybackSourceLogic.switchPosition(false, null, -5.0, 0.0),
            0.0,
        )
        // 原播放/暂停意图由 controller 的 playIntent 保留 (见 PlayerController)
    }
}
