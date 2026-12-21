package com.kura.remote.logic

import com.kura.remote.data.MediaFile
import com.kura.remote.data.PlaybackPayload
import com.kura.remote.data.PlaybackProgress
import com.kura.remote.data.PlaybackSummary
import com.kura.remote.data.ResumeInfo

enum class DragAxis { NONE, HORIZONTAL, VERTICAL }

/**
 * 局域网播放进度/手势口径, 与 packages/core/src/playback.ts + lan.ts 内嵌页一致。
 * 全部是纯函数, 单测覆盖阈值/续播/拖动目标。
 */
object PlaybackLogic {
    const val FINISHED_RATIO = 0.95
    const val RESUME_MIN_SEC = 5.0
    const val RESUME_TAIL_SEC = 10.0
    const val SAVE_INTERVAL_MS = 5000L
    const val SAVE_MIN_DELTA_SEC = 2.0
    const val SEEK_SAVE_DELAY_MS = 400L
    const val SCRUB_SEEK_SPAN_SEC = 180.0
    const val SCRUB_DRAG_THRESHOLD_DP = 10.0
    const val CONTROLS_AUTOHIDE_MS = 3000L
    const val HUD_FADE_MS = 250L

    /** 已看: 显式 finished=true, 或位置 >= 时长 * 0.95; 显式 false 不推翻 95% 兜底。 */
    fun resolveFinished(positionSec: Double, durationSec: Double, explicitFinished: Boolean? = null): Boolean {
        if (explicitFinished == true) return true
        if (!durationSec.isFinite() || durationSec <= 0 || !positionSec.isFinite()) return false
        return positionSec >= durationSec * FINISHED_RATIO
    }

    /** 可续播: 未看完、时长>0、位置>=5s、位置<时长-10s。短片自然没有续播区间。 */
    fun isResumableProgress(progress: PlaybackProgress?): Boolean {
        if (progress == null || progress.finished) return false
        val duration = progress.durationSec
        val position = progress.positionSec
        if (!duration.isFinite() || duration <= 0 || !position.isFinite()) return false
        return position >= RESUME_MIN_SEC && position < duration - RESUME_TAIL_SEC
    }

    /** 条目聚合: 全部文件 finished 才算 watched; resume 取最近更新的可续播文件 (平 updatedAt 取大 fileId)。 */
    fun computePlaybackSummary(files: List<MediaFile>): PlaybackSummary {
        if (files.isEmpty()) return PlaybackSummary(watched = false, resume = null)
        val watched = files.all { it.progress?.finished == true }
        var resume: ResumeInfo? = null
        for (file in files) {
            val progress = file.progress ?: continue
            if (!isResumableProgress(progress)) continue
            val updated = progress.updatedAt
            val current = resume
            if (current == null || updated > current.updatedAt ||
                (updated == current.updatedAt && file.id > current.fileId)
            ) {
                resume = ResumeInfo(
                    fileId = file.id,
                    positionSec = progress.positionSec,
                    durationSec = progress.durationSec,
                    updatedAt = updated,
                )
            }
        }
        return PlaybackSummary(watched = watched, resume = resume)
    }

    /** 跳转目标钳制到 [0, duration-0.1]; 无时长/非法返回 0。 */
    fun clampSeekTarget(target: Double, durationSec: Double): Double {
        if (!durationSec.isFinite() || durationSec <= 0) return 0.0
        val max = maxOf(0.0, durationSec - 0.1)
        if (!target.isFinite()) return 0.0
        return target.coerceIn(0.0, max)
    }

    /**
     * 画面横拖定位: startAbs + dx / width * min(duration, 180s), 再钳到 [0, duration-0.1]。
     * dx 与 width 同单位 (px), 短片全宽 = 全片。
     */
    fun computeScrubTarget(
        startAbs: Double,
        dx: Double,
        width: Double,
        durationSec: Double,
        spanSec: Double = SCRUB_SEEK_SPAN_SEC,
    ): Double {
        if (!durationSec.isFinite() || durationSec <= 0) return 0.0
        if (!startAbs.isFinite()) return 0.0
        if (!dx.isFinite() || !width.isFinite() || width <= 0) return clampSeekTarget(startAbs, durationSec)
        val span = if (spanSec.isFinite() && spanSec > 0) spanSec else SCRUB_SEEK_SPAN_SEC
        val seekSpan = minOf(durationSec, span)
        return clampSeekTarget(startAbs + (dx / width) * seekSpan, durationSec)
    }

    /** 过阈值且 |dx|>|dy| 才是横向 scrub; 竖向滑动忽略。 */
    fun classifyDragAxis(dx: Double, dy: Double, threshold: Double = SCRUB_DRAG_THRESHOLD_DP): DragAxis {
        val ax = if (dx.isFinite()) kotlin.math.abs(dx) else 0.0
        val ay = if (dy.isFinite()) kotlin.math.abs(dy) else 0.0
        val limit = if (threshold.isFinite() && threshold >= 0) threshold else SCRUB_DRAG_THRESHOLD_DP
        if (ax <= limit && ay <= limit) return DragAxis.NONE
        if (ax > limit && ax > ay) return DragAxis.HORIZONTAL
        if (ay > limit) return DragAxis.VERTICAL
        return DragAxis.NONE
    }

    /** HUD 差值文案: 「快进 +00:12」/「快退 -00:30」。 */
    fun formatScrubDelta(delta: Double): String {
        val rounded = Math.round(if (delta.isFinite()) delta else 0.0)
        val sign = if (rounded < 0) "-" else "+"
        val prefix = if (rounded < 0) "快退 " else "快进 "
        return prefix + sign + Format.formatTime(kotlin.math.abs(rounded).toDouble())
    }

    /** POST /playback 请求体: fileId>0, duration>0, position 钳到 [0, duration]; 非法返回 null。 */
    fun buildPlaybackPayload(
        fileId: Int,
        positionSec: Double,
        durationSec: Double,
        finished: Boolean,
    ): PlaybackPayload? {
        if (fileId <= 0) return null
        if (!durationSec.isFinite() || durationSec <= 0) return null
        if (!positionSec.isFinite()) return null
        val position = positionSec.coerceIn(0.0, durationSec)
        return PlaybackPayload(fileId, position, durationSec, finished)
    }

    /** 本次是否值得发一次进度: 强制 / finished 变化 / 位置变化 >= 2s。 */
    fun shouldSaveProgress(
        lastSavedPos: Double?,
        lastSavedFinished: Boolean?,
        positionSec: Double,
        finished: Boolean,
        force: Boolean,
    ): Boolean {
        if (force) return true
        if (lastSavedPos == null) return true
        val sameFinished = lastSavedFinished == finished
        val smallDelta = kotlin.math.abs(positionSec - lastSavedPos) < SAVE_MIN_DELTA_SEC
        return !(sameFinished && smallDelta)
    }

    fun fileRowButtonLabel(progress: PlaybackProgress?): String {
        if (progress?.finished == true) return "重新播放"
        if (isResumableProgress(progress)) return "继续"
        return "播放"
    }

    fun fileStartSec(progress: PlaybackProgress?): Double =
        if (isResumableProgress(progress)) progress?.positionSec ?: 0.0 else 0.0

    /** 详情主按钮文案: 有 resume -> 继续播放 mm:ss; watched -> 重新播放; 否则从头播放。 */
    fun mainActionLabel(watched: Boolean, resume: ResumeInfo?): String {
        if (resume != null) return "继续播放 ${Format.formatTime(resume.positionSec)}"
        return if (watched) "重新播放" else "从头播放"
    }

    /**
     * 是否走服务端 HLS 按需转码 (ADR 0016)。
     * 与服务端 /api/item 字段语义对齐: `!directPlay && transcode` (转码不可用时退回直连 /video/:id)。
     * directPlay=true 仍直连原文件; directPlay=false && transcode=false (无 ffmpeg/不支持) 仍尝试直连。
     */
    fun preferHls(directPlay: Boolean, transcode: Boolean): Boolean = !directPlay && transcode

    fun preferHls(file: MediaFile): Boolean = preferHls(file.directPlay, file.transcode)

    /** 播放源路径: HLS 走 `/hls/:id/index.m3u8`, 否则原文件 `/video/:id` (外部播放器仍用 /video/:id)。 */
    fun playbackPath(fileId: Int, directPlay: Boolean, transcode: Boolean): String =
        if (preferHls(directPlay, transcode)) "/hls/$fileId/index.m3u8" else "/video/$fileId"

    fun playbackPath(file: MediaFile): String = playbackPath(file.id, file.directPlay, file.transcode)

    /** 播放器顶部胶囊文案: HLS 转码显示「自动转码」, 直连显示「原文件直连」。 */
    fun qualityLabel(usesHls: Boolean): String = if (usesHls) "自动转码" else "原文件直连"
}
