package com.kura.remote.logic

import com.kura.remote.data.MediaFile
import com.kura.remote.data.PlaybackProgress
import com.kura.remote.data.ResumeInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackLogicTest {

    private fun file(id: Int, progress: PlaybackProgress?): MediaFile = MediaFile(
        id = id,
        name = "f$id.mp4",
        size = 100,
        season = null,
        episode = null,
        url = "/video/$id",
        directPlay = true,
        copyCodecs = null,
        transcode = false,
        durationSec = 600.0,
        progress = progress,
    )

    @Test
    fun finishedThresholdIs95PercentOrExplicitTrue() {
        assertTrue(PlaybackLogic.resolveFinished(950.0, 1000.0))
        assertTrue(PlaybackLogic.resolveFinished(949.9, 1000.0).not())
        assertFalse(PlaybackLogic.resolveFinished(100.0, 1000.0))
        assertTrue(PlaybackLogic.resolveFinished(0.0, 1000.0, explicitFinished = true))
        // 显式 finished=false 不推翻 ≥95% 兜底
        assertTrue(PlaybackLogic.resolveFinished(990.0, 1000.0, explicitFinished = false))
        assertFalse(PlaybackLogic.resolveFinished(10.0, 0.0))
    }

    @Test
    fun resumableWindowIs5sToDurationMinus10s() {
        assertFalse(PlaybackLogic.isResumableProgress(null))
        assertFalse(PlaybackLogic.isResumableProgress(PlaybackProgress(4.9, 600.0, false, 1)))
        assertTrue(PlaybackLogic.isResumableProgress(PlaybackProgress(5.0, 600.0, false, 1)))
        assertTrue(PlaybackLogic.isResumableProgress(PlaybackProgress(589.9, 600.0, false, 1)))
        assertFalse(PlaybackLogic.isResumableProgress(PlaybackProgress(590.0, 600.0, false, 1)))
        assertFalse(PlaybackLogic.isResumableProgress(PlaybackProgress(100.0, 600.0, true, 1)))
        // 短片 <=15 秒没有续播区间
        assertFalse(PlaybackLogic.isResumableProgress(PlaybackProgress(5.0, 15.0, false, 1)))
    }

    @Test
    fun summaryWatchedRequiresAllFilesFinished() {
        val empty = PlaybackLogic.computePlaybackSummary(emptyList())
        assertFalse(empty.watched)
        assertNull(empty.resume)

        val partial = PlaybackLogic.computePlaybackSummary(
            listOf(
                file(1, PlaybackProgress(600.0, 600.0, true, 10)),
                file(2, PlaybackProgress(100.0, 600.0, false, 20)),
            ),
        )
        assertFalse(partial.watched)
        // 100s 可续播, resume 取未看完的文件
        assertEquals(2, partial.resume!!.fileId)
    }

    @Test
    fun summaryResumePicksLatestResumable() {
        val summary = PlaybackLogic.computePlaybackSummary(
            listOf(
                file(1, PlaybackProgress(100.0, 600.0, false, 10)),
                file(2, PlaybackProgress(200.0, 600.0, false, 30)),
                file(3, PlaybackProgress(600.0, 600.0, true, 40)),
                file(4, PlaybackProgress(3.0, 600.0, false, 50)), // 不足 5s 不算续播
            ),
        )
        assertFalse(summary.watched)
        val resume = summary.resume
        assertNotNull(resume)
        assertEquals(2, resume!!.fileId)
        assertEquals(200.0, resume.positionSec, 0.0)
        assertEquals(30L, resume.updatedAt)
    }

    @Test
    fun summaryTieBreaksOnLargerFileIdAndWatched() {
        val tie = PlaybackLogic.computePlaybackSummary(
            listOf(
                file(5, PlaybackProgress(100.0, 600.0, false, 42)),
                file(9, PlaybackProgress(120.0, 600.0, false, 42)),
            ),
        )
        assertEquals(9, tie.resume!!.fileId)

        val watched = PlaybackLogic.computePlaybackSummary(
            listOf(
                file(1, PlaybackProgress(600.0, 600.0, true, 10)),
                file(2, PlaybackProgress(590.0, 600.0, true, 20)),
            ),
        )
        assertTrue(watched.watched)
        assertNull(watched.resume)
    }

    @Test
    fun clampSeekTargetBounds() {
        assertEquals(0.0, PlaybackLogic.clampSeekTarget(10.0, 0.0), 0.0)
        assertEquals(0.0, PlaybackLogic.clampSeekTarget(-5.0, 100.0), 0.0)
        assertEquals(99.9, PlaybackLogic.clampSeekTarget(200.0, 100.0), 1e-9)
        assertEquals(0.0, PlaybackLogic.clampSeekTarget(Double.NaN, 100.0), 0.0)
        assertEquals(50.0, PlaybackLogic.clampSeekTarget(50.0, 100.0), 0.0)
    }

    @Test
    fun scrubTargetUsesMinDuration180AndWidthRatio() {
        // 10 分钟片: span = 180s; 横移半屏 = +90s
        assertEquals(190.0, PlaybackLogic.computeScrubTarget(100.0, 50.0, 100.0, 600.0), 1e-9)
        // 60 秒短片: span = 60s; 横移半屏 = +30s
        assertEquals(30.0, PlaybackLogic.computeScrubTarget(0.0, 50.0, 100.0, 60.0), 1e-9)
        // 向左拖并钳到 0
        assertEquals(0.0, PlaybackLogic.computeScrubTarget(10.0, -500.0, 100.0, 600.0), 0.0)
        // 向右拖钳到 duration - 0.1
        assertEquals(599.9, PlaybackLogic.computeScrubTarget(590.0, 500.0, 100.0, 600.0), 1e-9)
        // 无时长返回 0
        assertEquals(0.0, PlaybackLogic.computeScrubTarget(10.0, 10.0, 100.0, 0.0), 0.0)
        // 宽度非法时退回 start 钳制值
        assertEquals(50.0, PlaybackLogic.computeScrubTarget(50.0, 10.0, 0.0, 600.0), 0.0)
    }

    @Test
    fun dragAxisRequiresThresholdAndHorizontalDominance() {
        assertEquals(DragAxis.NONE, PlaybackLogic.classifyDragAxis(5.0, 3.0))
        assertEquals(DragAxis.NONE, PlaybackLogic.classifyDragAxis(10.0, 0.0)) // 未超过阈值 (<=10)
        assertEquals(DragAxis.HORIZONTAL, PlaybackLogic.classifyDragAxis(11.0, 5.0))
        assertEquals(DragAxis.VERTICAL, PlaybackLogic.classifyDragAxis(5.0, 11.0))
        // 相等幅度: 不算横向主导, 过阈值按竖向忽略
        assertEquals(DragAxis.VERTICAL, PlaybackLogic.classifyDragAxis(11.0, 11.0))
        assertEquals(DragAxis.VERTICAL, PlaybackLogic.classifyDragAxis(0.0, -20.0))
        assertEquals(DragAxis.HORIZONTAL, PlaybackLogic.classifyDragAxis(-20.0, 3.0))
    }

    @Test
    fun scrubDeltaFormatting() {
        assertEquals("快进 +00:12", PlaybackLogic.formatScrubDelta(12.0))
        assertEquals("快退 -00:30", PlaybackLogic.formatScrubDelta(-30.0))
        assertEquals("快进 +00:00", PlaybackLogic.formatScrubDelta(0.0))
        assertEquals("快进 +01:05", PlaybackLogic.formatScrubDelta(65.0))
        assertEquals("快退 -01:01:05", PlaybackLogic.formatScrubDelta(-3665.0))
        assertEquals("快进 +00:12", PlaybackLogic.formatScrubDelta(11.6))
    }

    @Test
    fun playbackPayloadValidatesAndClamps() {
        val payload = PlaybackLogic.buildPlaybackPayload(7, 1200.0, 600.0, false)!!
        assertEquals(7, payload.fileId)
        assertEquals(600.0, payload.positionSec, 0.0)
        assertEquals(600.0, payload.durationSec, 0.0)
        assertFalse(payload.finished)
        assertEquals(0.0, PlaybackLogic.buildPlaybackPayload(7, -3.0, 600.0, false)!!.positionSec, 0.0)
        assertNull(PlaybackLogic.buildPlaybackPayload(0, 10.0, 600.0, false))
        assertNull(PlaybackLogic.buildPlaybackPayload(7, 10.0, 0.0, false))
        assertNull(PlaybackLogic.buildPlaybackPayload(7, Double.NaN, 600.0, false))
        assertTrue(PlaybackLogic.buildPlaybackPayload(7, 10.0, 600.0, true)!!.finished)
    }

    @Test
    fun shouldSaveProgressThrottlesSmallDeltas() {
        assertTrue(PlaybackLogic.shouldSaveProgress(null, null, 0.0, false, force = false))
        assertTrue(PlaybackLogic.shouldSaveProgress(100.0, false, 101.9, false, force = false).not())
        assertTrue(PlaybackLogic.shouldSaveProgress(100.0, false, 102.0, false, force = false))
        assertTrue(PlaybackLogic.shouldSaveProgress(100.0, false, 100.5, true, force = false))
        assertTrue(PlaybackLogic.shouldSaveProgress(100.0, false, 100.1, false, force = true))
    }

    @Test
    fun fileRowLabelsAndStarts() {
        assertEquals("播放", PlaybackLogic.fileRowButtonLabel(null))
        assertEquals("播放", PlaybackLogic.fileRowButtonLabel(PlaybackProgress(2.0, 600.0, false, 1)))
        assertEquals("继续", PlaybackLogic.fileRowButtonLabel(PlaybackProgress(120.0, 600.0, false, 1)))
        assertEquals("重新播放", PlaybackLogic.fileRowButtonLabel(PlaybackProgress(600.0, 600.0, true, 1)))
        assertEquals(0.0, PlaybackLogic.fileStartSec(null), 0.0)
        assertEquals(120.0, PlaybackLogic.fileStartSec(PlaybackProgress(120.0, 600.0, false, 1)), 0.0)
        assertEquals(0.0, PlaybackLogic.fileStartSec(PlaybackProgress(600.0, 600.0, true, 1)), 0.0)
    }

    @Test
    fun mainActionLabel() {
        assertEquals("继续播放 02:00", PlaybackLogic.mainActionLabel(false, ResumeInfo(1, 120.0, 600.0, 1)))
        assertEquals("重新播放", PlaybackLogic.mainActionLabel(true, null))
        assertEquals("从头播放", PlaybackLogic.mainActionLabel(false, null))
    }

    @Test
    fun hlsSourceSelectionMatchesServerSemantics() {
        // 与服务端 /api/item 字段对齐: !directPlay && transcode 才走 HLS 转码
        assertTrue(PlaybackLogic.preferHls(directPlay = false, transcode = true))
        assertFalse(PlaybackLogic.preferHls(directPlay = true, transcode = false))
        assertFalse(PlaybackLogic.preferHls(directPlay = true, transcode = true))
        // 非直连但服务端没有 ffmpeg (transcode=false): 仍尝试直连 /video/:id
        assertFalse(PlaybackLogic.preferHls(directPlay = false, transcode = false))

        assertEquals("/hls/42/index.m3u8", PlaybackLogic.playbackPath(42, directPlay = false, transcode = true))
        assertEquals("/video/42", PlaybackLogic.playbackPath(42, directPlay = true, transcode = false))
        assertEquals("/video/42", PlaybackLogic.playbackPath(42, directPlay = false, transcode = false))

        assertEquals("自动转码", PlaybackLogic.qualityLabel(usesHls = true))
        assertEquals("原文件直连", PlaybackLogic.qualityLabel(usesHls = false))
    }

    @Test
    fun hlsFileBuildsPlaylistUrlAndDirectFileKeepsVideoUrl() {
        val hlsFile = file(7, null).copy(directPlay = false, transcode = true, url = "/hls/7/index.m3u8")
        assertTrue(PlaybackLogic.preferHls(hlsFile))
        assertEquals("/hls/7/index.m3u8", PlaybackLogic.playbackPath(hlsFile))
        assertEquals(
            "http://192.168.1.2:48620/hls/7/index.m3u8?token=tok_1",
            authUrl("http://192.168.1.2:48620", "tok_1", PlaybackLogic.playbackPath(hlsFile)),
        )

        // directPlay=true 仍走原文件 /video/:id
        val directFile = file(8, null)
        assertFalse(PlaybackLogic.preferHls(directFile))
        assertEquals("/video/8", PlaybackLogic.playbackPath(directFile))
        assertEquals(
            "http://192.168.1.2:48620/video/8?token=tok_1",
            authUrl("http://192.168.1.2:48620", "tok_1", PlaybackLogic.playbackPath(directFile)),
        )

        // 非直连 + transcode=false: 退回直连 /video/:id (保持兼容)
        val noFfmpeg = file(9, null).copy(directPlay = false, transcode = false)
        assertFalse(PlaybackLogic.preferHls(noFfmpeg))
        assertEquals("/video/9", PlaybackLogic.playbackPath(noFfmpeg))
    }
}
