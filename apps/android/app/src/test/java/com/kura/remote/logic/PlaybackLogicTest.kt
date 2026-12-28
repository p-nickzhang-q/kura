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
    fun falseEndOnlyFiresRightAfterSeekAndFarFromEnd() {
        // 刚提交过 seek 且离片尾还远 → 假结束 (MIGD-443 现场: 67% 处 50ms 后收到 EndReached)
        assertTrue(PlaybackLogic.isFalseEnd(7005.0, 10371.0, 50L))
        // 距上次 seek 超过宽限期 → 不是假结束 (真实播完场景)
        assertFalse(PlaybackLogic.isFalseEnd(7005.0, 10371.0, PlaybackLogic.FALSE_END_GRACE_MS + 1L))
        // 位置离片尾不到 10s → 真播完, 不拦
        assertFalse(PlaybackLogic.isFalseEnd(10371.0 - 9.0, 10371.0, 50L))
        // 阈值边界: 正好差 10s 不算
        assertFalse(PlaybackLogic.isFalseEnd(10361.0, 10371.0, 50L))
        // 无有效时长 / 非法位置 / 负宽限 → 不触发
        assertFalse(PlaybackLogic.isFalseEnd(0.0, 0.0, 50L))
        assertFalse(PlaybackLogic.isFalseEnd(Double.NaN, 100.0, 50L))
        assertFalse(PlaybackLogic.isFalseEnd(10.0, 100.0, -1L))
        // 宽限期边界内的两端
        assertTrue(PlaybackLogic.isFalseEnd(10.0, 100.0, 0L))
        assertTrue(PlaybackLogic.isFalseEnd(10.0, 100.0, PlaybackLogic.FALSE_END_GRACE_MS))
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
    fun markPlaybackDurationFallbackOrder() {
        val base = file(1, null)
        assertEquals(
            720.0,
            PlaybackLogic.markPlaybackDuration(
                base.copy(durationSec = 720.0, progress = PlaybackProgress(10.0, 500.0, false, 1)),
            ),
            0.0,
        )
        val progressOnly = PlaybackProgress(10.0, 500.0, false, 1)
        assertEquals(500.0, PlaybackLogic.markPlaybackDuration(base.copy(durationSec = null, progress = progressOnly)), 0.0)
        assertEquals(500.0, PlaybackLogic.markPlaybackDuration(base.copy(durationSec = 0.0, progress = progressOnly)), 0.0)
        assertEquals(500.0, PlaybackLogic.markPlaybackDuration(base.copy(durationSec = -1.0, progress = progressOnly)), 0.0)
        assertEquals(500.0, PlaybackLogic.markPlaybackDuration(base.copy(durationSec = Double.NaN, progress = progressOnly)), 0.0)
        assertEquals(
            500.0,
            PlaybackLogic.markPlaybackDuration(base.copy(durationSec = Double.POSITIVE_INFINITY, progress = progressOnly)),
            0.0,
        )
        assertEquals(1.0, PlaybackLogic.markPlaybackDuration(base.copy(durationSec = null, progress = null)), 0.0)
        assertEquals(
            1.0,
            PlaybackLogic.markPlaybackDuration(
                base.copy(durationSec = -5.0, progress = PlaybackProgress(10.0, 0.0, false, 1)),
            ),
            0.0,
        )
        assertEquals(
            1.0,
            PlaybackLogic.markPlaybackDuration(
                base.copy(durationSec = Double.NaN, progress = PlaybackProgress(10.0, Double.NaN, false, 1)),
            ),
            0.0,
        )
    }

    @Test
    fun markPlaybackStateBuildsWatchedAndUnwatchedPayloads() {
        val known = file(7, null).copy(durationSec = 600.0)
        val watched = PlaybackLogic.markPlaybackState(known, true)!!
        assertEquals(7, watched.fileId)
        assertEquals(600.0, watched.positionSec, 0.0)
        assertEquals(600.0, watched.durationSec, 0.0)
        assertTrue(watched.finished)
        val unwatched = PlaybackLogic.markPlaybackState(known, false)!!
        assertEquals(7, unwatched.fileId)
        assertEquals(0.0, unwatched.positionSec, 0.0)
        assertEquals(600.0, unwatched.durationSec, 0.0)
        assertFalse(unwatched.finished)
        // file.durationSec 缺失时用已有进度时长
        val fromProgress = file(8, PlaybackProgress(10.0, 300.0, false, 1)).copy(durationSec = null)
        assertEquals(300.0, PlaybackLogic.markPlaybackState(fromProgress, true)!!.positionSec, 0.0)
        // 未知时长回退 1s; 展示层不能把 1s 当真实总时长显示 00:01
        val unknown = file(9, null).copy(durationSec = null)
        val unknownWatched = PlaybackLogic.markPlaybackState(unknown, true)!!
        assertEquals(1.0, unknownWatched.durationSec, 0.0)
        assertEquals(1.0, unknownWatched.positionSec, 0.0)
        assertTrue(unknownWatched.finished)
        assertEquals(
            "已看",
            Format.progressSummaryText(
                PlaybackProgress(unknownWatched.positionSec, unknownWatched.durationSec, true, 1),
            ),
        )
        // 非法 fileId 仍由 buildPlaybackPayload 拒绝
        assertNull(PlaybackLogic.markPlaybackState(unknown.copy(id = 0), true))
    }

    @Test
    fun manualWatchToggleLabelsMatchWeb() {
        val one = listOf(file(1, null))
        val two = listOf(file(1, null), file(2, null))
        assertEquals("标记未看", PlaybackLogic.itemWatchToggleLabel(one, true))
        assertEquals("标记已看", PlaybackLogic.itemWatchToggleLabel(one, false))
        assertEquals("全部标记未看", PlaybackLogic.itemWatchToggleLabel(two, true))
        assertEquals("全部标记已看", PlaybackLogic.itemWatchToggleLabel(two, false))
        assertEquals("标记已看", PlaybackLogic.itemWatchToggleLabel(emptyList(), false))
        assertEquals("标记未看", PlaybackLogic.fileWatchToggleLabel(PlaybackProgress(600.0, 600.0, true, 1)))
        assertEquals("标记已看", PlaybackLogic.fileWatchToggleLabel(PlaybackProgress(10.0, 600.0, false, 1)))
        assertEquals("标记已看", PlaybackLogic.fileWatchToggleLabel(null))
    }

    @Test
    fun manualMarkSyncsBaselineAndSuppressesConflictingSaves() {
        val baseline = PlaybackLogic.syncManualMarkBaseline(600.0, true, nowMs = 1234L)
        assertEquals(600.0, baseline.lastSavedPos, 0.0)
        assertTrue(baseline.lastSavedFinished)
        assertEquals(1234L, baseline.lastSaveAt)
        assertFalse(baseline.resetFinishedOnStart)
        assertTrue(baseline.manualFinishedOverride)
        val unwatched = PlaybackLogic.syncManualMarkBaseline(0.0, false, nowMs = 99L)
        assertEquals(0.0, unwatched.lastSavedPos, 0.0)
        assertFalse(unwatched.lastSavedFinished)
        assertFalse(unwatched.resetFinishedOnStart)
        assertFalse(unwatched.manualFinishedOverride)
        // 只保护手动已看不被旧 finished=false 覆盖; 手动未看不压制自动保存 (看完仍会自动已看)
        assertTrue(PlaybackLogic.shouldSuppressSaveForManualMark(true, false))
        assertFalse(PlaybackLogic.shouldSuppressSaveForManualMark(true, true))
        assertFalse(PlaybackLogic.shouldSuppressSaveForManualMark(false, true))
        assertFalse(PlaybackLogic.shouldSuppressSaveForManualMark(false, false))
        assertFalse(PlaybackLogic.shouldSuppressSaveForManualMark(null, true))
        assertFalse(PlaybackLogic.shouldSuppressSaveForManualMark(null, false))
    }

    @Test
    fun mainActionLabel() {
        assertEquals("继续播放 02:00", PlaybackLogic.mainActionLabel(false, ResumeInfo(1, 120.0, 600.0, 1)))
        assertEquals("重新播放", PlaybackLogic.mainActionLabel(true, null))
        assertEquals("从头播放", PlaybackLogic.mainActionLabel(false, null))
    }

    @Test
    fun pendingSeekAccumulatesOutsideBufferAndCommitsFinalTargetOnce() {
        val state = PlaybackLogic.PendingSeekState()
        val first = state.next(+10.0, currentPosition = 100.0, duration = 600.0, buffered = false, playing = true)
        assertEquals(110.0, first.target, 1e-9)
        assertFalse(first.immediate)
        assertEquals(110.0, state.target!!, 1e-9)
        val second = state.next(+10.0, currentPosition = 100.0, duration = 600.0, buffered = false, playing = true)
        assertEquals(120.0, second.target, 1e-9)
        assertFalse(second.immediate)
        val third = state.next(-10.0, currentPosition = 100.0, duration = 600.0, buffered = false, playing = true)
        assertEquals(110.0, third.target, 1e-9)
        assertFalse(third.immediate)
        // 连按结束后只提交一次, 最终位置是累加并钳制后的结果
        val commit = state.take()
        assertEquals(110.0, commit!!.first, 1e-9)
        assertTrue(commit.second)
        assertNull(state.take())
        assertNull(state.target)
    }

    @Test
    fun pendingSeekClampsAtTailThenReverseFromClampedPreview() {
        val state = PlaybackLogic.PendingSeekState()
        assertEquals(599.9, state.next(+10.0, 595.0, 600.0, buffered = false, playing = true).target, 1e-9)
        assertEquals(599.9, state.next(+10.0, 595.0, 600.0, buffered = false, playing = true).target, 1e-9)
        val reversed = state.next(-10.0, 595.0, 600.0, buffered = false, playing = true)
        assertEquals(589.9, reversed.target, 1e-9)
        assertEquals(589.9, state.take()!!.first, 1e-9)
    }

    @Test
    fun pendingSeekImmediateInsideBufferClearsPendingAndKeepsPauseIntent() {
        val state = PlaybackLogic.PendingSeekState()
        val first = state.next(+10.0, 100.0, 600.0, buffered = false, playing = false)
        assertFalse(first.immediate)
        assertFalse(first.wasPlaying)
        val second = state.next(+10.0, 100.0, 600.0, buffered = true, playing = false)
        assertEquals(120.0, second.target, 1e-9)
        assertTrue(second.immediate)
        assertFalse(second.wasPlaying)
        assertNull(state.target)
        assertNull(state.take())
        // 缓冲内立即跳不会留下待提交目标
        val playing = state.next(-10.0, 120.0, 600.0, buffered = true, playing = true)
        assertTrue(playing.immediate)
        assertTrue(playing.wasPlaying)
        assertEquals(110.0, playing.target, 1e-9)
    }

    @Test
    fun forwardBufferedDoesNotAssumeUnknownHistory() {
        assertTrue(PlaybackLogic.isForwardTargetBuffered(100.0, 130.0, 110.0))
        assertTrue(PlaybackLogic.isForwardTargetBuffered(100.0, 130.0, 129.9))
        assertTrue(PlaybackLogic.isForwardTargetBuffered(100.0, 130.0, 100.0))
        // 回看历史缓冲未知, 不能当成已缓存
        assertFalse(PlaybackLogic.isForwardTargetBuffered(100.0, 130.0, 90.0))
        assertFalse(PlaybackLogic.isForwardTargetBuffered(100.0, 130.0, 130.0))
        assertFalse(PlaybackLogic.isForwardTargetBuffered(100.0, 100.05, 100.02))
        assertFalse(PlaybackLogic.isForwardTargetBuffered(Double.NaN, 130.0, 110.0))
    }

    @Test
    fun timelineDragOnlyPreviewsThenCommitsOnceOrNever() {
        val drag = PlaybackLogic.TimelineDragState()
        drag.begin(10.0, wasPlaying = true)
        assertEquals(10.0, drag.preview!!, 1e-9)
        // 多次移动只更新预览, 不产生提交
        assertEquals(100.0, drag.update(0.1, 1000.0)!!, 1e-9)
        assertEquals(200.0, drag.update(0.2, 1000.0)!!, 1e-9)
        assertEquals(350.0, drag.update(0.35, 1000.0)!!, 1e-9)
        val commit = drag.commit(1000.0)!!
        assertEquals(350.0, commit.target, 1e-9)
        assertTrue(commit.wasPlaying)
        assertNull(drag.preview)
        // 提交后再结束不会重复提交
        assertNull(drag.commit(1000.0))
        assertNull(drag.commit(0.0))

        // 取消: 不提交, 预览清空
        drag.begin(10.0, wasPlaying = true)
        drag.update(0.8, 1000.0)
        drag.cancel()
        assertNull(drag.preview)
        assertNull(drag.commit(1000.0))

        // 点击跳转: begin + 一次 update + commit 只提交一次; 暂停状态保留
        drag.begin(10.0, wasPlaying = false)
        assertEquals(420.0, drag.update(0.42, 1000.0)!!, 1e-9)
        val click = drag.commit(1000.0)!!
        assertEquals(420.0, click.target, 1e-9)
        assertFalse(click.wasPlaying)
    }

    @Test
    fun hlsPlaylistPathCarriesOptionalStartHint() {
        val hlsFile = file(7, null).copy(directPlay = false, transcode = true)
        assertEquals("/hls/7/index.m3u8", PlaybackSourceLogic.playbackPath(hlsFile, SourcePath.HLS, 0.0))
        assertEquals("/hls/7/index.m3u8", PlaybackSourceLogic.playbackPath(hlsFile, SourcePath.HLS, -5.0))
        assertEquals("/hls/7/index.m3u8", PlaybackSourceLogic.playbackPath(hlsFile, SourcePath.HLS, Double.NaN))
        assertEquals("/hls/7/index.m3u8?start=12.500", PlaybackSourceLogic.playbackPath(hlsFile, SourcePath.HLS, 12.5))
        assertEquals("/hls/7/index.m3u8?start=3.250", PlaybackSourceLogic.playbackPath(hlsFile, SourcePath.HLS, 3.25))
        // 原画直连不带 start 提示
        assertEquals("/video/7", PlaybackSourceLogic.playbackPath(hlsFile, SourcePath.DIRECT, 12.5))
        // authUrl 正确用 & 拼 token
        assertEquals(
            "http://192.168.1.2:48620/hls/7/index.m3u8?start=12.500&token=tok_1",
            authUrl("http://192.168.1.2:48620", "tok_1", PlaybackSourceLogic.playbackPath(hlsFile, SourcePath.HLS, 12.5)),
        )
    }
}
