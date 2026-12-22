package com.kura.remote.logic

/**
 * ExoPlayer 缓冲/回看策略 (ADR 0023)。
 *
 * 纯 Kotlin 常量与数据: 不依赖 Android/Media3, 以便 JVM 单测锁定参数;
 * PlayerController 只负责把 [loadControlConfig] 应用到 DefaultLoadControl.Builder。
 *
 * 取舍口径 (与网页 MSE 的瞬时跳转对齐):
 * - 起播 2s / 重缓冲 4s: 服务端 HLS 已缩短为 2s/段, 单段生成等待约减半; 起播不再强等 4s,
 *   弱网短暂缓冲恢复后也只需再攒 4s (2 段)。旧电脑端 4s/段仍兼容: 第一段 4s 到达即可过 2s
 *   起播门槛, 重缓冲时一段 4s 也足够过 4s 门槛, 不会因此卡死。
 * - min 30s / max 120s 保留: 与网页端 120s 预读接近, 耐网络抖动且内存有界。
 * - 30s 回看缓冲 (从关键帧保留): 只用播放器已经读入的样本, 不额外发网络请求/不提前转码;
 *   小幅后退/重看重播尽量复用已缓冲数据; 从关键帧保留保证 HLS 段边界与直连长 GOP 都能从
 *   关键帧开始解码, 避免半 GOP 无法解码。内存由 30s 窗口封顶, 不缓存整部片。
 */
object PlaybackBufferPolicy {
    const val MIN_BUFFER_MS = 30_000
    const val MAX_BUFFER_MS = 120_000
    const val BUFFER_FOR_PLAYBACK_MS = 2_000
    const val BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS = 4_000
    const val BACK_BUFFER_MS = 30_000
    const val RETAIN_BACK_BUFFER_FROM_KEYFRAME = true
    const val PRIORITIZE_TIME_OVER_SIZE_THRESHOLDS = true

    data class LoadControlConfig(
        val minBufferMs: Int,
        val maxBufferMs: Int,
        val bufferForPlaybackMs: Int,
        val bufferForPlaybackAfterRebufferMs: Int,
        val backBufferMs: Int,
        val retainBackBufferFromKeyframe: Boolean,
        val prioritizeTimeOverSizeThresholds: Boolean,
    )

    val loadControlConfig: LoadControlConfig = LoadControlConfig(
        minBufferMs = MIN_BUFFER_MS,
        maxBufferMs = MAX_BUFFER_MS,
        bufferForPlaybackMs = BUFFER_FOR_PLAYBACK_MS,
        bufferForPlaybackAfterRebufferMs = BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS,
        backBufferMs = BACK_BUFFER_MS,
        retainBackBufferFromKeyframe = RETAIN_BACK_BUFFER_FROM_KEYFRAME,
        prioritizeTimeOverSizeThresholds = PRIORITIZE_TIME_OVER_SIZE_THRESHOLDS,
    )

    /** 参数不变量: 门槛不超过 min, max 不小于 min, 回看窗口非负。 */
    fun isValid(config: LoadControlConfig): Boolean =
        config.minBufferMs > 0 &&
            config.maxBufferMs >= config.minBufferMs &&
            config.bufferForPlaybackMs > 0 &&
            config.bufferForPlaybackMs <= config.minBufferMs &&
            config.bufferForPlaybackAfterRebufferMs > 0 &&
            config.bufferForPlaybackAfterRebufferMs <= config.minBufferMs &&
            config.backBufferMs >= 0

    /** 给定已缓冲毫秒数是否达到起播/重缓冲后的恢复门槛 (说明旧 4s 分段兼容性)。 */
    fun meetsStartupThreshold(bufferedMs: Int, afterRebuffer: Boolean): Boolean {
        if (bufferedMs <= 0) return false
        val threshold = if (afterRebuffer) BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS else BUFFER_FOR_PLAYBACK_MS
        return bufferedMs >= threshold
    }

    /** 向后跳转目标是否落在 30s 回看窗口内 (回看窗口外的后退仍按普通 seek 重新请求)。 */
    fun isWithinBackBuffer(seekBackSec: Double): Boolean =
        seekBackSec.isFinite() && seekBackSec > 0.0 && seekBackSec * 1000.0 <= BACK_BUFFER_MS
}
