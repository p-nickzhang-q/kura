package com.kura.remote.player

import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.common.util.UnstableApi
import com.kura.remote.BuildConfig
import java.util.IdentityHashMap
import java.util.Locale

/**
 * 仅 DEBUG/测试构建开启的 `KuraPerf` logcat 计时（ADR 0024）。
 *
 * 目的：主协调者在真机上用 `adb logcat -s KuraPerf` 就能看到起播/seek 重建、
 * 缓冲状态、首帧、HTTP 首字节与吞吐耗时，定位「网页流畅、安卓慢」的真实差异。
 *
 * 约束：
 * - [enabled] 默认取 `BuildConfig.DEBUG`，release 构建永远不打日志（调用仍为空操作）；
 * - 只记录毫秒时间戳、耗时、字节数、路径枚举与位置/状态，不记录 URL、token、文件路径或媒体元数据；
 * - 每个事件一行 `KuraPerf` 标签，便于 logcat 过滤。
 */
@OptIn(UnstableApi::class)
object KuraPerf {
    const val TAG = "KuraPerf"

    @JvmField
    var enabled: Boolean = BuildConfig.DEBUG

    @Volatile
    private var activePathName: String = "NONE"

    /** 控制器记录当前尝试路径枚举(不含 URL/文件名)，HTTP 事件按它归类 HLS/流式/原画。 */
    fun setActivePath(pathName: String) {
        activePathName = pathName.ifBlank { "NONE" }
    }

    private data class TransferState(
        val startedNanos: Long,
        val position: Long,
        var bytes: Long = 0L,
        var firstLogged: Boolean = false,
    )

    private val lock = Any()
    private val transfers = IdentityHashMap<DataSource, TransferState>()

    fun log(event: String, detail: String = "") {
        if (!enabled) return
        val line = if (detail.isEmpty()) {
            "${System.currentTimeMillis()} $event"
        } else {
            "${System.currentTimeMillis()} $event $detail"
        }
        try {
            Log.i(TAG, line)
        } catch (_: Throwable) {
            // logcat 不可用不影响播放
        }
    }

    fun sec(value: Double): String =
        if (!value.isFinite()) "nan" else String.format(Locale.US, "%.3f", value)

    fun ms(value: Double): String = String.format(Locale.US, "%.1f", value)

    /** Media3 `TransferListener`：统计每次 HTTP 传输的首字节延迟与总字节/耗时（不记录 URI）。 */
    val transferListener: TransferListener = object : TransferListener {
        override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) = Unit

        override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
            if (!enabled) return
            synchronized(lock) {
                transfers[source] = TransferState(System.nanoTime(), dataSpec.position)
            }
            log("HTTP_START", "path=$activePathName network=$isNetwork pos=${dataSpec.position} length=${dataSpec.length}")
        }

        override fun onBytesTransferred(
            source: DataSource,
            dataSpec: DataSpec,
            isNetwork: Boolean,
            bytesTransferred: Int,
        ) {
            if (!enabled) return
            var state: TransferState?
            var first = false
            synchronized(lock) {
                state = transfers[source]
                val current = state
                if (current != null) {
                    current.bytes += bytesTransferred.toLong()
                    if (!current.firstLogged) {
                        current.firstLogged = true
                        first = true
                    }
                }
            }
            if (first) {
                val current = state ?: return
                val elapsedMs = (System.nanoTime() - current.startedNanos) / 1_000_000.0
                log(
                    "HTTP_FIRST_BYTE",
                    "path=$activePathName bytes=$bytesTransferred elapsedMs=${ms(elapsedMs)} pos=${current.position}",
                )
            }
        }

        override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
            if (!enabled) return
            val state = synchronized(lock) { transfers.remove(source) } ?: return
            val elapsedMs = (System.nanoTime() - state.startedNanos) / 1_000_000.0
            log(
                "HTTP_END",
                "path=$activePathName bytes=${state.bytes} elapsedMs=${ms(elapsedMs)} pos=${state.position}",
            )
        }
    }
}
