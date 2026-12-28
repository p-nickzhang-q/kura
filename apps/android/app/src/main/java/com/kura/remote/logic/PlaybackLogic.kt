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
    const val SEEK_COALESCE_MS = 200L
    const val SEEK_STEP_SEC = 10.0

    /** 假结束防护 (known-issues 10): libVLC 快速连续 seek 会偶发误报 EndReached。 */
    const val FALSE_END_TAIL_SEC = 10.0
    const val FALSE_END_GRACE_MS = 3000L

    /** 连续 seek 提交合并窗口: 拖动/横拖松手后的提交在窗口内合并成最新目标。 */
    const val SEEK_COMMIT_MERGE_MS = 300L

    data class SeekIntentResult(
        val target: Double,
        val immediate: Boolean,
        val wasPlaying: Boolean,
    )

    /**
     * 连续 ±10s 按键/按钮的待提交状态:
     * 缓冲外把连续意图累加到预览目标 (钳制到 [0, duration-0.1]), 短暂合并后只提交一次;
     * 缓冲内立即跳并清空待提交目标。反向修正基于已钳制的预览目标。
     */
    class PendingSeekState {
        var target: Double? = null
            private set
        var wasPlaying: Boolean = false
            private set

        fun next(
            delta: Double,
            currentPosition: Double,
            duration: Double,
            buffered: Boolean,
            playing: Boolean,
        ): SeekIntentResult {
            val nextTarget = accumulateSeekTarget(target, currentPosition, delta, duration)
            val resume = if (target != null) wasPlaying else playing
            if (buffered) {
                target = null
                wasPlaying = false
                return SeekIntentResult(nextTarget, immediate = true, wasPlaying = resume)
            }
            target = nextTarget
            wasPlaying = resume
            return SeekIntentResult(nextTarget, immediate = false, wasPlaying = resume)
        }

        fun take(): Pair<Double, Boolean>? {
            val current = target
            val was = wasPlaying
            target = null
            wasPlaying = false
            return if (current == null) null else current to was
        }

        fun clear() {
            target = null
            wasPlaying = false
        }
    }

    data class DragCommit(val target: Double, val wasPlaying: Boolean)

    /**
     * 时间轴拖动状态: 按下/移动只更新预览, 松手才产生一次提交目标, 取消不产生提交。
     * 保留按下时的播放/暂停意图, 供松手真实 seek 时恢复。
     */
    class TimelineDragState {
        var preview: Double? = null
            private set
        private var wasPlaying = false
        private var active = false

        fun begin(startAbs: Double, wasPlaying: Boolean) {
            active = true
            preview = startAbs
            this.wasPlaying = wasPlaying
        }

        fun update(ratio: Double, duration: Double): Double? {
            if (!active || !duration.isFinite() || duration <= 0) return preview
            val safeRatio = if (ratio.isFinite()) ratio.coerceIn(0.0, 1.0) else 0.0
            val target = safeRatio * duration
            preview = target
            return target
        }

        fun commit(duration: Double): DragCommit? {
            if (!active) return null
            val target = preview
            val was = wasPlaying
            active = false
            preview = null
            wasPlaying = false
            if (target == null || !duration.isFinite() || duration <= 0) return null
            return DragCommit(clampSeekTarget(target, duration), was)
        }

        fun cancel() {
            active = false
            preview = null
            wasPlaying = false
        }
    }

    /** 连续 ±10s 意图累加: 有待提交预览目标时从它继续, 每次钳制到 [0, duration-0.1]。 */
    fun accumulateSeekTarget(
        pendingTarget: Double?,
        currentPosition: Double,
        delta: Double,
        duration: Double,
    ): Double {
        val base = when {
            pendingTarget != null && pendingTarget.isFinite() -> pendingTarget
            currentPosition.isFinite() -> currentPosition
            else -> 0.0
        }
        val step = if (delta.isFinite()) delta else 0.0
        return clampSeekTarget(base + step, duration)
    }

    /**
     * 播放器只暴露缓冲前沿（历史缓冲区间未知）:
     * 只把 [current - tol, bufferedPosition - tol] 视为可立即跳, 往回跳一律不假定已缓存。
     * 注: libVLC 不暴露前方缓冲前沿, PlayerController 一律按缓冲外合并 seek。
     */
    fun isForwardTargetBuffered(
        current: Double,
        bufferedPosition: Double,
        target: Double,
        tolerance: Double = 0.05,
    ): Boolean {
        if (!current.isFinite() || !bufferedPosition.isFinite() || !target.isFinite()) return false
        val tol = if (tolerance.isFinite() && tolerance > 0) tolerance else 0.0
        if (bufferedPosition - current <= tol * 2) return false
        return target >= current - tol && target <= bufferedPosition - tol
    }

    /**
     * 假结束判定: 刚提交过 seek (宽限期内) 就收到「播放结束」, 但位置离片尾还远 ——
     * 这是 libVLC 内核在快速连续 seek 下的误报 (seek 本身已落地), 不是真播完。
     * 调用方据此不记已看/不跳片尾, 从当前位置恢复一次播放。
     */
    fun isFalseEnd(
        positionSec: Double,
        durationSec: Double,
        msSinceLastSeek: Long,
        tailSec: Double = FALSE_END_TAIL_SEC,
        graceMs: Long = FALSE_END_GRACE_MS,
    ): Boolean {
        if (!durationSec.isFinite() || durationSec <= 0.0) return false
        if (!positionSec.isFinite() || positionSec < 0.0) return false
        if (msSinceLastSeek < 0L || msSinceLastSeek > graceMs) return false
        return durationSec - positionSec > tailSec
    }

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

    /**
     * 手动标记已看/未看用的时长: 优先 /api/item 的 file.durationSec, 其次已有进度,
     * 最后回退 1 秒 (只要求 >0, 与网页 markPlaybackDuration 同口径)。
     */
    fun markPlaybackDuration(file: MediaFile): Double {
        val fileDuration = file.durationSec
        if (fileDuration != null && fileDuration.isFinite() && fileDuration > 0) return fileDuration
        val progressDuration = file.progress?.durationSec
        if (progressDuration != null && progressDuration.isFinite() && progressDuration > 0) return progressDuration
        return 1.0
    }

    /**
     * 构造手动标记已看/未看的进度值: 已看=时长+finished=true; 未看=0+finished=false。
     * 复用 buildPlaybackPayload 校验 fileId>0 / duration>0 / position 钳制; 非法返回 null。
     */
    fun markPlaybackState(file: MediaFile, watched: Boolean): PlaybackPayload? {
        val duration = markPlaybackDuration(file)
        val position = if (watched) duration else 0.0
        return buildPlaybackPayload(file.id, position, duration, watched)
    }

    /** 条目级已看/未看切换文案 (与网页 itemWatchToggleLabel 完全一致)。 */
    fun itemWatchToggleLabel(files: List<MediaFile>, watched: Boolean): String {
        val multiple = files.size > 1
        return if (watched) {
            if (multiple) "全部标记未看" else "标记未看"
        } else {
            if (multiple) "全部标记已看" else "标记已看"
        }
    }

    /** 文件行已看/未看切换文案。 */
    fun fileWatchToggleLabel(progress: PlaybackProgress?): String =
        if (progress?.finished == true) "标记未看" else "标记已看"

    /** 手动标记后要写入播放器节流基线的值; 只对当前活动且匹配 fileId 的文件生效。 */
    data class ManualMarkBaseline(
        val lastSavedPos: Double,
        val lastSavedFinished: Boolean,
        val lastSaveAt: Long,
        val resetFinishedOnStart: Boolean,
        val manualFinishedOverride: Boolean,
    )

    /**
     * 手动标记后同步播放器节流基线 (不打断播放/不 seek):
     * 标记值作为最近保存值, resetFinishedOnStart 置 false; 手动已看时记下本次会话的 finished 覆盖。
     */
    fun syncManualMarkBaseline(
        markedPositionSec: Double,
        markedFinished: Boolean,
        nowMs: Long,
    ): ManualMarkBaseline = ManualMarkBaseline(
        lastSavedPos = markedPositionSec,
        lastSavedFinished = markedFinished,
        lastSaveAt = nowMs,
        resetFinishedOnStart = false,
        manualFinishedOverride = markedFinished,
    )

    /**
     * 只保护手动「标记已看」不被本次会话后续旧 finished=false 保存覆盖 (定时/seek/暂停);
     * 手动「未看」不压制自动保存, 继续播放到 95%/播完时仍会自动标记已看。
     */
    fun shouldSuppressSaveForManualMark(manualFinishedOverride: Boolean?, finished: Boolean): Boolean =
        manualFinishedOverride == true && !finished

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

}
