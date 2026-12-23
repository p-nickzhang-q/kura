package com.kura.remote.player.cache

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.nio.file.Files

class DiskChunkCacheTest {

    private fun tempDir(): File = Files.createTempDirectory("kura-cache-test").toFile()

    private fun cleanup(dir: File) {
        dir.deleteRecursively()
    }

    private fun bytes(len: Int, start: Int = 0): ByteArray =
        ByteArray(len) { ((it + start) % 251).toByte() }

    private fun listChunkFiles(dir: File): List<String> =
        dir.listFiles()?.filter { it.name.endsWith(".chunk") }?.map { it.name }?.sorted() ?: emptyList()

    @Test
    fun putReadSlicesAndLastChunkBoundaries() {
        val dir = tempDir()
        try {
            val cache = DiskChunkCache(dir, "key1", fileSize = 10, chunkSize = 4, maxCacheBytes = 100)
            assertEquals(3L, cache.chunkCountForTest())
            assertEquals(4L, cache.chunkLength(0))
            assertEquals(4L, cache.chunkLength(1))
            assertEquals(2L, cache.chunkLength(2))
            assertEquals(0L, cache.chunkLength(3))
            // 长度不符不能提交
            val bad = cache.newTempFile(0)
            FileOutputStream(bad).use { it.write(ByteArray(3)) }
            assertFalse(cache.commitChunk(0, bad))
            assertFalse(bad.exists())

            val c0 = bytes(4, 1)
            val c1 = bytes(4, 5)
            val c2 = bytes(2, 9)
            assertTrue(cache.putChunk(0, c0))
            assertTrue(cache.putChunk(1, c1))
            assertTrue(cache.putChunk(2, c2))
            assertTrue(cache.hasChunk(0))
            assertTrue(cache.hasChunk(2))
            assertFalse(cache.hasChunk(9))
            assertEquals(10L, cache.totalCachedBytes())
            assertEquals(3, cache.cachedChunkCount())

            val out = ByteArrayOutputStream()
            assertEquals(4L, cache.readChunkSlice(0, 0, 4, out))
            assertTrue(out.toByteArray().contentEquals(c0))
            out.reset()
            assertEquals(2L, cache.readChunkSlice(2, 0, 2, out))
            assertTrue(out.toByteArray().contentEquals(c2))
            out.reset()
            assertEquals(2L, cache.readChunkSlice(1, 2, 10, out))
            assertTrue(out.toByteArray().contentEquals(byteArrayOf(c1[2], c1[3])))
            // 越界/缺失返回 -1 或 0
            assertEquals(-1L, cache.readChunkSlice(9, 0, 1, out))
            assertEquals(0L, cache.readChunkSlice(2, 2, 4, out))
            // 非法索引不提交
            val badIndex = cache.newTempFile(9)
            FileOutputStream(badIndex).use { it.write(ByteArray(2)) }
            assertFalse(cache.commitChunk(9, badIndex))
            cache.close()
        } finally {
            cleanup(dir)
        }
    }

    @Test
    fun lruEvictionRespectsCapacity() {
        val dir = tempDir()
        try {
            val cache = DiskChunkCache(dir, "lru", fileSize = 20, chunkSize = 4, maxCacheBytes = 8)
            assertTrue(cache.putChunk(0, bytes(4)))
            assertTrue(cache.putChunk(1, bytes(4, 1)))
            assertEquals(8L, cache.totalCachedBytes())
            // 读块 0 让它变最近使用, 再写入块 2 → 淘汰最久未用的块 1
            assertEquals(4L, cache.readChunkSlice(0, 0, 4, ByteArrayOutputStream()))
            assertTrue(cache.putChunk(2, bytes(4, 2)))
            assertEquals(8L, cache.totalCachedBytes())
            assertTrue(cache.hasChunk(0))
            assertFalse(cache.hasChunk(1))
            assertTrue(cache.hasChunk(2))
            // 再写块 3 → 淘汰块 0 (块 2 与块 3 最近写入)
            assertTrue(cache.putChunk(3, bytes(4, 3)))
            assertEquals(8L, cache.totalCachedBytes())
            assertFalse(cache.hasChunk(0))
            assertTrue(cache.hasChunk(2))
            assertTrue(cache.hasChunk(3))
            assertTrue(cache.cachedChunkCount() <= 2)
            cache.close()
        } finally {
            cleanup(dir)
        }
    }

    @Test
    fun evictOutsideDropsOldWindowButKeepsPinnedChunk() {
        val dir = tempDir()
        try {
            val cache = DiskChunkCache(dir, "win", fileSize = 20, chunkSize = 4, maxCacheBytes = 20)
            for (i in 0L..4L) assertTrue(cache.putChunk(i, bytes(4, i.toInt())))
            assertEquals(20L, cache.totalCachedBytes())
            // 读取块 2 期间触发全量淘汰: 块 2 被 pin 住不能被删
            val evicting = object : OutputStream() {
                var called = false
                override fun write(b: Int) {
                    if (!called) {
                        called = true
                        cache.evictOutside(1L, 0L)
                    }
                }

                override fun write(b: ByteArray, off: Int, len: Int) {
                    if (!called) {
                        called = true
                        cache.evictOutside(1L, 0L)
                    }
                }
            }
            assertEquals(4L, cache.readChunkSlice(2, 0, 4, evicting))
            // 块 2 在读取时被 pin, 仍然存在; 其他块已被删
            assertTrue(cache.hasChunk(2))
            assertFalse(cache.hasChunk(0))
            assertFalse(cache.hasChunk(1))
            assertFalse(cache.hasChunk(3))
            assertFalse(cache.hasChunk(4))
            // 读取结束后 pin 释放, 可正常被窗口淘汰
            assertTrue(cache.putChunk(0, bytes(4, 9)))
            assertEquals(4L, cache.evictOutside(2L, 2L))
            assertFalse(cache.hasChunk(0))
            assertTrue(cache.hasChunk(2))
            cache.close()
        } finally {
            cleanup(dir)
        }
    }

    @Test
    fun validateUpstreamInvalidatesOnEtagOrLastModifiedChangeWithoutTokenInMeta() {
        val dir = tempDir()
        try {
            val cache = DiskChunkCache(dir, "meta", fileSize = 8, chunkSize = 4, maxCacheBytes = 100)
            assertTrue(cache.putChunk(0, bytes(4)))
            assertTrue(cache.validateUpstream("\"etag-1\"", "Wed, 23 Dec 2026 00:00:00 GMT", "video/mp4"))
            assertTrue(cache.hasChunk(0))
            val meta = cache.metadata()
            assertEquals("\"etag-1\"", meta.etag)
            assertEquals("Wed, 23 Dec 2026 00:00:00 GMT", meta.lastModified)
            assertEquals("video/mp4", meta.contentType)
            // 相同 validator 不清空
            assertTrue(cache.validateUpstream("\"etag-1\"", "Wed, 23 Dec 2026 00:00:00 GMT", "video/mp4"))
            assertTrue(cache.hasChunk(0))
            // ETag 变化: 清空旧块
            assertFalse(cache.validateUpstream("\"etag-2\"", "Wed, 23 Dec 2026 00:00:00 GMT", "video/mp4"))
            assertFalse(cache.hasChunk(0))
            assertEquals(0L, cache.totalCachedBytes())
            // mtime 变化: 清空旧块
            assertTrue(cache.putChunk(0, bytes(4)))
            assertFalse(cache.validateUpstream("\"etag-2\"", "Thu, 24 Dec 2026 00:00:00 GMT", "video/mp4"))
            assertFalse(cache.hasChunk(0))
            cache.close()

            // meta 文件里不出现 token/URL
            val metaText = dir.listFiles()?.filter { it.name.endsWith(".meta") }?.joinToString("\n") { it.readText() } ?: ""
            assertFalse(metaText.contains("token"))
            assertFalse(metaText.contains("SUPER_SECRET"))
            assertFalse(metaText.contains("http"))
        } finally {
            cleanup(dir)
        }
    }

    @Test
    fun reopenLoadsChunksAndRejectsCorruptOrSizeMismatchedFiles() {
        val dir = tempDir()
        try {
            val cache1 = DiskChunkCache(dir, "reopen", fileSize = 10, chunkSize = 4, maxCacheBytes = 100)
            assertTrue(cache1.putChunk(0, bytes(4)))
            assertTrue(cache1.putChunk(2, bytes(2)))
            cache1.close()

            // 损坏块 (长度不对) 会被清掉, 正常块保留
            val corrupt = File(dir, "reopen.1.chunk")
            FileOutputStream(corrupt).use { it.write(ByteArray(3)) }
            val cache2 = DiskChunkCache(dir, "reopen", fileSize = 10, chunkSize = 4, maxCacheBytes = 100)
            assertTrue(cache2.hasChunk(0))
            assertFalse(cache2.hasChunk(1))
            assertFalse(corrupt.exists())
            assertTrue(cache2.hasChunk(2))
            assertEquals(6L, cache2.totalCachedBytes())
            cache2.close()

            // 大小变化: 同 key 但 fileSize 不匹配 → meta 失效, 清空块
            val cache3 = DiskChunkCache(dir, "reopen", fileSize = 11, chunkSize = 4, maxCacheBytes = 100)
            assertFalse(cache3.hasChunk(0))
            assertEquals(0L, cache3.totalCachedBytes())
            assertEquals(emptyList<String>(), listChunkFiles(dir))
            cache3.close()
        } finally {
            cleanup(dir)
        }
    }

    @Test
    fun globalBudgetEvictsOtherKeysBeforeExceedingCapacity() {
        val dir = tempDir()
        try {
            val a = DiskChunkCache(dir, "keyA", fileSize = 8, chunkSize = 4, maxCacheBytes = 8)
            assertTrue(a.putChunk(0, bytes(4)))
            assertTrue(a.putChunk(1, bytes(4, 1)))
            a.close()
            assertEquals(2, listChunkFiles(dir).size)

            val b = DiskChunkCache(dir, "keyB", fileSize = 8, chunkSize = 4, maxCacheBytes = 8)
            assertTrue(b.putChunk(0, bytes(4, 2)))
            assertTrue(b.putChunk(1, bytes(4, 3)))
            // 整个目录保持不超过 8 字节: 旧 keyA 的块被淘汰
            val totalDisk = dir.listFiles()?.filter { it.name.endsWith(".chunk") }?.sumOf { it.length() } ?: 0L
            assertTrue("disk total=$totalDisk", totalDisk <= 8L)
            assertTrue(b.hasChunk(0))
            assertTrue(b.hasChunk(1))
            assertFalse(listChunkFiles(dir).any { it.startsWith("keyA.") })
            b.close()
        } finally {
            cleanup(dir)
        }
    }

    @Test
    fun closeCleansTempFilesAndDisablesReads() {
        val dir = tempDir()
        try {
            val cache = DiskChunkCache(dir, "close", fileSize = 8, chunkSize = 4, maxCacheBytes = 100)
            assertTrue(cache.putChunk(0, bytes(4)))
            val temp = cache.newTempFile(1)
            FileOutputStream(temp).use { it.write(ByteArray(4)) }
            assertTrue(temp.isFile)
            cache.close()
            assertFalse(temp.exists())
            assertEquals(-1L, cache.readChunkSlice(0, 0, 4, ByteArrayOutputStream()))
            assertFalse(cache.hasChunk(0))
            assertFalse(cache.commitChunk(1, temp))
        } finally {
            cleanup(dir)
        }
    }
}

private fun DiskChunkCache.chunkCountForTest(): Long =
    com.kura.remote.logic.VlcCachePolicy.chunkCount(metadata().fileSize, metadata().chunkSize)
