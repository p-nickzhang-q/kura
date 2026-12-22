package com.kura.remote.logic

import com.kura.remote.data.MediaFile
import com.kura.remote.data.MediaInfo
import com.kura.remote.data.PlaybackProgress
import com.kura.remote.data.ServerCapabilities
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgressivePlaybackTest {

    private fun mediaFile(
        id: Int = 7,
        name: String = "SNOS-503.mp4",
        directPlay: Boolean = false,
        transcode: Boolean = true,
        hls: Boolean? = false,
        hlsReason: String? = null,
        media: MediaInfo? = MediaInfo(videoCodec = "hevc", profile = "Main 10", pixFmt = "yuv420p10le", width = 1920, height = 1080, audioCodec = "aac"),
        durationSec: Double? = 600.0,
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
        durationSec = durationSec,
        progress = progress,
        media = media,
        hls = hls,
        hlsReason = hlsReason,
    )

    @Test
    fun streamPathAlwaysCarriesAbsoluteStartAndOptionalSafeSession() {
        assertEquals("/transcode/7?start=0.000", ProgressivePlayback.streamPath(7, 0.0))
        assertEquals("/transcode/7?start=12.500", ProgressivePlayback.streamPath(7, 12.5))
        assertEquals("/transcode/7?start=12.500", ProgressivePlayback.streamPath(7, 12.5, "bad session"))
        assertEquals("/transcode/7?start=0.000&session=abc_123", ProgressivePlayback.streamPath(7, -5.0, "abc_123"))
        assertEquals("/transcode/7?start=0.000&session=abc-123", ProgressivePlayback.streamPath(7, Double.NaN, "abc-123"))
        assertFalse(ProgressivePlayback.streamPath(7, 0.0, "x".repeat(65)).contains("session="))
        assertEquals(
            "/transcode/7?start=12.500&session=abc_123",
            PlaybackSourceLogic.playbackPath(mediaFile(id = 7), SourcePath.PROGRESSIVE, 12.5, "abc_123"),
        )
        // 拼 token 时用 & 而不是 ?
        assertEquals(
            "http://192.168.1.2:48620/transcode/7?start=12.500&token=tok_1",
            authUrl("http://192.168.1.2:48620", "tok_1", "/transcode/7?start=12.500"),
        )
    }

    @Test
    fun normalizeStartClampsToRealDurationAndMillisecondPrecision() {
        assertEquals(0.0, ProgressivePlayback.normalizeStart(-1.0, 600.0), 0.0)
        assertEquals(0.0, ProgressivePlayback.normalizeStart(Double.NaN, 600.0), 0.0)
        assertEquals(0.0, ProgressivePlayback.normalizeStart(0.0, 0.0), 0.0)
        assertEquals(12.346, ProgressivePlayback.normalizeStart(12.3456, 600.0), 0.0)
        assertEquals(599.9, ProgressivePlayback.normalizeStart(700.0, 600.0), 0.0)
        // 时长未知: 不按 0 处理, 只保证非负
        assertEquals(75.125, ProgressivePlayback.normalizeStart(75.1254, 0.0), 0.0)
    }

    @Test
    fun offsetMappingProducesAbsolutePositionAndBufferedEnd() {
        // offset=120 表示流从绝对 120s 开始; 播放器相对位置 5s -> 绝对 125s
        assertEquals(125.0, ProgressivePlayback.toAbsolute(120.0, 5.0, 600.0), 0.0)
        assertEquals(120.0, ProgressivePlayback.toAbsolute(120.0, 0.0, 600.0), 0.0)
        assertEquals(600.0, ProgressivePlayback.toAbsolute(120.0, 900.0, 600.0), 0.0)
        assertEquals(120.0, ProgressivePlayback.toAbsolute(120.0, -3.0, 600.0), 0.0)
        assertEquals(5.0, ProgressivePlayback.toRelative(120.0, 125.0, 600.0), 0.0)
        assertEquals(0.0, ProgressivePlayback.toRelative(120.0, 30.0, 600.0), 0.0)

        // 缓冲前沿也是绝对秒: offset + relativeBuffered；尚未有缓冲时就是 offset，不是 0
        assertEquals(120.0, ProgressivePlayback.bufferedEndAbsolute(120.0, -1.0, 600.0), 0.0)
        assertEquals(120.0, ProgressivePlayback.bufferedEndAbsolute(120.0, 0.0, 600.0), 0.0)
        assertEquals(150.25, ProgressivePlayback.bufferedEndAbsolute(120.0, 30.25, 600.0), 0.0)
        assertEquals(600.0, ProgressivePlayback.bufferedEndAbsolute(120.0, 999.0, 600.0), 0.0)
    }

    @Test
    fun progressPositionNeverWritesZeroOrRelativeOffsetBeforeReady() {
        // 续播/重建尚未 READY: 保留最后已知绝对位置 (请求起点/seek 目标)
        assertEquals(
            240.0,
            ProgressivePlayback.progressPosition(
                ended = false,
                stateEnded = false,
                readyForProgress = false,
                offsetSec = 240.0,
                playerRelativeSec = 0.0,
                lastKnownAbsoluteSec = 240.0,
                durationSec = 600.0,
            ),
            0.0,
        )
        // READY 后绝对 = offset + relative
        assertEquals(
            247.5,
            ProgressivePlayback.progressPosition(
                ended = false,
                stateEnded = false,
                readyForProgress = true,
                offsetSec = 240.0,
                playerRelativeSec = 7.5,
                lastKnownAbsoluteSec = 240.0,
                durationSec = 600.0,
            ),
            0.0,
        )
        // 相对位置非法/负值不覆盖最后已知绝对位置
        assertEquals(
            240.0,
            ProgressivePlayback.progressPosition(
                ended = false,
                stateEnded = false,
                readyForProgress = true,
                offsetSec = 240.0,
                playerRelativeSec = Double.NaN,
                lastKnownAbsoluteSec = 240.0,
                durationSec = 600.0,
            ),
            0.0,
        )
        // 播放结束用真实总时长 (activeFile.durationSec)，不是相对流长度 (600-240=360)
        assertEquals(
            600.0,
            ProgressivePlayback.progressPosition(
                ended = true,
                stateEnded = true,
                readyForProgress = true,
                offsetSec = 240.0,
                playerRelativeSec = 360.0,
                lastKnownAbsoluteSec = 595.0,
                durationSec = 600.0,
            ),
            0.0,
        )
        // 超出总时长钳制
        assertEquals(
            600.0,
            ProgressivePlayback.progressPosition(
                ended = false,
                stateEnded = false,
                readyForProgress = true,
                offsetSec = 590.0,
                playerRelativeSec = 30.0,
                lastKnownAbsoluteSec = 590.0,
                durationSec = 600.0,
            ),
            0.0,
        )
    }

    @Test
    fun seekRebuildDecisionRebuildsEveryRealJumpAndSkipsSameSpot() {
        // 普通跳转/远距 seek -> 重建 /transcode?start=target
        assertEquals(
            ProgressivePlayback.SeekAction.REBUILD,
            ProgressivePlayback.seekAction(420.0, 125.0, 600.0, ended = false),
        )
        // 点在同一位置附近 -> 不重建, 避免白起一次转码
        assertEquals(
            ProgressivePlayback.SeekAction.NOOP,
            ProgressivePlayback.seekAction(125.02, 125.0, 600.0, ended = false),
        )
        assertEquals(
            ProgressivePlayback.SeekAction.REBUILD,
            ProgressivePlayback.seekAction(125.2, 125.0, 600.0, ended = false),
        )
        // 播放结束后同位置重播也要重建
        assertEquals(
            ProgressivePlayback.SeekAction.REBUILD,
            ProgressivePlayback.seekAction(600.0, 600.0, 600.0, ended = true),
        )
        // 无时长/非法目标不动作
        assertEquals(
            ProgressivePlayback.SeekAction.NOOP,
            ProgressivePlayback.seekAction(10.0, 0.0, 0.0, ended = false),
        )
        assertEquals(
            ProgressivePlayback.SeekAction.NOOP,
            ProgressivePlayback.seekAction(Double.NaN, 10.0, 600.0, ended = false),
        )
    }

    @Test
    fun oldServerAndCapabilityFieldsResolveProgressiveAvailability() {
        val newCaps = ServerCapabilities(ffmpeg = true, ffprobe = true, transcode = true, duration = true, hls = true)
        val oldCaps = ServerCapabilities(ffmpeg = true, ffprobe = true, transcode = true, duration = true, hls = null)
        val oldNoFfmpeg = ServerCapabilities(ffmpeg = false, ffprobe = false, transcode = false, duration = false, hls = null)

        // 新端 ffmpeg/transcode 可用: hls=false (缺 ffprobe) 仍可用流式转码
        assertEquals(
            ProgressiveAvailability.Available,
            PlaybackSourceLogic.resolveProgressiveAvailability(mediaFile(hls = false, hlsReason = "ffprobe-missing"), newCaps, HlsAvailability.Unavailable("ffprobe-missing")),
        )
        // 文件缺失/缺 ffmpeg: 明确不可用
        assertEquals(
            ProgressiveAvailability.Unavailable("file-missing"),
            PlaybackSourceLogic.resolveProgressiveAvailability(mediaFile(hls = false, hlsReason = "file-missing"), newCaps, HlsAvailability.Unavailable("file-missing")),
        )
        assertEquals(
            ProgressiveAvailability.Unavailable("ffmpeg-missing"),
            PlaybackSourceLogic.resolveProgressiveAvailability(mediaFile(hls = false, hlsReason = "ffmpeg-missing"), newCaps, HlsAvailability.Unavailable("ffmpeg-missing")),
        )
        assertEquals(
            ProgressiveAvailability.Unavailable("ffmpeg-missing"),
            PlaybackSourceLogic.resolveProgressiveAvailability(mediaFile(hls = false), oldNoFfmpeg, HlsAvailability.Unavailable("ffmpeg-missing")),
        )
        // 旧端 0.6.72+/0.6.75/.76 (capabilities 有 ffmpeg/transcode, 无 hls 字段): /transcode 可用
        assertEquals(
            ProgressiveAvailability.Available,
            PlaybackSourceLogic.resolveProgressiveAvailability(mediaFile(directPlay = false, transcode = true, hls = null, media = null), oldCaps, HlsAvailability.LegacyUnknown),
        )
        // capabilities 获取失败 (null): 旧端字段 transcode=true 或 HLS 可尝试 -> 允许尝试流式转码
        assertEquals(
            ProgressiveAvailability.Available,
            PlaybackSourceLogic.resolveProgressiveAvailability(mediaFile(directPlay = false, transcode = true, hls = null, media = null), null, HlsAvailability.LegacyUnknown),
        )
        assertEquals(
            ProgressiveAvailability.Available,
            PlaybackSourceLogic.resolveProgressiveAvailability(mediaFile(directPlay = true, transcode = false, hls = null, media = null), null, HlsAvailability.LegacyUnknown),
        )
        // 旧端明确 transcode=false 且非直连: 不可用, 自动模式回原画
        val noTranscode = mediaFile(directPlay = false, transcode = false, hls = null, media = null)
        val noHls = PlaybackSourceLogic.resolveHlsAvailability(noTranscode, oldNoFfmpeg)
        val noProgressive = PlaybackSourceLogic.resolveProgressiveAvailability(noTranscode, oldNoFfmpeg, noHls)
        assertTrue(noProgressive is ProgressiveAvailability.Unavailable)
        assertEquals(
            SourceDecision.Play(SourcePath.DIRECT),
            PlaybackSourceLogic.chooseInitialPath(noTranscode, PlaybackPreference.AUTO, DeviceDecodeProfile.UNKNOWN, noHls, noProgressive),
        )
        // 旧端 transcode=true + 设备明确不能解码 -> 流式转码
        val main8 = DeviceDecodeProfile(
            probed = true,
            video = listOf(VideoDecoderCapability("hevc", setOf("main"), setOf(8), 3840, 2160)),
            audioCodecs = setOf("aac"),
            containers = setOf("mp4", "mkv"),
        )
        val oldFile = mediaFile(directPlay = false, transcode = true, hls = null, media = null)
        assertEquals(
            SourceDecision.Play(SourcePath.PROGRESSIVE),
            PlaybackSourceLogic.chooseInitialPath(
                oldFile,
                PlaybackPreference.AUTO,
                main8,
                HlsAvailability.LegacyUnknown,
                ProgressiveAvailability.Available,
            ),
        )
    }

    @Test
    fun progressAndWatchedSemanticsStayConsistentWithAbsolutePositions() {
        // 已看/续播仍走既有口径: 绝对位置与真实时长比较
        assertEquals(true, PlaybackLogic.resolveFinished(570.0, 600.0))
        assertEquals(false, PlaybackLogic.resolveFinished(569.0, 600.0))
        assertTrue(PlaybackLogic.isResumableProgress(PlaybackProgress(125.0, 600.0, false, 1L)))
        assertFalse(PlaybackLogic.isResumableProgress(PlaybackProgress(125.0, 600.0, true, 1L)))
        // 从 offset=120 播放到绝对 570 (相对 450) 仍判已看, 不会拿相对 450 误算
        val abs = ProgressivePlayback.toAbsolute(120.0, 450.0, 600.0)
        assertEquals(570.0, abs, 0.0)
        assertEquals(true, PlaybackLogic.resolveFinished(abs, 600.0))
        // 进度载荷仍是绝对秒, 与网页/服务端口径一致
        val payload = PlaybackLogic.buildPlaybackPayload(7, abs, 600.0, true)
        assertEquals(570.0, payload!!.positionSec, 0.0)
        assertEquals(600.0, payload.durationSec, 0.0)
    }
}
