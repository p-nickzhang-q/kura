package com.kura.remote.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VlcCachePolicyTest {

    private val config = VlcCachePolicy.VlcCacheConfig(
        chunkSizeBytes = 1_000,
        maxCacheBytes = 50_000,
        readAheadSec = 10.0,
        lookbackSec = 5.0,
        maxWindowBytes = 30_000,
        maxFetchBytes = 8_000,
    )

    @Test
    fun parseRangeHeaderCoversFullRangeSuffixOpenEndedAndInvalid() {
        assertEquals(VlcCachePolicy.RangeParseResult.Full, VlcCachePolicy.parseRangeHeader(null, 1000))
        assertEquals(VlcCachePolicy.RangeParseResult.Full, VlcCachePolicy.parseRangeHeader("  ", 1000))
        assertEquals(
            VlcCachePolicy.RangeParseResult.Range(0, 99),
            VlcCachePolicy.parseRangeHeader("bytes=0-99", 1000),
        )
        assertEquals(
            VlcCachePolicy.RangeParseResult.Range(100, 999),
            VlcCachePolicy.parseRangeHeader("bytes=100-", 1000),
        )
        assertEquals(
            VlcCachePolicy.RangeParseResult.Range(900, 999),
            VlcCachePolicy.parseRangeHeader("bytes=-100", 1000),
        )
        // 后缀大于文件大小 → 整个文件
        assertEquals(
            VlcCachePolicy.RangeParseResult.Range(0, 999),
            VlcCachePolicy.parseRangeHeader("bytes=-5000", 1000),
        )
        // 结束位置超过文件尾 → 钳到 size-1
        assertEquals(
            VlcCachePolicy.RangeParseResult.Range(990, 999),
            VlcCachePolicy.parseRangeHeader("bytes=990-99999", 1000),
        )
        assertEquals(
            VlcCachePolicy.RangeParseResult.Range(999, 999),
            VlcCachePolicy.parseRangeHeader("BYTES=999-999", 1000),
        )
        // 最后一块/最后一个字节
        assertEquals(
            VlcCachePolicy.RangeParseResult.Range(200_002, 200_002),
            VlcCachePolicy.parseRangeHeader("bytes=200002-", 200_003),
        )
    }

    @Test
    fun parseRangeHeaderRejectsMultiRangeAndOutOfBounds() {
        val invalid = listOf(
            "bytes=0-1,2-3",
            "bytes=-",
            "bytes=-0",
            "bytes=1000-",
            "bytes=1001-1002",
            "bytes=100-99",
            "items=0-1",
            "bytes=abc-def",
            "bytes=99999999999999999999999-",
        )
        for (header in invalid) {
            assertEquals(header, VlcCachePolicy.RangeParseResult.Invalid, VlcCachePolicy.parseRangeHeader(header, 1000))
        }
        assertEquals(VlcCachePolicy.RangeParseResult.Invalid, VlcCachePolicy.parseRangeHeader("bytes=0-0", 0))
        assertEquals(VlcCachePolicy.RangeParseResult.Invalid, VlcCachePolicy.parseRangeHeader("bytes=0-0", -5))
    }

    @Test
    fun ifRangeMatchesStrongEtagOrLastModifiedOnly() {
        val etag = "\"1f4-18b\""
        val lm = "Wed, 23 Dec 2026 00:00:00 GMT"
        assertFalse(VlcCachePolicy.ifRangeMatches(null, etag, lm))
        assertFalse(VlcCachePolicy.ifRangeMatches("", etag, lm))
        assertTrue(VlcCachePolicy.ifRangeMatches(etag, etag, lm))
        assertFalse(VlcCachePolicy.ifRangeMatches("W/$etag", etag, lm))
        assertFalse(VlcCachePolicy.ifRangeMatches("\"other\"", etag, lm))
        assertTrue(VlcCachePolicy.ifRangeMatches(lm, etag, lm))
        assertFalse(VlcCachePolicy.ifRangeMatches("Tue, 22 Dec 2026 00:00:00 GMT", etag, lm))
        assertFalse(VlcCachePolicy.ifRangeMatches(etag, null, null))
    }

    @Test
    fun computeWindowUsesBitrateCapsAndLookback() {
        // size=1,000,000, duration=100s → 10,000 B/s; 10s ahead = 100,000 但封顶 maxWindow 30,000;
        // lookback 5s = 50,000 但受 maxWindow 30,000 与 maxCache(50,000)-ahead(30,000)=20,000 限制。
        val win = VlcCachePolicy.computeWindow(1_000_000, 100.0, 50.0, config)
        assertEquals(500_000L, win.positionByte)
        assertEquals(30_000L, win.aheadBudgetBytes)
        assertEquals(20_000L, win.lookbackBudgetBytes)
        assertEquals(480_000L, win.windowStartByte)
        assertEquals(530_000L, win.windowEndByte)
        assertEquals(500_000L, win.prefetchStartByte)
        assertEquals(530_000L, win.prefetchEndByte)
        assertFalse(win.isEmpty)
    }

    @Test
    fun computeWindowClampsAtFileBoundariesAndHandlesUnknownDuration() {
        val start = VlcCachePolicy.computeWindow(1_000_000, 100.0, 0.0, config)
        assertEquals(0L, start.windowStartByte)
        assertEquals(30_000L, start.windowEndByte)

        val nearEnd = VlcCachePolicy.computeWindow(1_000_000, 100.0, 99.9, config)
        assertEquals(999_000L, nearEnd.positionByte)
        assertEquals(1_000_000L, nearEnd.windowEndByte)
        assertEquals(1_000_000L, nearEnd.prefetchEndByte)
        assertEquals(979_000L, nearEnd.windowStartByte)
        assertEquals(1_000L, VlcCachePolicy.contiguousCachedAheadBytes(nearEnd.positionByte, 1_000_000, 1_000) { true })
        assertEquals(0L, VlcCachePolicy.contiguousCachedAheadBytes(1_000_000L, 1_000_000, 1_000) { true })

        // 时长未知: 不换算秒数/回看; 前方按 maxWindow/缓存上限
        val unknown = VlcCachePolicy.computeWindow(1_000_000, 0.0, 50.0, config)
        assertEquals(0L, unknown.positionByte)
        assertEquals(0L, unknown.lookbackBudgetBytes)
        assertEquals(30_000L, unknown.windowEndByte)
        assertEquals(30_000L, unknown.aheadBudgetBytes)
        assertNull(VlcCachePolicy.aheadSeconds(10_000, 1_000_000, 0.0))

        val unknownHint = VlcCachePolicy.computeWindow(1_000_000, 0.0, 50.0, config, positionByteHint = 400_000)
        assertEquals(400_000L, unknownHint.positionByte)
        assertEquals(400_000L, unknownHint.windowStartByte)
        assertEquals(430_000L, unknownHint.windowEndByte)
    }

    @Test
    fun computeWindowNeverExceedsCacheLimit() {
        val tiny = config.copy(maxCacheBytes = 12_000, maxWindowBytes = 30_000)
        val win = VlcCachePolicy.computeWindow(1_000_000, 100.0, 50.0, tiny)
        assertTrue(win.aheadBudgetBytes <= 12_000)
        assertTrue(win.lookbackBudgetBytes >= 0)
        assertTrue(win.windowEndByte - win.windowStartByte <= 12_000)
        assertEquals(12_000L, win.aheadBudgetBytes)
        assertEquals(0L, win.lookbackBudgetBytes)

        val empty = VlcCachePolicy.computeWindow(0, 100.0, 0.0, config)
        assertTrue(empty.isEmpty)
    }

    @Test
    fun chunkRangeAndPrefetchRangeAlignToChunkBoundaries() {
        val win = VlcCachePolicy.CacheWindow(
            positionByte = 500,
            windowStartByte = 0,
            windowEndByte = 2_500,
            prefetchStartByte = 500,
            prefetchEndByte = 2_500,
            aheadBudgetBytes = 2_000,
            lookbackBudgetBytes = 500,
        )
        assertEquals(0L..2L, VlcCachePolicy.chunkRangeForWindow(win, 5_000, 1_000))
        // 预读从包含当前位置的块开始 (块 0), 到窗口末尾所在块 (块 2)
        assertEquals(0L..2L, VlcCachePolicy.prefetchChunkRange(win, 5_000, 1_000))
        val tail = win.copy(positionByte = 4_900, prefetchStartByte = 4_900, prefetchEndByte = 5_000)
        assertEquals(4L..4L, VlcCachePolicy.prefetchChunkRange(tail, 5_000, 1_000))
        assertNull(VlcCachePolicy.prefetchChunkRange(tail.copy(prefetchEndByte = 4_900), 5_000, 1_000))
        assertNull(VlcCachePolicy.chunkRangeForWindow(win.copy(windowEndByte = 0), 5_000, 1_000))
        assertEquals(5L, VlcCachePolicy.chunkCount(5_000, 1_000))
        assertEquals(6L, VlcCachePolicy.chunkCount(5_001, 1_000))
        assertEquals(1_000L, VlcCachePolicy.chunkLength(4, 5_001, 1_000))
        assertEquals(1L, VlcCachePolicy.chunkLength(5, 5_001, 1_000))
    }

    @Test
    fun contiguousCachedAheadStopsAtHolesAndChunkBoundaries() {
        val size = 250L
        val chunk = 100L
        val cachedAll = setOf(0L, 1L, 2L)
        assertEquals(250L, VlcCachePolicy.contiguousCachedAheadBytes(0, size, chunk) { it in cachedAll })
        assertEquals(200L, VlcCachePolicy.contiguousCachedAheadBytes(50, size, chunk) { it in cachedAll })
        // 当前位置在第 2 块内 (120), 块内从 120 到 199 = 80, 末块 200..249 = 50
        assertEquals(130L, VlcCachePolicy.contiguousCachedAheadBytes(120, size, chunk) { it in cachedAll })
        // 块 0 缺失: 从 50 起前方连续为 0
        assertEquals(0L, VlcCachePolicy.contiguousCachedAheadBytes(50, size, chunk) { it in setOf(1L, 2L) })
        // 块 1 缓存但块 2 缺失: 从 150 起只能算到 199
        assertEquals(50L, VlcCachePolicy.contiguousCachedAheadBytes(150, size, chunk) { it in setOf(1L) })
        // 空洞: 块 0 后缺块 1, 不能跨到块 2
        assertEquals(100L, VlcCachePolicy.contiguousCachedAheadBytes(0, size, chunk) { it in setOf(0L, 2L) })
        assertEquals(0L, VlcCachePolicy.contiguousCachedAheadBytes(250, size, chunk) { true })
        assertEquals(0L, VlcCachePolicy.contiguousCachedAheadBytes(10, 0, chunk) { true })
    }

    @Test
    fun aheadSecondsIsHonestAboutUnknownDuration() {
        assertEquals(3.0, VlcCachePolicy.aheadSeconds(300, 1_000, 10.0)!!, 0.0001)
        assertEquals(0.0, VlcCachePolicy.aheadSeconds(0, 1_000, 10.0)!!, 0.0001)
        assertNull(VlcCachePolicy.aheadSeconds(300, 1_000, 0.0))
        assertNull(VlcCachePolicy.aheadSeconds(300, 0, 10.0))
        assertNull(VlcCachePolicy.aheadSeconds(300, 1_000, Double.NaN))
    }

    @Test
    fun cacheKeyExcludesTokenAndChangesWithFileSizeSourceAndConfig() {
        val base = "http://192.168.31.243:48620"
        val key = VlcCachePolicy.cacheKey(base, 7, 312_000_000, config)
        assertEquals(key, VlcCachePolicy.cacheKey(base, 7, 312_000_000, config.copy()))
        assertTrue(key.startsWith("k"))
        assertEquals(33, key.length)
        assertNotEquals(key, VlcCachePolicy.cacheKey(base, 8, 312_000_000, config))
        assertNotEquals(key, VlcCachePolicy.cacheKey(base, 7, 312_000_001, config))
        assertNotEquals(key, VlcCachePolicy.cacheKey("http://192.168.31.244:48620", 7, 312_000_000, config))
        assertNotEquals(key, VlcCachePolicy.cacheKey(base, 7, 312_000_000, config.copy(chunkSizeBytes = 2_000)))
        assertNotEquals(key, VlcCachePolicy.cacheKey(base, 7, 312_000_000, config.copy(maxCacheBytes = 60_000)))
        assertNotEquals(key, VlcCachePolicy.cacheKey(base, 7, 312_000_000, config.copy(readAheadSec = 20.0)))

        val secret = "SUPER_SECRET_TOKEN_999"
        val dirtyBase = "http://user:$secret@192.168.31.243:48620/path?token=$secret#frag"
        val sanitized = VlcCachePolicy.sanitizeBaseUrl(dirtyBase)
        assertEquals("http://192.168.31.243:48620", sanitized)
        val dirtyKey = VlcCachePolicy.cacheKey(dirtyBase, 7, 312_000_000, config)
        assertEquals(key, dirtyKey)
        assertFalse(dirtyKey.contains(secret))
        assertFalse(dirtyKey.contains("token"))
        assertFalse(VlcCachePolicy.configFingerprint(config).contains(secret))
    }

    @Test
    fun strategyLabelsAndFormattingAreReadableWithoutSecrets() {
        val label = VlcCachePolicy.strategyLabel()
        assertTrue(label.contains("本地磁盘缓存代理"))
        assertTrue(label.contains("分块 1 MB"))
        assertTrue(label.contains("预读 90 秒 / 回看 30 秒"))
        assertTrue(label.contains("窗口上限 128 MB"))
        assertTrue(label.contains("磁盘上限 512 MB"))
        assertEquals("1 MB", VlcCachePolicy.formatBytes(1024L * 1024))
        assertEquals("1.5 MB", VlcCachePolicy.formatBytes(1024L * 1024 + 512L * 1024))
        assertEquals("64 KB", VlcCachePolicy.formatBytes(64L * 1024))
        assertEquals("512 B", VlcCachePolicy.formatBytes(512))
        assertEquals("90", VlcCachePolicy.formatSeconds(90.0))
        assertEquals("1.5", VlcCachePolicy.formatSeconds(1.5))

        assertEquals("mp4", VlcCachePolicy.extensionForFileName("VLOG 001.MP4"))
        assertEquals("mkv", VlcCachePolicy.extensionForFileName("abc.mkv"))
        assertEquals("mp4", VlcCachePolicy.extensionForFileName("weird.exe"))
        assertEquals("mp4", VlcCachePolicy.extensionForFileName(null))
        assertEquals("video/mp4", VlcCachePolicy.contentTypeForExtension("mp4"))
        assertEquals("video/x-matroska", VlcCachePolicy.contentTypeForExtension("MKV"))
        assertEquals("application/octet-stream", VlcCachePolicy.contentTypeForExtension("bin"))
    }
}
