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
            SourceDecision.Play(SourcePath.PROGRESSIVE),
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
            SourceDecision.Play(SourcePath.PROGRESSIVE),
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
        // 旧端字段 + 无新编码字段: !directPlay && transcode 需要转码；0.6.72+ 已有 /transcode -> 流式转码
        assertEquals(
            SourceDecision.Play(SourcePath.PROGRESSIVE),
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
        // ffmpeg 缺失: 流式转码与 HLS 都不可用, 强制兼容转码禁用并说明原因
        val file = mediaFile(media = hevcMain10(), hls = false, hlsReason = "ffmpeg-missing")
        val main8 = hevcDevice(profiles = setOf("main"), bitDepths = setOf(8))
        val hls = PlaybackSourceLogic.resolveHlsAvailability(file, okCaps)
        assertTrue(hls is HlsAvailability.Unavailable)
        val progressive = PlaybackSourceLogic.resolveProgressiveAvailability(file, okCaps, hls)
        assertEquals(ProgressiveAvailability.Unavailable("ffmpeg-missing"), progressive)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.DIRECT, main8, hls, progressive),
        )
        val unavailable = PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.TRANSCODE, main8, hls, progressive)
        assertTrue(unavailable is SourceDecision.Unavailable)
        assertEquals("ffmpeg-missing", (unavailable as SourceDecision.Unavailable).reasonCode)

        val options = PlaybackSourceLogic.qualityOptions(PlaybackPreference.AUTO, file, main8, hls, okCaps, progressive)
        assertEquals(3, options.size)
        assertEquals("自动（推荐）", options[0].label)
        assertTrue(options[0].enabled)
        assertEquals("原画直连", options[1].label)
        assertTrue(options[1].enabled)
        assertTrue(options[1].description.contains("设备可能无法解码"))
        assertEquals("兼容转码", options[2].label)
        assertFalse(options[2].enabled)
        assertTrue(options[2].unavailableReason!!.contains("ffmpeg"))

        // 只有 ffprobe 缺失: /transcode 只依赖 ffmpeg, 流式转码仍可用; 强制兼容转码走流式
        val noProbe = mediaFile(media = hevcMain10(), hls = false, hlsReason = "ffprobe-missing")
        val noProbeHls = PlaybackSourceLogic.resolveHlsAvailability(noProbe, okCaps)
        assertTrue(noProbeHls is HlsAvailability.Unavailable)
        val noProbeProgressive = PlaybackSourceLogic.resolveProgressiveAvailability(noProbe, okCaps, noProbeHls)
        assertEquals(ProgressiveAvailability.Available, noProbeProgressive)
        assertEquals(
            SourceDecision.Play(SourcePath.PROGRESSIVE),
            PlaybackSourceLogic.chooseInitialPath(noProbe, PlaybackPreference.TRANSCODE, main8, noProbeHls, noProbeProgressive),
        )
        val noProbeOptions = PlaybackSourceLogic.qualityOptions(PlaybackPreference.TRANSCODE, noProbe, main8, noProbeHls, okCaps, noProbeProgressive)
        assertTrue(noProbeOptions[2].enabled)
        assertTrue(noProbeOptions[2].description.contains("流式转码"))

        // 旧端字段缺失: 0.6.72+ 支持 /transcode -> 兼容转码可尝试流式, 文案说明旧端
        val legacy = mediaFile(directPlay = false, transcode = true, media = null, hls = null)
        val legacyHls = PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps)
        val legacyProgressive = PlaybackSourceLogic.resolveProgressiveAvailability(legacy, oldCaps, legacyHls)
        assertEquals(ProgressiveAvailability.Available, legacyProgressive)
        val legacyOptions = PlaybackSourceLogic.qualityOptions(
            PlaybackPreference.AUTO,
            legacy,
            hevcDevice(),
            legacyHls,
            oldCaps,
            legacyProgressive,
        )
        assertTrue(legacyOptions[2].enabled)
        assertTrue(legacyOptions[2].description.contains("流式转码"))
        assertEquals(
            SourceDecision.Play(SourcePath.PROGRESSIVE),
            PlaybackSourceLogic.chooseInitialPath(legacy, PlaybackPreference.TRANSCODE, hevcDevice(), legacyHls, legacyProgressive),
        )

        // 若明确只有 HLS 可尝试 (progressive 不可用, HLS LegacyUnknown): 兼容转码回退 HLS 分段
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(
                legacy,
                PlaybackPreference.TRANSCODE,
                hevcDevice(),
                HlsAvailability.LegacyUnknown,
                ProgressiveAvailability.Unavailable("legacy-transcode-unknown"),
            ),
        )
        val legacyHlsOptions = PlaybackSourceLogic.qualityOptions(
            PlaybackPreference.AUTO,
            legacy,
            hevcDevice(),
            HlsAvailability.LegacyUnknown,
            oldCaps,
            ProgressiveAvailability.Unavailable("legacy-transcode-unknown"),
        )
        assertTrue(legacyHlsOptions[2].enabled)
        assertTrue(legacyHlsOptions[2].description.contains("旧版电脑端未声明"))
    }

    @Test
    fun qualityPillAndPathsShowActualPathAndForceVsAuto() {
        assertEquals("原画直连", PlaybackSourceLogic.sourceLabel(SourcePath.DIRECT))
        assertEquals("流式转码", PlaybackSourceLogic.sourceLabel(SourcePath.PROGRESSIVE))
        assertEquals("HLS 分段转码", PlaybackSourceLogic.sourceLabel(SourcePath.HLS))
        assertEquals("/video/9", PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.DIRECT))
        assertEquals("/hls/9/index.m3u8", PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.HLS))
        assertEquals("/transcode/9?start=0.000", PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.PROGRESSIVE))
        assertEquals(
            "/transcode/9?start=12.500&session=abc_123",
            PlaybackSourceLogic.playbackPath(mediaFile(id = 9), SourcePath.PROGRESSIVE, 12.5, "abc_123"),
        )

        assertEquals("自动 · 原画直连", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, SourcePath.DIRECT))
        assertEquals("自动 · 流式转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, SourcePath.PROGRESSIVE))
        assertEquals("自动 · HLS 分段转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.AUTO, SourcePath.HLS))
        assertEquals("原画直连", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.DIRECT, SourcePath.DIRECT))
        assertEquals("流式转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.TRANSCODE, SourcePath.PROGRESSIVE))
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
        assertTrue(decode.contains("设备无法解码"))
        val combined = PlaybackSourceLogic.combineFailureMessages(
            listOf(SourcePath.DIRECT, SourcePath.HLS),
            mapOf(
                SourcePath.DIRECT to decode,
                SourcePath.HLS to hls503,
            ),
        )
        assertTrue(combined.contains("原画直连失败"))
        assertTrue(combined.contains("HLS 分段转码失败"))
        assertTrue(combined.contains("设备无法解码"))
        assertTrue(combined.contains("503"))
        val prog503 = PlaybackSourceLogic.describeFailure(SourcePath.PROGRESSIVE, PlaybackFailure(FailureKind.HTTP, 503))
        assertTrue(prog503.contains("流式转码"))
        assertTrue(prog503.contains("503"))
        val prog404 = PlaybackSourceLogic.describeFailure(SourcePath.PROGRESSIVE, PlaybackFailure(FailureKind.HTTP, 404))
        assertTrue(prog404.contains("404"))
        assertTrue(prog404.contains("/transcode"))
        val progParse = PlaybackSourceLogic.describeFailure(SourcePath.PROGRESSIVE, PlaybackFailure(FailureKind.PARSE))
        assertTrue(progParse.contains("fMP4"))
    }

    @Test
    fun progressiveFallbackIsBoundedAndPrefersStreamingBeforeHls() {
        val hls = HlsAvailability.Available
        val prog = ProgressiveAvailability.Available

        // 原画解码失败 -> 优先流式转码
        assertEquals(
            SourcePath.PROGRESSIVE,
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT),
                prog,
            ),
        )
        // 流式转码失败 -> 先 HLS；再失败 -> 自动模式兜底原画；每条路径最多一次
        assertEquals(
            SourcePath.HLS,
            PlaybackSourceLogic.decideFallback(
                SourcePath.PROGRESSIVE,
                PlaybackFailure(FailureKind.HTTP, 503),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.PROGRESSIVE),
                prog,
            ),
        )
        assertEquals(
            SourcePath.DIRECT,
            PlaybackSourceLogic.decideFallback(
                SourcePath.PROGRESSIVE,
                PlaybackFailure(FailureKind.PARSE),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.PROGRESSIVE, SourcePath.HLS),
                prog,
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.HTTP, 503),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.DIRECT, SourcePath.PROGRESSIVE, SourcePath.HLS),
                prog,
            ),
        )
        // 流式转码不可用: HLS 直接兜底原画, 不会循环
        assertEquals(
            SourcePath.DIRECT,
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.HTTP, 404),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.HLS),
                ProgressiveAvailability.Unavailable("legacy-transcode-unknown"),
            ),
        )
        // 手动「兼容转码」: 流式失败可回退 HLS (同类服务端转码), HLS 不再回退原画
        assertEquals(
            SourcePath.HLS,
            PlaybackSourceLogic.decideFallback(
                SourcePath.PROGRESSIVE,
                PlaybackFailure(FailureKind.HTTP, 503),
                PlaybackPreference.TRANSCODE,
                hls,
                setOf(SourcePath.PROGRESSIVE),
                prog,
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.HTTP, 503),
                PlaybackPreference.TRANSCODE,
                hls,
                setOf(SourcePath.PROGRESSIVE, SourcePath.HLS),
                prog,
            ),
        )
        // 网络错误/未知错误不切换
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.PROGRESSIVE,
                PlaybackFailure(FailureKind.NETWORK),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.PROGRESSIVE),
                prog,
            ),
        )
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.PROGRESSIVE,
                PlaybackFailure(FailureKind.OTHER),
                PlaybackPreference.AUTO,
                hls,
                setOf(SourcePath.PROGRESSIVE),
                prog,
            ),
        )
        // 强制原画永不切换
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.DIRECT,
                PlaybackFailure(FailureKind.DECODE),
                PlaybackPreference.DIRECT,
                hls,
                setOf(SourcePath.DIRECT),
                prog,
            ),
        )
    }

    @Test
    fun debugOnlyForcedHlsOptionIsHiddenInReleaseAndRejectedUnlessDebugBuild() {
        val file = mediaFile(directPlay = false, transcode = true, media = hevcMain10(), hls = true)
        val main8 = hevcDevice(profiles = setOf("main"), bitDepths = setOf(8))
        val hls = PlaybackSourceLogic.resolveHlsAvailability(file, okCaps)
        val progressive = PlaybackSourceLogic.resolveProgressiveAvailability(file, okCaps, hls)
        assertEquals(HlsAvailability.Available, hls)
        assertEquals(ProgressiveAvailability.Available, progressive)

        // release/默认: 质量面板仍只有 3 项, 强制 HLS 选项不出现且选择被拒绝
        val releaseOptions = PlaybackSourceLogic.qualityOptions(
            PlaybackPreference.AUTO, file, main8, hls, okCaps, progressive,
        )
        assertEquals(3, releaseOptions.size)
        assertTrue(releaseOptions.none { it.preference == PlaybackPreference.HLS })
        val rejected = PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.HLS, main8, hls, progressive)
        assertTrue(rejected is SourceDecision.Unavailable)
        assertEquals("debug-only", (rejected as SourceDecision.Unavailable).reasonCode)

        // DEBUG 构建: 多出第 4 项「强制 HLS 2s（调试）」, 强制走现有 /hls 2s 路径
        val debugOptions = PlaybackSourceLogic.qualityOptions(
            PlaybackPreference.AUTO, file, main8, hls, okCaps, progressive, debugHlsEnabled = true,
        )
        assertEquals(4, debugOptions.size)
        val hlsOption = debugOptions.last()
        assertEquals(PlaybackPreference.HLS, hlsOption.preference)
        assertEquals("强制 HLS 2s（调试）", hlsOption.label)
        assertTrue(hlsOption.enabled)
        assertTrue(hlsOption.description.contains("DEBUG"))
        assertTrue(hlsOption.description.contains("/hls"))
        assertTrue(hlsOption.description.contains("2 秒"))
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(file, PlaybackPreference.HLS, main8, hls, progressive, debugHlsEnabled = true),
        )
        assertEquals(
            "/hls/7/index.m3u8?start=12.500&session=abc_123",
            PlaybackSourceLogic.playbackPath(file, SourcePath.HLS, 12.5, "abc_123"),
        )
        assertEquals("HLS 分段转码", PlaybackSourceLogic.qualityPillLabel(PlaybackPreference.HLS, SourcePath.HLS))

        // ffprobe 缺失: 调试 HLS 选项仍显示但禁用并说明原因; 强制选择被拒
        val noProbe = mediaFile(media = hevcMain10(), hls = false, hlsReason = "ffprobe-missing")
        val noProbeHls = PlaybackSourceLogic.resolveHlsAvailability(noProbe, okCaps)
        val noProbeProgressive = PlaybackSourceLogic.resolveProgressiveAvailability(noProbe, okCaps, noProbeHls)
        val noProbeHlsOption = PlaybackSourceLogic.qualityOptions(
            PlaybackPreference.AUTO, noProbe, main8, noProbeHls, okCaps, noProbeProgressive, debugHlsEnabled = true,
        ).first { it.preference == PlaybackPreference.HLS }
        assertFalse(noProbeHlsOption.enabled)
        assertTrue(noProbeHlsOption.unavailableReason!!.contains("ffprobe"))
        val noProbeDecision = PlaybackSourceLogic.chooseInitialPath(
            noProbe, PlaybackPreference.HLS, main8, noProbeHls, noProbeProgressive, debugHlsEnabled = true,
        )
        assertEquals("ffprobe-missing", (noProbeDecision as SourceDecision.Unavailable).reasonCode)

        // 旧端 HLS LegacyUnknown: 调试选项可尝试, 文案说明旧版未声明
        val legacy = mediaFile(directPlay = false, transcode = true, media = null, hls = null)
        val legacyHls = PlaybackSourceLogic.resolveHlsAvailability(legacy, oldCaps)
        val legacyProgressive = PlaybackSourceLogic.resolveProgressiveAvailability(legacy, oldCaps, legacyHls)
        val legacyHlsOption = PlaybackSourceLogic.qualityOptions(
            PlaybackPreference.AUTO, legacy, hevcDevice(), legacyHls, oldCaps, legacyProgressive, debugHlsEnabled = true,
        ).first { it.preference == PlaybackPreference.HLS }
        assertTrue(legacyHlsOption.enabled)
        assertTrue(legacyHlsOption.description.contains("旧版电脑端未声明"))
        assertEquals(
            SourceDecision.Play(SourcePath.HLS),
            PlaybackSourceLogic.chooseInitialPath(
                legacy, PlaybackPreference.HLS, hevcDevice(), legacyHls, legacyProgressive, debugHlsEnabled = true,
            ),
        )

        // 强制 HLS 失败不自动切流式转码/原画
        assertNull(
            PlaybackSourceLogic.decideFallback(
                SourcePath.HLS,
                PlaybackFailure(FailureKind.HTTP, 503),
                PlaybackPreference.HLS,
                hls,
                setOf(SourcePath.HLS),
                progressive,
            ),
        )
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
