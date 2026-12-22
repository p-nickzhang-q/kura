package com.kura.remote.logic

import com.kura.remote.data.ServerCapabilities
import java.net.URI
import java.net.URLEncoder
import java.util.Locale

/** 安卓播放页宿主模式：新端走内嵌 embed 网页播放器，旧端回退现有普通网页。 */
enum class WebPlayerMode {
    EMBED,
    LEGACY_PAGE,
}

/** Android JS 桥只接受白名单事件与有限数字，避免把任意页面字符串写入 logcat。 */
data class SafeBridgeEvent(
    val type: String,
    val value: Double,
)

/**
 * 网页播放器宿主纯逻辑 (ADR 0025)：
 * - URL 构造与参数编码 (token 仍在 query，不拼进标题/日志/错误)；
 * - 旧端兼容决策；
 * - 同源导航校验；
 * - KuraAndroid 桥参数白名单与可读错误文案。
 * 不依赖 Android 框架，便于 JVM 单测。
 */
object WebPlayerLogic {
    const val EMBED_READY_TIMEOUT_MS = 15_000L
    const val ALLOWED_ITEM_KEY_MAX = 256

    private val ALLOWED_BRIDGE_EVENTS = setOf("ready", "playing", "first_frame", "seek")
    private val ALLOWED_BRIDGE_ERRORS = setOf("params", "item", "network", "media", "file")

    /** 旧端 /api/capabilities 缺 embedPlayer 字段(null) 时回退普通网页，不能白屏等桥。 */
    fun chooseMode(capabilities: ServerCapabilities?): WebPlayerMode =
        if (capabilities?.embedPlayer == true) WebPlayerMode.EMBED else WebPlayerMode.LEGACY_PAGE

    /** 只在 URL query 末尾追加 token；item 走 query，含特殊字符时百分号编码。 */
    fun buildEmbedUrl(
        baseUrl: String,
        token: String,
        itemKey: String,
        fileId: Int? = null,
        startSec: Double = 0.0,
        autoplay: Boolean = true,
    ): String? {
        val key = itemKey.trim()
        if (key.isEmpty() || key.length > ALLOWED_ITEM_KEY_MAX) return null
        if (baseUrl.isBlank() || token.isBlank()) return null
        val parts = ArrayList<String>()
        parts += "embed=1"
        parts += "item=" + percentEncode(key)
        if (fileId != null && fileId > 0) parts += "file=" + fileId
        val start = if (startSec.isFinite() && startSec >= 0.0) startSec else 0.0
        parts += "start=" + String.format(Locale.US, "%.3f", start)
        parts += "autoplay=" + if (autoplay) "1" else "0"
        return authUrl(baseUrl, token, "/?" + parts.joinToString("&"))
    }

    /** 旧版电脑端：加载现有普通网页并定位到条目 #item=<key>，让用户手动点击网页播放。 */
    fun buildLegacyUrl(baseUrl: String, token: String, itemKey: String): String? {
        val key = itemKey.trim()
        if (key.isEmpty() || key.length > ALLOWED_ITEM_KEY_MAX) return null
        if (baseUrl.isBlank() || token.isBlank()) return null
        return authUrl(baseUrl, token, "/") + "#item=" + percentEncode(key)
    }

    /** 同源校验：scheme/host/有效端口一致，且只接受 http/https。 */
    fun isSameOrigin(url: String?, baseUrl: String): Boolean {
        if (url.isNullOrBlank()) return false
        val target = parseHttpUri(url) ?: return false
        val allowed = parseHttpUri(baseUrl) ?: return false
        return target.scheme.equals(allowed.scheme, ignoreCase = true) &&
            target.host.equals(allowed.host, ignoreCase = true) &&
            effectivePort(target) == effectivePort(allowed)
    }

    private fun parseHttpUri(raw: String): URI? {
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (uri.host.isNullOrBlank()) return null
        if (!uri.userInfo.isNullOrBlank()) return null
        return uri
    }

    private fun effectivePort(uri: URI): Int {
        if (uri.port > 0) return uri.port
        return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    }

    fun sanitizeBridgeOrientation(mode: String?): String? = when (mode?.trim()?.lowercase(Locale.ROOT)) {
        "landscape" -> "landscape"
        "portrait", "unlock" -> "portrait"
        else -> null
    }

    fun sanitizeBridgeError(code: String?): String? {
        val normalized = code?.trim()?.lowercase(Locale.ROOT) ?: return null
        return if (normalized in ALLOWED_BRIDGE_ERRORS) normalized else null
    }

    fun sanitizeBridgeEvent(type: String?, value: Double): SafeBridgeEvent? {
        val normalized = type?.trim()?.lowercase(Locale.ROOT) ?: return null
        if (normalized !in ALLOWED_BRIDGE_EVENTS) return null
        if (!value.isFinite() || value < 0.0) return null
        return SafeBridgeEvent(normalized, value)
    }

    /** 页面桥错误码 -> 可读中文；不包含 URL/token。 */
    fun bridgeErrorMessage(code: String): String = when (code) {
        "params" -> "播放页参数不合法，请返回详情重试"
        "item" -> "无法从电脑端加载条目信息，请稍后重试"
        "network" -> "网络连接中断，请检查手机与电脑在同一 Wi-Fi"
        "file" -> "找不到指定的视频文件，可能已移动或尚未登记"
        "media" -> "网页播放器无法播放这个文件，可重试或改用原生播放器"
        else -> "网页播放器加载失败，可重试或改用原生播放器"
    }

    /** 页面加载失败/桥超时文案（只带错误类别/HTTP 状态码，不带 URL 或 token）。 */
    fun loadErrorMessage(reason: String): String = when (reason) {
        "timeout" -> "网页播放器未在 15 秒内就绪，请检查电脑端 Kura 与 Wi-Fi 后重试"
        "network" -> "网页加载失败：无法连接电脑端 Kura，请确认同一 Wi-Fi 且电脑端已开启"
        "http" -> "网页加载失败：电脑端返回错误，请检查地址/token 或升级电脑端 Kura 后重试"
        "render" -> "网页渲染进程异常退出，请重试或改用原生播放器"
        "webview" -> "系统 WebView 不可用或初始化失败，请改用原生播放器或更新 Android System WebView"
        "blocked" -> "已拦截非电脑端 Kura 地址的跳转"
        else -> "网页播放器加载失败，可重试或改用原生播放器"
    }

    fun loadErrorMessageForHttp(statusCode: Int): String = when (statusCode) {
        404 -> "网页加载失败（HTTP 404）：地址或 token 不正确，或电脑端版本过旧"
        503 -> "网页加载失败（HTTP 503）：电脑端暂时不可用，请稍后重试"
        else -> "网页加载失败（HTTP $statusCode），请检查电脑端 Kura 后重试"
    }

    private fun percentEncode(value: String): String =
        URLEncoder.encode(value, "UTF-8").replace("+", "%20")
}
