package com.kura.remote.player

import android.util.Log
import com.kura.remote.BuildConfig
import java.util.Locale

/**
 * 仅 DEBUG/测试构建开启的 `KuraPerf` logcat 计时 (ADR 0024 / ADR 0026)。
 *
 * 目的：主协调者在真机上用 `adb logcat -s KuraPerf` 就能看到 libVLC 的起播/seek、
 * 缓冲状态、首次时间回报/视频输出、错误与解码策略耗时，定位「网页流畅、安卓慢」的真实差异。
 *
 * 约束：
 * - [enabled] 默认取 `BuildConfig.DEBUG`，release 构建永远不打日志（调用仍为空操作）；
 * - 只记录毫秒时间戳、耗时、字节/毫秒数、路径枚举与位置/状态，不记录 URL、token、文件路径或媒体元数据；
 * - 每个事件一行 `KuraPerf` 标签，便于 logcat 过滤。
 */
object KuraPerf {
    const val TAG = "KuraPerf"

    @JvmField
    var enabled: Boolean = BuildConfig.DEBUG

    @Volatile
    private var activePathName: String = "NONE"

    /** 控制器记录当前尝试路径枚举(不含 URL/文件名)，事件按它归类 DIRECT/HLS。 */
    fun setActivePath(pathName: String) {
        activePathName = pathName.ifBlank { "NONE" }
    }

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

    private val URL_PATTERN = Regex("https?://\\S+", RegexOption.IGNORE_CASE)
    private val TOKEN_PATTERN = Regex("(?i)(token|auth|password|passwd|secret|key)=([^&\\s]+)")

    /** 脱敏异常文案: 去掉 URL 与 token/密钥参数, 折叠换行/制表符并截断。 */
    fun safeMessage(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val cleaned = raw
            .replace(URL_PATTERN, "<url>")
            .replace(TOKEN_PATTERN, "${'$'}1=<redacted>")
            .replace(Regex("[\\r\\n\\t]+"), " ")
            .trim()
        return cleaned.take(240)
    }

    /** 仅 DEBUG 日志用的异常描述 (class + 脱敏 message + 一层 cause); 不输出堆栈/URL/token。 */
    fun describeThrowable(t: Throwable): String {
        val sb = StringBuilder(t.javaClass.name)
        val message = safeMessage(t.message)
        if (message.isNotEmpty()) sb.append(": ").append(message)
        val cause = t.cause
        if (cause != null && cause !== t) {
            sb.append(" | cause=").append(cause.javaClass.name)
            val causeMessage = safeMessage(cause.message)
            if (causeMessage.isNotEmpty()) sb.append(": ").append(causeMessage)
        }
        return sb.toString().take(320)
    }
}
