package com.kura.remote.logic

import java.net.URI
import java.security.MessageDigest
import java.util.Locale

/**
 * libVLC 直连本地缓存代理的策略与纯逻辑 (ADR 0027)。
 *
 * 真机实测 (vivo V2183A, H264 1080p MP4 312MB/7m38s, 局域网):
 * - libVLC 直连 `/video/:id` 的 `network-caching=15s` 只是 VLC 内部网络缓冲,
 *   不是可随机本地 seek 的媒体缓存; 04:25 拖到 05:30 需要约 4.4s 重新缓冲。
 * - 因此直连源改走本机 127.0.0.1 回环缓存代理: 代理按块落盘缓存原文件,
 *   围绕播放点提前预读 (默认 90s, 封顶 128MB 或缓存上限), 保留少量回看 (30s),
 *   seek 到已缓存区间直接由本地磁盘响应; 窗口外的 seek 回源并按新窗口重建预读。
 *
 * 本文件只放常量/纯函数/数据结构, 不依赖 Android 或 libVLC, 由 JVM 单测覆盖;
 * `com.kura.remote.player.cache.*` 负责磁盘块与本地 HTTP 代理。
 */
object VlcCachePolicy {
    const val CACHE_DIR_NAME = "vlc-cache"
    const val CACHE_SCHEMA_VERSION = 1

    const val DEFAULT_CHUNK_BYTES = 1L * 1024 * 1024
    const val DEFAULT_MAX_CACHE_BYTES = 512L * 1024 * 1024
    const val DEFAULT_READ_AHEAD_SEC = 90.0
    const val DEFAULT_LOOKBACK_SEC = 30.0
    const val DEFAULT_MAX_WINDOW_BYTES = 128L * 1024 * 1024
    const val DEFAULT_MAX_FETCH_BYTES = 8L * 1024 * 1024
    const val DEFAULT_SOURCE_READY_TIMEOUT_MS = 5_000L
    const val DEFAULT_CONNECT_TIMEOUT_MS = 5_000
    const val DEFAULT_READ_TIMEOUT_MS = 15_000

    /** 磁盘块缓存与预读窗口参数 (测试可注入更小值, 默认见上)。 */
    data class VlcCacheConfig(
        val chunkSizeBytes: Long = DEFAULT_CHUNK_BYTES,
        val maxCacheBytes: Long = DEFAULT_MAX_CACHE_BYTES,
        val readAheadSec: Double = DEFAULT_READ_AHEAD_SEC,
        val lookbackSec: Double = DEFAULT_LOOKBACK_SEC,
        val maxWindowBytes: Long = DEFAULT_MAX_WINDOW_BYTES,
        val maxFetchBytes: Long = DEFAULT_MAX_FETCH_BYTES,
        val sourceReadyTimeoutMs: Long = DEFAULT_SOURCE_READY_TIMEOUT_MS,
        val connectTimeoutMs: Int = DEFAULT_CONNECT_TIMEOUT_MS,
        val readTimeoutMs: Int = DEFAULT_READ_TIMEOUT_MS,
    )

    val defaultConfig: VlcCacheConfig = VlcCacheConfig()

    /** 播放点周围的缓存窗口 (字节区间均为左闭右开)。 */
    data class CacheWindow(
        val positionByte: Long,
        val windowStartByte: Long,
        val windowEndByte: Long,
        val prefetchStartByte: Long,
        val prefetchEndByte: Long,
        val aheadBudgetBytes: Long,
        val lookbackBudgetBytes: Long,
    ) {
        val isEmpty: Boolean get() = windowEndByte <= windowStartByte
    }

    /**
     * 缓存键: 不含 token。由 baseUrl (去掉 userinfo/query/fragment)、fileId、文件大小与缓存配置指纹
     * 共同决定; 源文件 mtime/ETag/Last-Modified 变化在代理启动校验上游时比对并清空当前键的块。
     */
    fun cacheKey(baseUrl: String, fileId: Int, size: Long, config: VlcCacheConfig = defaultConfig): String {
        val material = buildString {
            append("v").append(CACHE_SCHEMA_VERSION)
            append("|").append(sanitizeBaseUrl(baseUrl))
            append("|").append(fileId)
            append("|").append(size)
            append("|").append(configFingerprint(config))
        }
        return "k" + sha256Hex(material).take(32)
    }

    fun configFingerprint(config: VlcCacheConfig): String =
        "chunk=${config.chunkSizeBytes};maxCache=${config.maxCacheBytes};ahead=${config.readAheadSec};" +
            "lookback=${config.lookbackSec};maxWindow=${config.maxWindowBytes};maxFetch=${config.maxFetchBytes}"

    /** 只保留 scheme://host[:port], 去掉路径/query/fragment/userinfo, 防止 token 混入缓存键/日志。 */
    fun sanitizeBaseUrl(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val uri = runCatching { URI(trimmed) }.getOrNull()
        if (uri != null && !uri.scheme.isNullOrBlank() && !uri.host.isNullOrBlank()) {
            val scheme = uri.scheme.lowercase(Locale.ROOT)
            val host = uri.host.lowercase(Locale.ROOT)
            val port = if (uri.port > 0) ":${uri.port}" else ""
            return "$scheme://$host$port"
        }
        // URI 解析失败时也尽量去掉 query/fragment/userinfo。
        return trimmed
            .substringBefore('?')
            .substringBefore('#')
            .substringAfterLast('@')
    }

    /**
     * 计算播放点周围的缓存窗口:
     * - 时长已知时按字节码率 (size/duration) 换算: 前方 readAheadSec 秒 (封顶 maxWindowBytes 与缓存上限),
     *   后方 lookbackSec 秒; 总窗口不超过缓存上限;
     * - 时长未知时前方按 maxWindowBytes/缓存上限, 后方 0, 不伪造秒数。
     */
    fun computeWindow(
        size: Long,
        durationSec: Double,
        positionSec: Double,
        config: VlcCacheConfig = defaultConfig,
        positionByteHint: Long? = null,
    ): CacheWindow {
        val safeSize = if (size > 0L) size else 0L
        if (safeSize == 0L) return CacheWindow(0, 0, 0, 0, 0, 0, 0)
        val dur = if (durationSec.isFinite() && durationSec > 0.0) durationSec else 0.0
        val posRaw = if (positionSec.isFinite()) positionSec.coerceAtLeast(0.0) else 0.0
        val posSec = if (dur > 0.0) posRaw.coerceAtMost(dur) else posRaw
        val posByte = when {
            dur > 0.0 -> (safeSize.toDouble() * (posSec / dur)).toLong().coerceIn(0L, safeSize)
            positionByteHint != null -> positionByteHint.coerceIn(0L, safeSize)
            else -> 0L
        }
        val maxCache = config.maxCacheBytes.coerceAtLeast(0L)
        val maxWindow = config.maxWindowBytes.coerceAtLeast(0L)
        val bytesPerSec = if (dur > 0.0) safeSize.toDouble() / dur else 0.0
        val aheadRaw = if (bytesPerSec > 0.0) {
            ceilToLong(config.readAheadSec.coerceAtLeast(0.0) * bytesPerSec)
        } else {
            maxWindow
        }
        val aheadBudget = minOf(aheadRaw, maxWindow, maxCache).coerceAtLeast(0L)
        val lookbackRaw = if (bytesPerSec > 0.0) {
            ceilToLong(config.lookbackSec.coerceAtLeast(0.0) * bytesPerSec)
        } else {
            0L
        }
        val lookbackBudget = minOf(
            lookbackRaw,
            maxWindow,
            (maxCache - aheadBudget).coerceAtLeast(0L),
        ).coerceAtLeast(0L)
        val windowStart = (posByte - lookbackBudget).coerceAtLeast(0L)
        val windowEnd = minOf(safeSize, safeAdd(posByte, aheadBudget))
        val prefetchStart = posByte.coerceAtMost(safeSize)
        val prefetchEnd = windowEnd.coerceAtLeast(prefetchStart)
        return CacheWindow(
            positionByte = posByte,
            windowStartByte = windowStart,
            windowEndByte = windowEnd,
            prefetchStartByte = prefetchStart,
            prefetchEndByte = prefetchEnd,
            aheadBudgetBytes = aheadBudget,
            lookbackBudgetBytes = lookbackBudget,
        )
    }

    fun chunkCount(size: Long, chunkSize: Long): Long {
        if (size <= 0L || chunkSize <= 0L) return 0L
        return size / chunkSize + if (size % chunkSize == 0L) 0L else 1L
    }

    fun chunkLength(index: Long, size: Long, chunkSize: Long): Long {
        if (size <= 0L || chunkSize <= 0L || index < 0L) return 0L
        val count = chunkCount(size, chunkSize)
        if (index >= count) return 0L
        val start = index * chunkSize
        return minOf(chunkSize, size - start).coerceAtLeast(0L)
    }

    fun chunkIndexForByte(byteOffset: Long, chunkSize: Long): Long {
        if (byteOffset <= 0L || chunkSize <= 0L) return 0L
        return byteOffset / chunkSize
    }

    /** 窗口覆盖的块索引范围 (含首尾); 空窗口返回 null。 */
    fun chunkRangeForWindow(window: CacheWindow, size: Long, chunkSize: Long): LongRange? {
        if (size <= 0L || chunkSize <= 0L || window.isEmpty) return null
        val count = chunkCount(size, chunkSize)
        if (count <= 0L) return null
        val first = chunkIndexForByte(window.windowStartByte, chunkSize).coerceIn(0L, count - 1)
        val last = chunkIndexForByte(window.windowEndByte - 1L, chunkSize).coerceIn(0L, count - 1)
        return if (last < first) null else first..last
    }

    fun prefetchChunkRange(window: CacheWindow, size: Long, chunkSize: Long): LongRange? {
        if (size <= 0L || chunkSize <= 0L) return null
        val count = chunkCount(size, chunkSize)
        if (count <= 0L) return null
        val startByte = window.prefetchStartByte.coerceIn(0L, size)
        val endByte = window.prefetchEndByte.coerceIn(0L, size)
        if (endByte <= startByte) return null
        val first = chunkIndexForByte(startByte, chunkSize).coerceIn(0L, count - 1)
        val last = chunkIndexForByte(endByte - 1L, chunkSize).coerceIn(0L, count - 1)
        return if (last < first) null else first..last
    }

    /**
     * 可靠计算「从当前位置起连续已缓存的前方字节数」:
     * 当前块未缓存或下一块缺失即停止, 不跨越空洞估算; 只读块存在性, 不访问网络。
     */
    fun contiguousCachedAheadBytes(
        positionByte: Long,
        size: Long,
        chunkSize: Long,
        isCached: (Long) -> Boolean,
    ): Long {
        if (size <= 0L || chunkSize <= 0L) return 0L
        val start = positionByte.coerceIn(0L, size)
        if (start >= size) return 0L
        var pos = start
        var index = chunkIndexForByte(pos, chunkSize)
        var offsetInChunk = pos - index * chunkSize
        var total = 0L
        val count = chunkCount(size, chunkSize)
        while (index < count) {
            if (!isCached(index)) break
            val len = chunkLength(index, size, chunkSize)
            val avail = len - offsetInChunk
            if (avail <= 0L) break
            total += avail
            pos += avail
            index += 1L
            offsetInChunk = 0L
        }
        return total.coerceAtMost(size - start)
    }

    /** 前方已缓存秒数: 只有时长有效且字节码率可算时才给出, 否则 null (诚实未知)。 */
    fun aheadSeconds(cachedAheadBytes: Long, size: Long, durationSec: Double): Double? {
        if (size <= 0L || !durationSec.isFinite() || durationSec <= 0.0) return null
        if (cachedAheadBytes <= 0L) return 0.0
        val bytesPerSec = size.toDouble() / durationSec
        if (bytesPerSec <= 0.0) return null
        return cachedAheadBytes.toDouble() / bytesPerSec
    }

    /* ---------- Range / 条件请求 (与 packages/core/src/lan.ts 的单区间口径对齐) ---------- */

    sealed class RangeParseResult {
        data object Full : RangeParseResult()
        data class Range(val start: Long, val endInclusive: Long) : RangeParseResult()
        data object Invalid : RangeParseResult()
    }

    private val RANGE_PATTERN = Regex("^bytes=(\\d*)-(\\d*)$", RegexOption.IGNORE_CASE)

    /**
     * 解析单区间 `Range: bytes=...`:
     * - 缺失/空 → Full;
     * - `bytes=start-end` / `bytes=start-` / `bytes=-suffix` → Range (end 钳到 size-1);
     * - 多区间、非法、start >= size、size<=0 → Invalid (代理返回 416)。
     */
    fun parseRangeHeader(header: String?, size: Long): RangeParseResult {
        if (header == null) return RangeParseResult.Full
        val trimmed = header.trim()
        if (trimmed.isEmpty()) return RangeParseResult.Full
        val match = RANGE_PATTERN.matchEntire(trimmed) ?: return RangeParseResult.Invalid
        val rawStart = match.groupValues[1]
        val rawEnd = match.groupValues[2]
        if (rawStart.isEmpty() && rawEnd.isEmpty()) return RangeParseResult.Invalid
        if (size <= 0L) return RangeParseResult.Invalid
        if (rawStart.isEmpty()) {
            val suffix = rawEnd.toLongOrNull() ?: return RangeParseResult.Invalid
            if (suffix <= 0L) return RangeParseResult.Invalid
            val start = if (suffix >= size) 0L else size - suffix
            return RangeParseResult.Range(start, size - 1L)
        }
        val start = rawStart.toLongOrNull() ?: return RangeParseResult.Invalid
        if (start < 0L || start >= size) return RangeParseResult.Invalid
        if (rawEnd.isEmpty()) return RangeParseResult.Range(start, size - 1L)
        val endRaw = rawEnd.toLongOrNull() ?: return RangeParseResult.Invalid
        if (endRaw < start) return RangeParseResult.Invalid
        return RangeParseResult.Range(start, minOf(endRaw, size - 1L))
    }

    /** If-Range: 只支持强 ETag 与 Last-Modified 字符串精确匹配; 不匹配时忽略 Range 返回完整 200。 */
    fun ifRangeMatches(ifRange: String?, etag: String?, lastModified: String?): Boolean {
        if (ifRange.isNullOrBlank()) return false
        val trimmed = ifRange.trim()
        if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) return false
        if (trimmed.startsWith("\"")) {
            return !etag.isNullOrBlank() && trimmed == etag.trim()
        }
        return !lastModified.isNullOrBlank() && trimmed == lastModified.trim()
    }

    /* ---------- 内容类型 / 扩展名 / 展示文案 ---------- */

    private val EXTENSION_CONTENT_TYPES: Map<String, String> = mapOf(
        "mp4" to "video/mp4",
        "m4v" to "video/mp4",
        "mkv" to "video/x-matroska",
        "webm" to "video/webm",
        "avi" to "video/x-msvideo",
        "wmv" to "video/x-ms-wmv",
        "mov" to "video/quicktime",
        "ts" to "video/mp2t",
        "m2ts" to "video/mp2t",
        "flv" to "video/x-flv",
        "rmvb" to "application/vnd.rn-realmedia-vbr",
        "rm" to "application/vnd.rn-realmedia",
        "mpg" to "video/mpeg",
        "mpeg" to "video/mpeg",
    )

    fun extensionForFileName(name: String?): String {
        val raw = name?.substringAfterLast('.', "")?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (raw.isEmpty() || raw.length > 5 || !raw.all { it.isLetterOrDigit() }) return "mp4"
        return if (raw in EXTENSION_CONTENT_TYPES) raw else "mp4"
    }

    fun contentTypeForExtension(extension: String?): String {
        val ext = extension?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return EXTENSION_CONTENT_TYPES[ext] ?: "application/octet-stream"
    }

    fun formatBytes(bytes: Long): String {
        val b = bytes.coerceAtLeast(0L)
        if (b >= 1024L * 1024 * 1024) {
            return String.format(Locale.US, "%.1f GB", b / (1024.0 * 1024 * 1024))
        }
        if (b >= 1024L * 1024) {
            val mb = b / (1024.0 * 1024)
            return if (b % (1024L * 1024) == 0L) "${b / (1024L * 1024)} MB" else String.format(Locale.US, "%.1f MB", mb)
        }
        if (b >= 1024L) {
            val kb = b / 1024.0
            return if (b % 1024L == 0L) "${b / 1024L} KB" else String.format(Locale.US, "%.1f KB", kb)
        }
        return "$b B"
    }

    fun formatSeconds(value: Double): String {
        if (!value.isFinite() || value < 0.0) return "0"
        return if (value == Math.floor(value)) value.toLong().toString() else String.format(Locale.US, "%.1f", value)
    }

    fun strategyLabel(config: VlcCacheConfig = defaultConfig): String =
        "本地磁盘缓存代理（分块 ${formatBytes(config.chunkSizeBytes)}，预读 ${formatSeconds(config.readAheadSec)} 秒 / " +
            "回看 ${formatSeconds(config.lookbackSec)} 秒，窗口上限 ${formatBytes(config.maxWindowBytes)}，" +
            "磁盘上限 ${formatBytes(config.maxCacheBytes)}）"

    /** 播放信息面板的本地缓存诊断快照 (纯数据, 由代理计算; 不含 URL/token/本地路径)。 */
    data class CacheDiagnostics(
        val ready: Boolean = false,
        val strategyLabel: String = "",
        val cachedAheadBytes: Long? = null,
        val cachedAheadSec: Double? = null,
        val totalCachedBytes: Long = 0L,
        val maxCacheBytes: Long = 0L,
        val windowStartByte: Long? = null,
        val windowEndByte: Long? = null,
        val fileSize: Long? = null,
        val servedHitBytes: Long = 0L,
        val servedMissBytes: Long = 0L,
        val upstreamBytes: Long = 0L,
        val prefetchBytes: Long = 0L,
        val upstreamRequests: Long = 0L,
    )

    fun cacheRangeText(cache: CacheDiagnostics?): String {
        if (cache == null) return "未知（缓存代理未运行）"
        if (!cache.ready) return "未知（尚未建立缓存窗口）"
        val aheadBytes = cache.cachedAheadBytes
        if (aheadBytes == null) return "未知（无法读取本地缓存状态）"
        val aheadText = if (cache.cachedAheadSec != null) {
            "${String.format(Locale.US, "%.1f", cache.cachedAheadSec)} 秒（${formatBytes(aheadBytes)}）"
        } else {
            "${formatBytes(aheadBytes)}（时长未知，无法换算秒数）"
        }
        return "前方已缓存 $aheadText；已缓存 ${formatBytes(cache.totalCachedBytes)} / 上限 ${formatBytes(cache.maxCacheBytes)}"
    }

    fun cacheTrafficText(cache: CacheDiagnostics?): String {
        if (cache == null) return "未知（缓存代理未运行）"
        if (!cache.ready) return "未知（尚未建立缓存窗口）"
        return "本地命中 ${formatBytes(cache.servedHitBytes)} / 回源 ${formatBytes(cache.servedMissBytes)}" +
            "（回源请求 ${cache.upstreamRequests} 次，预读 ${formatBytes(cache.prefetchBytes)}）"
    }

    private fun ceilToLong(value: Double): Long {
        if (!value.isFinite() || value <= 0.0) return 0L
        if (value >= Long.MAX_VALUE.toDouble()) return Long.MAX_VALUE
        return Math.ceil(value).toLong()
    }

    private fun safeAdd(a: Long, b: Long): Long {
        if (b <= 0L) return a
        return if (a > Long.MAX_VALUE - b) Long.MAX_VALUE else a + b
    }

    private fun sha256Hex(text: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(digest.size * 2)
        for (byte in digest) {
            sb.append(String.format(Locale.US, "%02x", byte.toInt() and 0xFF))
        }
        return sb.toString()
    }
}
