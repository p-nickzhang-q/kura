package com.kura.remote.player.cache

import com.kura.remote.logic.VlcCachePolicy
import java.io.Closeable
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.io.RandomAccessFile
import java.util.Locale
import java.util.Properties

/**
 * 有界磁盘分块缓存 (ADR 0027)。
 *
 * - 目录结构: `<root>/<cacheKey>.meta` + `<root>/<cacheKey>.<chunkIndex>.chunk`;
 *   缓存键由 [VlcCachePolicy.cacheKey] 生成, **不含 token**, meta 也只存 size/etag/Last-Modified/Content-Type;
 * - 同一 key 的块按 LRU (读/写访问序号) 淘汰, 总字节数不超过 maxCacheBytes;
 *   其他 key 的旧块在需要空间时按文件修改时间从旧到新淘汰, 保证整个缓存目录有界;
 * - 块文件先写临时文件再原子改名, 未写完的块不会被读到; 读块时 pin 住避免被并发淘汰;
 * - 所有方法线程安全; 不持有长期文件句柄 (每次读写打开/关闭), close 只清理临时文件并置关闭标记。
 */
class DiskChunkCache(
    private val rootDir: File,
    val key: String,
    val fileSize: Long,
    val chunkSize: Long,
    private val maxCacheBytes: Long,
    private val log: (String, String) -> Unit = { _, _ -> },
) : Closeable {

    data class Metadata(
        val version: Int,
        val fileSize: Long,
        val chunkSize: Long,
        val etag: String?,
        val lastModified: String?,
        val contentType: String?,
    )

    private data class ChunkEntry(
        val index: Long,
        val length: Long,
        var lastAccess: Long,
    )

    private data class OtherChunk(
        val file: File,
        val length: Long,
    )

    private val lock = Any()
    private val metaFile = File(rootDir, "$key.meta")
    private val chunkCount = VlcCachePolicy.chunkCount(fileSize, chunkSize)
    private val chunks = HashMap<Long, ChunkEntry>()
    private val pins = HashMap<Long, Int>()
    private val otherChunks = ArrayList<OtherChunk>()
    private var otherBytes = 0L
    private var totalBytes = 0L
    private var accessSeq = 0L
    private var closed = false
    private var meta: Metadata

    init {
        if (!rootDir.exists() && !rootDir.mkdirs()) {
            throw IOException("cache dir unavailable")
        }
        if (!rootDir.isDirectory) throw IOException("cache dir is not a directory")
        cleanupAllTempFiles()
        val loaded = readMeta()
        if (loaded == null || loaded.version != VlcCachePolicy.CACHE_SCHEMA_VERSION ||
            loaded.fileSize != fileSize || loaded.chunkSize != chunkSize
        ) {
            deleteCurrentChunkFiles()
            meta = Metadata(
                version = VlcCachePolicy.CACHE_SCHEMA_VERSION,
                fileSize = fileSize,
                chunkSize = chunkSize,
                etag = null,
                lastModified = null,
                contentType = null,
            )
            writeMeta()
        } else {
            meta = loaded
        }
        loadCurrentChunks()
        loadOtherChunks()
        trimOtherKeysLocked()
        enforceCapacityLocked()
    }

    /* ---------- 元数据 ---------- */

    fun metadata(): Metadata = synchronized(lock) { meta }

    /**
     * 校验上游 ETag/Last-Modified 与本地 meta: 不一致说明源文件/配置变化, 清空当前 key 的块并更新 meta;
     * 一致时补齐缺失的元数据。返回 true 表示可继续使用现有块, false 表示已失效清空。
     */
    fun validateUpstream(etag: String?, lastModified: String?, contentType: String?): Boolean =
        synchronized(lock) {
            if (closed) return false
            val storedEtag = meta.etag?.takeIf { it.isNotBlank() }
            val storedLm = meta.lastModified?.takeIf { it.isNotBlank() }
            val newEtag = etag?.trim()?.takeIf { it.isNotEmpty() }
            val newLm = lastModified?.trim()?.takeIf { it.isNotEmpty() }
            val etagMismatch = storedEtag != null && newEtag != null && storedEtag != newEtag
            val lmMismatch = storedLm != null && newLm != null && storedLm != newLm
            val changed = etagMismatch || lmMismatch
            if (changed) {
                clearChunksLocked()
                log("CACHE_INVALIDATE", "reason=source-changed chunks=${chunkCount}")
            }
            val updated = meta.copy(
                etag = newEtag ?: meta.etag,
                lastModified = newLm ?: meta.lastModified,
                contentType = contentType?.trim()?.takeIf { it.isNotEmpty() } ?: meta.contentType,
            )
            if (updated != meta) {
                meta = updated
                writeMeta()
            }
            !changed
        }

    /* ---------- 块状态 / 读取 ---------- */

    fun chunkLength(index: Long): Long = VlcCachePolicy.chunkLength(index, fileSize, chunkSize)

    fun hasChunk(index: Long): Boolean = synchronized(lock) {
        if (closed) return false
        val entry = chunks[index] ?: return false
        val file = chunkFile(index)
        if (!file.isFile || file.length() != entry.length) {
            chunks.remove(index)
            totalBytes -= entry.length
            runCatching { file.delete() }
            return false
        }
        true
    }

    fun totalCachedBytes(): Long = synchronized(lock) { totalBytes }

    fun cachedChunkCount(): Int = synchronized(lock) { chunks.size }

    fun cachedChunkIndices(): Set<Long> = synchronized(lock) { chunks.keys.toSet() }

    /**
     * 把块内 [offsetInChunk, offsetInChunk + length) 直接写到 out; 返回实际写入字节数,
     * 块不存在/已失效返回 -1。读取期间 pin 住块, 防止被并发 LRU/窗口淘汰删除。
     */
    fun readChunkSlice(index: Long, offsetInChunk: Long, length: Long, out: OutputStream): Long {
        if (length <= 0L) return 0L
        synchronized(lock) {
            if (closed) return -1L
            val entry = chunks[index] ?: return -1L
            val file = chunkFile(index)
            if (!file.isFile || file.length() != entry.length) {
                chunks.remove(index)
                totalBytes -= entry.length
                runCatching { file.delete() }
                return -1L
            }
            entry.lastAccess = ++accessSeq
            pins[index] = (pins[index] ?: 0) + 1
        }
        var opened: RandomAccessFile? = null
        return try {
            val file = chunkFile(index)
            val raf = RandomAccessFile(file, "r")
            opened = raf
            val start = offsetInChunk.coerceAtLeast(0L)
            val maxLen = (file.length() - start).coerceAtLeast(0L)
            val want = minOf(length, maxLen)
            if (want <= 0L) return 0L
            raf.seek(start)
            val buffer = ByteArray(64 * 1024)
            var remaining = want
            var written = 0L
            while (remaining > 0L) {
                val toRead = minOf(buffer.size.toLong(), remaining).toInt()
                val read = raf.read(buffer, 0, toRead)
                if (read <= 0) break
                out.write(buffer, 0, read)
                written += read
                remaining -= read
            }
            written
        } catch (_: IOException) {
            -1L
        } finally {
            runCatching { opened?.close() }
            synchronized(lock) {
                val count = (pins[index] ?: 1) - 1
                if (count <= 0) pins.remove(index) else pins[index] = count
                runCatching { chunkFile(index).setLastModified(System.currentTimeMillis()) }
            }
        }
    }

    /** 为块写临时文件 (同一目录, 便于原子改名); 调用方写完必须 commitChunk 或删除。 */
    fun newTempFile(index: Long): File {
        val suffix = "${System.nanoTime()}-${Thread.currentThread().id}"
        return File(rootDir, "$key.$index.tmp-$suffix")
    }

    /** 提交临时文件为正式块; 校验长度/索引, 原子改名并触发 LRU/全局容量淘汰。 */
    fun commitChunk(index: Long, tempFile: File): Boolean {
        if (index < 0L || index >= chunkCount) {
            runCatching { tempFile.delete() }
            return false
        }
        val expected = chunkLength(index)
        if (!tempFile.isFile || tempFile.length() != expected) {
            runCatching { tempFile.delete() }
            return false
        }
        return synchronized(lock) {
            if (closed) {
                runCatching { tempFile.delete() }
                return@synchronized false
            }
            val target = chunkFile(index)
            if (target.exists() && !target.delete()) {
                runCatching { tempFile.delete() }
                return@synchronized false
            }
            if (!tempFile.renameTo(target)) {
                runCatching { tempFile.delete() }
                return@synchronized false
            }
            runCatching { target.setLastModified(System.currentTimeMillis()) }
            val previous = chunks[index]
            if (previous != null) totalBytes -= previous.length
            chunks[index] = ChunkEntry(index, expected, ++accessSeq)
            totalBytes += expected
            trimOtherKeysLocked()
            enforceCapacityLocked()
            true
        }
    }

    /** 测试/小数据用: 直接写入一块 (内部同样走临时文件 + commit)。 */
    fun putChunk(index: Long, bytes: ByteArray): Boolean {
        val temp = newTempFile(index)
        return try {
            FileOutputStream(temp).use { it.write(bytes) }
            commitChunk(index, temp)
        } catch (_: IOException) {
            runCatching { temp.delete() }
            false
        }
    }

    /* ---------- 淘汰 / 清理 ---------- */

    /** 区间淘汰: 删除窗口 [keepStartChunk, keepEndChunk] 之外且未 pin 的块; 返回释放字节数。 */
    fun evictOutside(keepStartChunk: Long, keepEndChunk: Long): Long = synchronized(lock) {
        if (closed) return 0L
        var freed = 0L
        val iterator = chunks.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            val idx = entry.key
            val keep = keepStartChunk <= keepEndChunk && idx in keepStartChunk..keepEndChunk
            if (keep) continue
            if ((pins[idx] ?: 0) > 0) continue
            val file = chunkFile(idx)
            runCatching { file.delete() }
            freed += entry.value.length
            totalBytes -= entry.value.length
            iterator.remove()
        }
        freed
    }

    fun enforceCapacity(): Long = synchronized(lock) { enforceCapacityLocked() }

    private fun enforceCapacityLocked(): Long {
        var freed = 0L
        val limit = maxCacheBytes.coerceAtLeast(0L)
        while (totalBytes > limit) {
            var victim: ChunkEntry? = null
            for (entry in chunks.values) {
                if ((pins[entry.index] ?: 0) > 0) continue
                if (victim == null || entry.lastAccess < victim.lastAccess) victim = entry
            }
            if (victim == null) break
            val file = chunkFile(victim.index)
            runCatching { file.delete() }
            chunks.remove(victim.index)
            totalBytes -= victim.length
            freed += victim.length
        }
        return freed
    }

    private fun trimOtherKeysLocked() {
        val limit = maxCacheBytes.coerceAtLeast(0L)
        var index = 0
        while (index < otherChunks.size && totalBytes + otherBytes > limit) {
            val other = otherChunks[index]
            runCatching { other.file.delete() }
            otherBytes -= other.length
            index += 1
        }
        if (index > 0) {
            otherChunks.subList(0, index).clear()
        }
    }

    private fun clearChunksLocked() {
        val iterator = chunks.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if ((pins[entry.key] ?: 0) > 0) continue
            runCatching { chunkFile(entry.key).delete() }
            totalBytes -= entry.value.length
            iterator.remove()
        }
        if (totalBytes < 0L) totalBytes = 0L
    }

    /* ---------- 初始化/文件辅助 ---------- */

    private fun chunkFile(index: Long): File = File(rootDir, "$key.$index.chunk")

    private fun deleteCurrentChunkFiles() {
        val prefix = "$key."
        val files = rootDir.listFiles() ?: return
        for (file in files) {
            val name = file.name
            if (name.startsWith(prefix) && (name.endsWith(".chunk") || name.contains(".tmp-"))) {
                runCatching { file.delete() }
            }
        }
    }

    private fun cleanupAllTempFiles() {
        val files = rootDir.listFiles() ?: return
        for (file in files) {
            if (file.isFile && file.name.contains(".tmp-")) {
                runCatching { file.delete() }
            }
        }
    }

    private fun loadCurrentChunks() {
        val prefix = "$key."
        val files = rootDir.listFiles() ?: return
        val valid = ArrayList<Pair<Long, File>>()
        for (file in files) {
            if (!file.isFile) continue
            val name = file.name
            if (!name.startsWith(prefix) || !name.endsWith(".chunk")) continue
            val middle = name.substring(prefix.length, name.length - ".chunk".length)
            val idx = middle.toLongOrNull()
            if (idx == null || idx < 0L || idx >= chunkCount || name != "$key.$idx.chunk") {
                runCatching { file.delete() }
                continue
            }
            val expected = chunkLength(idx)
            if (file.length() != expected) {
                runCatching { file.delete() }
                continue
            }
            valid += idx to file
        }
        valid.sortBy { it.second.lastModified() }
        for ((idx, file) in valid) {
            val len = file.length()
            chunks[idx] = ChunkEntry(idx, len, ++accessSeq)
            totalBytes += len
        }
    }

    private fun loadOtherChunks() {
        val files = rootDir.listFiles() ?: return
        val currentPrefix = "$key."
        val others = ArrayList<OtherChunk>()
        for (file in files) {
            if (!file.isFile || !file.name.endsWith(".chunk")) continue
            if (file.name.startsWith(currentPrefix)) continue
            val len = file.length()
            if (len <= 0L) {
                runCatching { file.delete() }
                continue
            }
            others += OtherChunk(file, len)
        }
        others.sortBy { it.file.lastModified() }
        otherChunks.clear()
        otherChunks.addAll(others)
        otherBytes = others.sumOf { it.length }
    }

    private fun readMeta(): Metadata? {
        if (!metaFile.isFile) return null
        return try {
            val props = Properties()
            FileInputStream(metaFile).use { props.load(it) }
            val version = props.getProperty("version")?.toIntOrNull() ?: return null
            val size = props.getProperty("fileSize")?.toLongOrNull() ?: return null
            val chunk = props.getProperty("chunkSize")?.toLongOrNull() ?: return null
            Metadata(
                version = version,
                fileSize = size,
                chunkSize = chunk,
                etag = props.getProperty("etag")?.takeIf { it.isNotBlank() },
                lastModified = props.getProperty("lastModified")?.takeIf { it.isNotBlank() },
                contentType = props.getProperty("contentType")?.takeIf { it.isNotBlank() },
            )
        } catch (_: Exception) {
            null
        }
    }

    private fun writeMeta() {
        val props = Properties()
        props.setProperty("version", meta.version.toString())
        props.setProperty("fileSize", meta.fileSize.toString())
        props.setProperty("chunkSize", meta.chunkSize.toString())
        meta.etag?.let { props.setProperty("etag", it.replace(Regex("[\\r\\n]"), " ")) }
        meta.lastModified?.let { props.setProperty("lastModified", it.replace(Regex("[\\r\\n]"), " ")) }
        meta.contentType?.let { props.setProperty("contentType", it.replace(Regex("[\\r\\n]"), " ")) }
        val temp = File(rootDir, "$key.meta.tmp-${System.nanoTime()}")
        try {
            FileOutputStream(temp).use { props.store(it, null) }
            if (metaFile.exists()) metaFile.delete()
            if (!temp.renameTo(metaFile)) {
                runCatching { temp.delete() }
            }
        } catch (_: IOException) {
            runCatching { temp.delete() }
        }
    }

    override fun close() {
        synchronized(lock) {
            if (closed) return
            closed = true
            // 清理当前 key 的未完成临时文件 (其他 key 的临时文件在下次 open 时清理)。
            val prefix = "$key."
            val files = rootDir.listFiles() ?: return
            for (file in files) {
                if (file.isFile && file.name.startsWith(prefix) && file.name.contains(".tmp-")) {
                    runCatching { file.delete() }
                }
            }
        }
    }

    fun describeState(): String = synchronized(lock) {
        String.format(
            Locale.US,
            "chunks=%d total=%d other=%d max=%d",
            chunks.size,
            totalBytes,
            otherBytes,
            maxCacheBytes,
        )
    }
}
