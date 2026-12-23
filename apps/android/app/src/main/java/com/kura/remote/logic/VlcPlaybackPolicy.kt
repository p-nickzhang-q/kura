package com.kura.remote.logic

/**
 * libVLC 播放内核策略 (ADR 0026)。
 *
 * 纯 Kotlin 常量与纯函数: 不依赖 Android / libVLC 类, 以便 JVM 单测锁定参数;
 * `PlayerController` 只负责把这里的参数应用到 `LibVLC` / `Media` / `MediaPlayer`。
 *
 * 取舍口径 (对齐 VidHub 的 libVLC 原画直连路线, 让直接播放/seek 更接近本地视频):
 * - **缓存有界**: 网络缓存 15s (10–30s 区间内可调)、本地文件缓存 1.5s、直播/HLS 15s。
 *   足够覆盖局域网抖动与 HLS 2s 分段切换, 又不会把整部片读进内存/无界缓冲。
 * - **快速/关键帧 seek**: libVLC 的 `setTime(ms, fast=true)` + `:input-fast-seek`
 *   让 seek 直接落到目标前的关键帧, 不再从上一个关键帧逐帧解码丢弃 (ExoPlayer 默认
 *   exact seek 在长 GOP 上慢的根因, 见 ExoPlayer #7743/#10587/#8671 与 ADR 0026)。
 *   代价是落点可能略早于目标 (精度受 GOP / HLS 2s 分段限制); 位置/进度一律以
 *   libVLC 实际回报的 TimeChanged / setTime 返回值为准, 不伪造目标时间。
 * - **硬件解码优先**: 通过 `Media.setHWDecoderEnabled(true, false)` 请求 MediaCodec
 *   (libvlcjni 在 libVLC 3 上生成 `:codec=mediacodec_*,all`), MediaCodec 失败时
 *   libVLC 仍可回退到内置软件解码; 实际用了哪个解码器 Java API 不暴露, 诊断面板不猜。
 */
object VlcPlaybackPolicy {
    /** 网络流缓存秒数 (10–30s 合理区间; 15s 兼顾弱网与内存上限)。 */
    const val NETWORK_CACHING_MS = 15_000
    /** 本地/文件缓存 (libVLC 默认量级, 避免过度预读)。 */
    const val FILE_CACHING_MS = 1_500
    /** HLS / 直播类输入缓存, 与网络缓存同量级。 */
    const val LIVE_CACHING_MS = 15_000
    const val MIN_CACHING_MS = 10_000
    const val MAX_CACHING_MS = 30_000

    /** 快速/关键帧 seek (setTime(ms, true) + :input-fast-seek)。 */
    const val USE_FAST_SEEK = true
    /** 请求硬件解码 (MediaCodec 优先); 不强制 iomx, 失败自动回退软件。 */
    const val HW_DECODER_ENABLED = true
    const val HW_DECODER_FORCE = false

    /** 失败后探测 HTTP 状态码的连接/读取超时 (有界, 不阻塞 UI 线程)。 */
    const val HTTP_PROBE_TIMEOUT_MS = 2_500

    /** libVLC 播放器状态 (libvlc_state_t, 与 libVLC 3.x 一致, 供状态判断/单测)。 */
    const val PLAYER_STATE_NOTHING_SPECIAL = 0
    const val PLAYER_STATE_OPENING = 1
    const val PLAYER_STATE_BUFFERING = 2
    const val PLAYER_STATE_PLAYING = 3
    const val PLAYER_STATE_PAUSED = 4
    const val PLAYER_STATE_STOPPED = 5
    const val PLAYER_STATE_ENDED = 6
    const val PLAYER_STATE_ERROR = 7

    data class CacheConfig(
        val networkCachingMs: Int,
        val fileCachingMs: Int,
        val liveCachingMs: Int,
    )

    val cacheConfig: CacheConfig = CacheConfig(
        networkCachingMs = NETWORK_CACHING_MS,
        fileCachingMs = FILE_CACHING_MS,
        liveCachingMs = LIVE_CACHING_MS,
    )

    /** 缓存参数不变量: 网络/直播缓存落在 10–30s 有界区间, 文件缓存为正且不超过网络缓存。 */
    fun isValidCache(config: CacheConfig): Boolean =
        config.networkCachingMs in MIN_CACHING_MS..MAX_CACHING_MS &&
            config.liveCachingMs in MIN_CACHING_MS..MAX_CACHING_MS &&
            config.fileCachingMs > 0 &&
            config.fileCachingMs <= config.networkCachingMs

    /** 传给 `LibVLC(context, options)` 的全局参数 (不把 token/URL 放进来)。 */
    fun libvlcArgs(): List<String> = listOf(
        "--no-video-title-show",
        "--network-caching=$NETWORK_CACHING_MS",
        "--file-caching=$FILE_CACHING_MS",
        "--live-caching=$LIVE_CACHING_MS",
    )

    /**
     * 交给 `LibVLC(Context, List<String>)` 的**可变**参数列表。
     * libvlcjni 的构造函数会在列表里追加 `--aout=...` 与 `--android-display-chroma RV16`:
     * 若直接传 Kotlin `listOf(...)` 的定长列表, `options.add(...)` 会抛 `UnsupportedOperationException`
     * (真机表现为「无法加载 libVLC 原生库」且 LibVLC 对象未 native 初始化、GC 时报 VLCObject 泄漏断言)。
     */
    fun libvlcOptions(): MutableList<String> = ArrayList(libvlcArgs())

    /**
     * 传给单个 `Media` 的选项。顺序有讲究: `:network-caching=` / `:file-caching=` 必须在
     * `setHWDecoderEnabled` 之前加入, 否则 libvlcjni 会补上它自己的 1500ms 默认值。
     */
    fun mediaOptions(): List<String> = listOf(
        ":network-caching=$NETWORK_CACHING_MS",
        ":file-caching=$FILE_CACHING_MS",
        ":live-caching=$LIVE_CACHING_MS",
        ":input-fast-seek",
    )

    /** 目标绝对秒 -> libVLC 毫秒 (按真实时长钳到 [0, duration-0.1]; 时长未知时只保证非负)。 */
    fun seekTimeMs(targetSec: Double, durationSec: Double): Long {
        val raw = if (targetSec.isFinite()) targetSec.coerceAtLeast(0.0) else 0.0
        val clamped = if (durationSec.isFinite() && durationSec > 0.0) {
            PlaybackLogic.clampSeekTarget(raw, durationSec)
        } else {
            raw
        }
        return Math.round(clamped * 1000.0).coerceAtLeast(0L)
    }

    /** 诊断面板展示的网络缓存文案。 */
    fun networkCachingLabel(ms: Int = NETWORK_CACHING_MS): String {
        val safe = if (ms > 0) ms else NETWORK_CACHING_MS
        return if (safe % 1000 == 0) "${safe / 1000} 秒（network-caching）" else "${safe} 毫秒（network-caching）"
    }

    /** 解码策略文案 (诚实说明: 请求硬件优先, 实际解码器 libVLC 不公开)。 */
    fun decoderPolicyLabel(): String =
        if (HW_DECODER_ENABLED) "MediaCodec 硬件优先（失败自动回退软件）；实际解码器 libVLC 不公开"
        else "软件解码"

    /** seek 精度说明 (诊断/文档共用)。 */
    fun seekPolicyLabel(): String =
        if (USE_FAST_SEEK) "快速/关键帧 seek（落点受 GOP / HLS 2s 分段限制）"
        else "精确 seek"
}
