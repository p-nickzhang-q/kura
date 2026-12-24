package com.kura.remote.player.cache

import com.kura.remote.logic.VlcCachePolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URLDecoder
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class VlcCacheProxyTest {

    /* ---------- 测试工具 ---------- */

    private data class RawResponse(
        val status: Int,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private data class RecordedRequest(
        val method: String,
        val path: String,
        val query: String,
        val range: String?,
        val headers: Map<String, String>,
    )

    private class UpstreamStub(private val data: ByteArray) : Closeable {
        @Volatile var failStatus: Int? = null
        @Volatile var forceNoHead = false
        @Volatile var delayBeforeGetBodyMs = 0L
        @Volatile var chunkDelayMs = 0L
        @Volatile var truncateBodyAt: Int? = null
        @Volatile var etag: String? = "\"test-etag\""
        @Volatile var lastModified: String? = "Wed, 23 Dec 2026 00:00:00 GMT"
        @Volatile var contentType: String = "video/mp4"

        val requests = CopyOnWriteArrayList<RecordedRequest>()
        val firstGetLatch = CountDownLatch(1)
        val disconnectedLatch = CountDownLatch(1)
        val clientDisconnected = AtomicBoolean(false)
        val port: Int get() = server.localPort
        val baseUrl: String get() = "http://127.0.0.1:$port"

        private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val closed = AtomicBoolean(false)
        private val threads = CopyOnWriteArrayList<Thread>()

        init {
            Thread({
                while (!closed.get()) {
                    val socket = try {
                        server.accept()
                    } catch (_: IOException) {
                        break
                    }
                    val t = Thread({ handle(socket) }, "test-upstream-conn")
                    t.isDaemon = true
                    threads.add(t)
                    t.start()
                }
            }, "test-upstream-accept").apply {
                isDaemon = true
                start()
            }
        }

        fun getRequests(): List<RecordedRequest> = requests.filter { it.method == "GET" }
        fun resetRequests() {
            requests.clear()
            firstGetLatch.countDown()
        }

        private fun handle(socket: Socket) {
            try {
                socket.soTimeout = 5_000
                val input = BufferedInputStream(socket.getInputStream())
                val out = socket.getOutputStream()
                val requestLine = readHttpLine(input) ?: return
                val parts = requestLine.split(' ')
                if (parts.size < 2) return
                val method = parts[0].uppercase()
                val target = parts[1]
                val headers = HashMap<String, String>()
                while (true) {
                    val line = readHttpLine(input) ?: break
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0) headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                }
                val path = target.substringBefore('?')
                val query = target.substringAfter('?', "")
                requests.add(RecordedRequest(method, path, query, headers["range"], headers))
                if (method == "GET") firstGetLatch.countDown()

                val fail = failStatus
                if (fail != null) {
                    writeHead(out, fail, emptyMap())
                    return
                }
                if (method == "HEAD") {
                    if (forceNoHead) {
                        writeHead(out, 405, emptyMap())
                        return
                    }
                    val h = LinkedHashMap<String, String>()
                    h["Content-Length"] = data.size.toString()
                    h["Accept-Ranges"] = "bytes"
                    h["Content-Type"] = contentType
                    etag?.let { h["ETag"] = it }
                    lastModified?.let { h["Last-Modified"] = it }
                    writeHead(out, 200, h)
                    return
                }
                if (method != "GET") {
                    writeHead(out, 405, emptyMap())
                    return
                }
                if (delayBeforeGetBodyMs > 0) Thread.sleep(delayBeforeGetBodyMs)
                val rangeHeader = headers["range"]
                var start = 0L
                var end = data.size.toLong() - 1L
                var isRange = false
                if (rangeHeader != null) {
                    val m = Regex("^bytes=(\\d+)-(\\d+)$", RegexOption.IGNORE_CASE).matchEntire(rangeHeader.trim())
                    if (m == null) {
                        writeHead(out, 416, mapOf("Content-Range" to "bytes */${data.size}"))
                        return
                    }
                    start = m.groupValues[1].toLong()
                    end = m.groupValues[2].toLong().coerceAtMost(data.size.toLong() - 1L)
                    if (start < 0 || start >= data.size || end < start) {
                        writeHead(out, 416, mapOf("Content-Range" to "bytes */${data.size}"))
                        return
                    }
                    isRange = true
                }
                val length = end - start + 1L
                val h = LinkedHashMap<String, String>()
                h["Content-Length"] = length.toString()
                h["Accept-Ranges"] = "bytes"
                h["Content-Type"] = contentType
                if (isRange) h["Content-Range"] = "bytes $start-$end/${data.size}"
                etag?.let { h["ETag"] = it }
                lastModified?.let { h["Last-Modified"] = it }
                writeHead(out, if (isRange) 206 else 200, h)
                var remaining = length
                var pos = start.toInt()
                val truncate = truncateBodyAt
                var written = 0
                val chunkSize = 8 * 1024
                try {
                    while (remaining > 0) {
                        if (chunkDelayMs > 0) Thread.sleep(chunkDelayMs)
                        if (truncate != null && written >= truncate) break
                        var toWrite = minOf(chunkSize.toLong(), remaining).toInt()
                        if (truncate != null) toWrite = minOf(toWrite, truncate - written)
                        if (toWrite <= 0) break
                        out.write(data, pos, toWrite)
                        out.flush()
                        pos += toWrite
                        remaining -= toWrite
                        written += toWrite
                    }
                } catch (_: IOException) {
                    clientDisconnected.set(true)
                    disconnectedLatch.countDown()
                }
            } catch (_: Throwable) {
                // 测试 stub 连接异常不影响其它连接
            } finally {
                runCatching { socket.close() }
            }
        }

        private fun writeHead(out: java.io.OutputStream, status: Int, headers: Map<String, String>) {
            val sb = StringBuilder()
            sb.append("HTTP/1.1 ").append(status).append(' ').append(if (status == 200) "OK" else "Error").append("\r\n")
            for ((k, v) in headers) sb.append(k).append(": ").append(v).append("\r\n")
            sb.append("Connection: close\r\n\r\n")
            out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
            out.flush()
        }

        override fun close() {
            closed.set(true)
            runCatching { server.close() }
            for (t in threads) t.interrupt()
        }
    }

    private fun rawRequest(
        method: String,
        url: String,
        headers: Map<String, String> = emptyMap(),
        timeoutMs: Int = 8_000,
    ): RawResponse {
        val uri = URI(url)
        val socket = Socket()
        try {
            socket.connect(InetSocketAddress(uri.host, uri.port), 3_000)
            socket.soTimeout = timeoutMs
            val out = socket.getOutputStream()
            val path = if (uri.rawQuery != null) "${uri.rawPath}?${uri.rawQuery}" else uri.rawPath
            val sb = StringBuilder()
            sb.append(method).append(' ').append(path).append(" HTTP/1.1\r\n")
            sb.append("Host: ").append(uri.host).append(':').append(uri.port).append("\r\n")
            sb.append("Connection: close\r\n")
            for ((k, v) in headers) sb.append(k).append(": ").append(v).append("\r\n")
            sb.append("\r\n")
            out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
            out.flush()
            val input = BufferedInputStream(socket.getInputStream())
            val statusLine = readHttpLine(input) ?: error("no status line")
            val status = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: error("bad status: $statusLine")
            val respHeaders = HashMap<String, String>()
            while (true) {
                val line = readHttpLine(input) ?: break
                if (line.isEmpty()) break
                val idx = line.indexOf(':')
                if (idx > 0) {
                    respHeaders[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                }
            }
            val expected = respHeaders["content-length"]?.toLongOrNull()
            val body = if (method == "HEAD") ByteArray(0) else readBody(input, expected)
            return RawResponse(status, respHeaders, body)
        } finally {
            runCatching { socket.close() }
        }
    }

    private fun readBody(input: InputStream, expected: Long?): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        if (expected == null) {
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                out.write(buffer, 0, read)
            }
            return out.toByteArray()
        }
        var remaining = expected
        while (remaining > 0) {
            val read = try {
                input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
            } catch (_: SocketTimeoutException) {
                -1
            }
            if (read < 0) break
            out.write(buffer, 0, read)
            remaining -= read
        }
        return out.toByteArray()
    }

    private fun makeData(size: Int, seed: Int = 0): ByteArray =
        ByteArray(size) { ((it * 31 + seed * 17 + 7) % 251).toByte() }

    private fun tempDir(): File = Files.createTempDirectory("kura-proxy-test").toFile()

    private fun awaitUntil(timeoutMs: Long = 6_000, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(10)
        }
        return condition()
    }

    private fun source(stub: UpstreamStub, data: ByteArray, durationSec: Double, initialPos: Double, token: String = "TOKEN_SECRET_abc123") =
        UpstreamSource(
            baseUrl = stub.baseUrl,
            token = token,
            fileId = 7,
            expectedSize = data.size.toLong(),
            durationSec = durationSec,
            initialPositionSec = initialPos,
            contentTypeHint = "video/mp4",
            extensionHint = "mp4",
        )

    private fun noPrefetchConfig(chunkBytes: Long = 65_536L): VlcCachePolicy.VlcCacheConfig =
        VlcCachePolicy.VlcCacheConfig(
            chunkSizeBytes = chunkBytes,
            maxCacheBytes = 4L * 1024 * 1024,
            readAheadSec = 0.0,
            lookbackSec = 0.0,
            maxWindowBytes = 4L * 1024 * 1024,
            maxFetchBytes = chunkBytes,
            sourceReadyTimeoutMs = 3_000L,
            connectTimeoutMs = 1_000,
            readTimeoutMs = 2_000,
        )

    /* ---------- 用例 ---------- */

    @Test
    fun headRangeMissThenHitSuffixTail416And404() {
        val data = makeData(200_003, 1)
        val stub = UpstreamStub(data)
        val root = tempDir()
        val logs = CopyOnWriteArrayList<String>()
        val config = noPrefetchConfig()
        val proxy = VlcCacheProxy(config, root, source(stub, data, 10.0, 0.0)) { event, detail ->
            logs.add("$event $detail")
        }
        try {
            proxy.start()
            val local = proxy.localUrl
            assertTrue(awaitUntil { proxy.snapshot().ready })
            // 验证阶段只发 HEAD
            assertEquals(1, stub.requests.size)
            assertEquals("HEAD", stub.requests[0].method)
            assertEquals("/video/7", stub.requests[0].path)
            assertTrue(URLDecoder.decode(stub.requests[0].query, "UTF-8").contains("token=TOKEN_SECRET_abc123"))

            // HEAD: 本地快速响应, 不再回源
            val head = rawRequest("HEAD", local)
            assertEquals(200, head.status)
            assertEquals(data.size.toString(), head.headers["content-length"])
            assertEquals("bytes", head.headers["accept-ranges"])
            assertEquals("video/mp4", head.headers["content-type"])
            assertTrue(head.body.isEmpty())
            assertEquals(1, stub.requests.size)

            // 首次 GET Range: 未命中回源, 返回 206/Content-Range/精确字节
            stub.resetRequests()
            val first = rawRequest("GET", local, mapOf("Range" to "bytes=0-999"))
            assertEquals(206, first.status)
            assertEquals("bytes 0-999/${data.size}", first.headers["content-range"])
            assertEquals("bytes", first.headers["accept-ranges"])
            assertEquals("1000", first.headers["content-length"])
            assertTrue(first.body.contentEquals(data.copyOfRange(0, 1000)))
            assertEquals(1, stub.getRequests().size)

            // 同一区间再次请求: 命中本地, 不再发上游 GET
            val hit = rawRequest("GET", local, mapOf("Range" to "bytes=0-999"))
            assertEquals(206, hit.status)
            assertTrue(hit.body.contentEquals(data.copyOfRange(0, 1000)))
            assertEquals(1, stub.getRequests().size)

            // 后缀区间 (-100): 回源尾块, 精确返回最后 100 字节; 再次命中
            val suffix = rawRequest("GET", local, mapOf("Range" to "bytes=-100"))
            assertEquals(206, suffix.status)
            assertEquals("bytes ${data.size - 100}-${data.size - 1}/${data.size}", suffix.headers["content-range"])
            assertTrue(suffix.body.contentEquals(data.copyOfRange(data.size - 100, data.size)))
            assertEquals(2, stub.getRequests().size)
            val suffixHit = rawRequest("GET", local, mapOf("Range" to "bytes=-100"))
            assertEquals(206, suffixHit.status)
            assertTrue(suffixHit.body.contentEquals(data.copyOfRange(data.size - 100, data.size)))
            assertEquals(2, stub.getRequests().size)

            // 最后一个字节 (尾块边界): 命中已缓存尾块
            val lastByte = rawRequest("GET", local, mapOf("Range" to "bytes=${data.size - 1}-"))
            assertEquals(206, lastByte.status)
            assertEquals(1, lastByte.body.size)
            assertEquals(data[data.size - 1], lastByte.body[0])
            assertEquals("bytes ${data.size - 1}-${data.size - 1}/${data.size}", lastByte.headers["content-range"])
            assertEquals(2, stub.getRequests().size)

            // 跨块区间且下一块未缓存: 精确拼接
            val cross = rawRequest("GET", local, mapOf("Range" to "bytes=65530-65545"))
            assertEquals(206, cross.status)
            assertTrue(cross.body.contentEquals(data.copyOfRange(65530, 65546)))
            assertEquals(3, stub.getRequests().size)

            // 完整 GET (无 Range): 200 + 全量字节; 补齐中间缺块
            val full = rawRequest("GET", local)
            assertEquals(200, full.status)
            assertEquals(data.size.toString(), full.headers["content-length"])
            assertFalse(full.headers.containsKey("content-range"))
            assertEquals(data.size, full.body.size)
            assertTrue(full.body.contentEquals(data))

            // If-Range 不匹配: 忽略 Range 返回完整 200
            val ifRange = rawRequest(
                "GET",
                local,
                mapOf("Range" to "bytes=0-9", "If-Range" to "\"other\""),
            )
            assertEquals(200, ifRange.status)
            assertEquals(data.size, ifRange.body.size)
            assertTrue(ifRange.body.contentEquals(data))

            // 416: 越界/多区间非法
            val before416 = stub.requests.size
            val badStart = rawRequest("GET", local, mapOf("Range" to "bytes=${data.size}-"))
            assertEquals(416, badStart.status)
            assertEquals("bytes */${data.size}", badStart.headers["content-range"])
            assertEquals("0", badStart.headers["content-length"])
            val multi = rawRequest("GET", local, mapOf("Range" to "bytes=0-1,2-3"))
            assertEquals(416, multi.status)
            // 416 不需要回源
            assertEquals(before416, stub.requests.size)

            // 错误路径 404 / 方法 405
            val wrongPath = rawRequest("GET", "${proxy.localUrl}-wrong")
            assertEquals(404, wrongPath.status)
            val post = rawRequest("POST", local)
            assertEquals(405, post.status)
            assertEquals("GET, HEAD", post.headers["allow"])

            // 日志与本地 URL 不含 token
            assertFalse(local.contains("TOKEN_SECRET"))
            assertFalse(local.contains("token"))
            assertTrue(logs.any { it.startsWith("CACHE_PROXY_READY") })
            assertTrue(logs.any { it.startsWith("CACHE_REQUEST") })
            assertNoSecrets(logs.joinToString("\n"))
        } finally {
            proxy.close()
            stub.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun prefetchWindowMovesOnSeekWhileTailProbeDoesNotMoveIt() {
        val data = makeData(400_000, 2)
        val stub = UpstreamStub(data)
        val root = tempDir()
        val logs = CopyOnWriteArrayList<String>()
        val config = VlcCachePolicy.VlcCacheConfig(
            chunkSizeBytes = 65_536,
            maxCacheBytes = 4L * 1024 * 1024,
            readAheadSec = 4.0,
            lookbackSec = 2.0,
            maxWindowBytes = 200_000,
            maxFetchBytes = 131_072,
            sourceReadyTimeoutMs = 3_000L,
            connectTimeoutMs = 1_000,
            readTimeoutMs = 2_000,
        )
        val proxy = VlcCacheProxy(config, root, source(stub, data, 20.0, 0.0)) { event, detail ->
            logs.add("$event $detail")
        }
        try {
            proxy.start()
            val local = proxy.localUrl
            assertTrue(awaitUntil { proxy.snapshot().ready })
            // 400_000/20s = 20_000 B/s; 4s ahead = 80_000; 窗口 0..80_000 -> 块 0,1
            assertTrue(awaitUntil { (proxy.snapshot().cachedAheadBytes ?: 0) >= 80_000 })
            val beforeTail = proxy.snapshot()
            assertEquals(0L, beforeTail.windowStartByte)
            assertEquals(80_000L, beforeTail.windowEndByte)
            assertTrue(beforeTail.cachedAheadSec!! > 0.0)

            // 尾部 moov 探测: 正确返回但不移动预读窗口
            val tail = rawRequest("GET", local, mapOf("Range" to "bytes=${data.size - 512}-${data.size - 1}"))
            assertEquals(206, tail.status)
            assertTrue(tail.body.contentEquals(data.copyOfRange(data.size - 512, data.size)))
            val afterTail = proxy.snapshot()
            assertEquals(beforeTail.windowStartByte, afterTail.windowStartByte)
            assertEquals(beforeTail.windowEndByte, afterTail.windowEndByte)

            // 窗口内 seek/读取: 本地命中, 不回源
            stub.resetRequests()
            val inWindow = rawRequest("GET", local, mapOf("Range" to "bytes=0-9999"))
            assertEquals(206, inWindow.status)
            assertTrue(inWindow.body.contentEquals(data.copyOfRange(0, 10_000)))
            assertEquals(0, stub.getRequests().size)

            // 窗口外 seek 到 15s → positionByte=300_000; 窗口 260_000..380_000 (块 4,5 预读; 块 3 保留范围)
            proxy.updatePlaybackPosition(15.0, 20.0, "SEEK")
            val afterSeek = proxy.snapshot()
            assertEquals(260_000L, afterSeek.windowStartByte)
            assertEquals(380_000L, afterSeek.windowEndByte)
            // 旧窗口块 0/1 已被区间淘汰
            val chunkFilesAfterSeek = root.listFiles()?.filter { it.name.endsWith(".chunk") } ?: emptyList()
            assertFalse(chunkFilesAfterSeek.any { it.name.endsWith(".0.chunk") })
            assertFalse(chunkFilesAfterSeek.any { it.name.endsWith(".1.chunk") })
            // 新窗口后台预读 (块 4,5; 从当前位置 300_000 起连续前方 >= 80_000 字节)
            assertTrue(awaitUntil { (proxy.snapshot().cachedAheadBytes ?: 0) >= 80_000 })
            stub.resetRequests()
            val seekHit = rawRequest("GET", local, mapOf("Range" to "bytes=300000-309999"))
            assertEquals(206, seekHit.status)
            assertTrue(seekHit.body.contentEquals(data.copyOfRange(300_000, 310_000)))
            assertEquals(0, stub.getRequests().size)
            assertTrue(proxy.snapshot().servedHitBytes >= 10_000L)

            // 旧窗口已被淘汰: 再读旧区间需要回源重建
            val oldRange = rawRequest("GET", local, mapOf("Range" to "bytes=0-999"))
            assertEquals(206, oldRange.status)
            assertTrue(oldRange.body.contentEquals(data.copyOfRange(0, 1_000)))
            assertEquals(1, stub.getRequests().size)
            assertTrue(logs.any { it.contains("CACHE_WINDOW") && it.contains("reason=SEEK") })
            assertTrue(logs.any { it.startsWith("CACHE_UPSTREAM") && it.contains("reason=prefetch") })
            assertNoSecrets(logs.joinToString("\n"))
        } finally {
            proxy.close()
            stub.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun prefetchReportsBytesAndTokenNeverLeaksIntoLogsUrlKeyOrDisk() {
        val data = makeData(300_000, 3)
        val stub = UpstreamStub(data)
        val root = tempDir()
        val logs = CopyOnWriteArrayList<String>()
        val token = "TOKEN_SECRET_abc123"
        val config = VlcCachePolicy.VlcCacheConfig(
            chunkSizeBytes = 65_536,
            maxCacheBytes = 4L * 1024 * 1024,
            readAheadSec = 4.0,
            lookbackSec = 2.0,
            maxWindowBytes = 200_000,
            maxFetchBytes = 131_072,
            sourceReadyTimeoutMs = 3_000L,
            connectTimeoutMs = 1_000,
            readTimeoutMs = 2_000,
        )
        val proxy = VlcCacheProxy(config, root, source(stub, data, 15.0, 0.0, token)) { event, detail ->
            logs.add("$event $detail")
        }
        try {
            proxy.start()
            val local = proxy.localUrl
            assertTrue(awaitUntil { proxy.snapshot().ready })
            assertTrue(awaitUntil { (proxy.snapshot().cachedAheadBytes ?: 0) >= 80_000 })
            val snap = proxy.snapshot()
            assertTrue(snap.ready)
            assertEquals(config.maxCacheBytes, snap.maxCacheBytes)
            assertTrue(snap.strategyLabel.contains("本地磁盘缓存代理"))
            assertTrue(snap.totalCachedBytes >= 80_000)
            assertTrue(snap.cachedAheadBytes != null && snap.cachedAheadBytes!! >= 80_000)
            assertNotNull(snap.cachedAheadSec)
            assertTrue(snap.cachedAheadSec!! > 0.0)
            assertTrue(snap.prefetchBytes > 0)
            assertTrue(snap.upstreamBytes > 0)
            assertTrue(snap.upstreamRequests > 0)
            assertTrue(logs.any { it.startsWith("CACHE_UPSTREAM") && it.contains("reason=prefetch") })

            // 命中统计: 重置上游请求后读取已预读区间
            val upstreamHead = stub.requests.firstOrNull { it.method == "HEAD" }
            assertNotNull(upstreamHead)
            assertTrue(URLDecoder.decode(upstreamHead!!.query, "UTF-8").contains("token=$token"))
            assertEquals("/video/7", upstreamHead.path)
            stub.resetRequests()
            val hit = rawRequest("GET", local, mapOf("Range" to "bytes=0-4999"))
            assertEquals(206, hit.status)
            assertEquals(0, stub.getRequests().size)
            val afterHit = proxy.snapshot()
            assertEquals(5_000L, afterHit.servedHitBytes)
            assertEquals(0L, afterHit.servedMissBytes)

            // 本地 URL / 日志 / 缓存目录文件名 / meta 都不含 token 或上游 URL
            assertTrue(local.startsWith("http://127.0.0.1:"))
            assertFalse(local.contains(token))
            assertFalse(local.contains("token="))
            val logText = logs.joinToString("\n")
            assertFalse(logText.contains(token))
            assertFalse(logText.contains("token="))
            assertFalse(logText.contains("http://"))
            assertFalse(logText.contains("/video/"))
            val fileNames = root.listFiles()?.map { it.name } ?: emptyList()
            assertTrue(fileNames.isNotEmpty())
            assertFalse(fileNames.any { it.contains(token) || it.contains("token") })
            for (file in root.listFiles()?.toList() ?: emptyList()) {
                val text = runCatching { file.readText() }.getOrDefault("")
                assertFalse(text.contains(token))
                assertFalse(text.contains("token"))
                assertFalse(text.contains("http"))
            }
            // 只有上游请求携带 token (且只存在 query 中); 本地 URL/日志/缓存都没有
            assertTrue(URLDecoder.decode(upstreamHead.query, "UTF-8").contains("token=$token"))
        } finally {
            proxy.close()
            stub.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun concurrentIdenticalRangeRequestsMergeIntoSingleUpstreamFetch() {
        val data = makeData(100_000, 4)
        val stub = UpstreamStub(data)
        stub.delayBeforeGetBodyMs = 250
        val root = tempDir()
        val logs = CopyOnWriteArrayList<String>()
        val config = noPrefetchConfig()
        val proxy = VlcCacheProxy(config, root, source(stub, data, 10.0, 0.0)) { event, detail ->
            logs.add("$event $detail")
        }
        try {
            proxy.start()
            val local = proxy.localUrl
            assertTrue(awaitUntil { proxy.snapshot().ready })
            stub.resetRequests()
            val barrier = CountDownLatch(1)
            val results = arrayOfNulls<RawResponse>(2)
            val errors = CopyOnWriteArrayList<Throwable>()
            val threads = (0 until 2).map { i ->
                Thread {
                    try {
                        barrier.await(2, TimeUnit.SECONDS)
                        results[i] = rawRequest("GET", local, mapOf("Range" to "bytes=0-65535"))
                    } catch (t: Throwable) {
                        errors.add(t)
                    }
                }.apply { isDaemon = true; start() }
            }
            barrier.countDown()
            for (t in threads) t.join(5_000)
            assertTrue("errors=$errors", errors.isEmpty())
            for (r in results) {
                assertNotNull(r)
                assertEquals(206, r!!.status)
                assertEquals(65_536, r.body.size)
                assertTrue(r.body.contentEquals(data.copyOfRange(0, 65_536)))
            }
            // 两个并发请求同一块应合并成一次上游 GET
            assertEquals(1, stub.getRequests().size)
            assertTrue(proxy.snapshot().servedMissBytes >= 65_536L)
            assertNoSecrets(logs.joinToString("\n"))
        } finally {
            proxy.close()
            stub.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun upstreamErrorsPropagateAs404Or503AndWithoutOpeningCache() {
        for (status in listOf(404, 503)) {
            val data = makeData(50_000, status)
            val stub = UpstreamStub(data)
            stub.failStatus = status
            val root = tempDir()
            val logs = CopyOnWriteArrayList<String>()
            val config = noPrefetchConfig()
            val proxy = VlcCacheProxy(config, root, source(stub, data, 10.0, 0.0)) { event, detail ->
                logs.add("$event $detail")
            }
            try {
                proxy.start()
                val resp = rawRequest("GET", proxy.localUrl, mapOf("Range" to "bytes=0-99"), timeoutMs = 4_000)
                assertEquals(status, resp.status)
                assertEquals(0, resp.body.size)
                // 404/503 校验失败不打开磁盘缓存
                assertFalse(root.listFiles()?.any { it.name.endsWith(".chunk") || it.name.endsWith(".meta") } ?: false)
                assertTrue(logs.any { it.contains("CACHE_PROXY_READY") && it.contains("status=unavailable") })
                assertNoSecrets(logs.joinToString("\n"))
            } finally {
                proxy.close()
                stub.close()
                root.deleteRecursively()
            }
        }
    }

    @Test
    fun networkFailureAndShortBodyReturnErrorThenRecover() {
        // 网络失败: 指向一个已关闭的端口
        val deadStub = UpstreamStub(makeData(1000, 5))
        val deadBase = deadStub.baseUrl
        deadStub.close()
        val root1 = tempDir()
        val logs1 = CopyOnWriteArrayList<String>()
        val config = noPrefetchConfig().copy(
            connectTimeoutMs = 400,
            readTimeoutMs = 500,
            sourceReadyTimeoutMs = 2_000L,
        )
        val deadProxy = VlcCacheProxy(
            config,
            root1,
            UpstreamSource(deadBase, "TOKEN_SECRET_abc123", 7, 1000, 10.0, 0.0, "video/mp4", "mp4"),
        ) { event, detail -> logs1.add("$event $detail") }
        try {
            deadProxy.start()
            val resp = rawRequest("GET", deadProxy.localUrl, mapOf("Range" to "bytes=0-9"), timeoutMs = 5_000)
            assertEquals(502, resp.status)
            assertFalse(root1.listFiles()?.any { it.name.endsWith(".chunk") } ?: false)
            assertNoSecrets(logs1.joinToString("\n"))
        } finally {
            deadProxy.close()
            root1.deleteRecursively()
        }

        // 上游正文短读 (声明 Content-Length 但提前断开): 不产生半成品块, 关闭连接; 上游恢复后可重试成功
        val data = makeData(100_000, 6)
        val stub = UpstreamStub(data)
        stub.truncateBodyAt = 1_000
        val root2 = tempDir()
        val logs2 = CopyOnWriteArrayList<String>()
        val proxy = VlcCacheProxy(noPrefetchConfig(), root2, source(stub, data, 10.0, 0.0)) { event, detail ->
            logs2.add("$event $detail")
        }
        try {
            proxy.start()
            assertTrue(awaitUntil { proxy.snapshot().ready })
            val failed = rawRequest("GET", proxy.localUrl, mapOf("Range" to "bytes=0-9999"))
            // 代理先发 206 头, 正文取块失败提前关闭: 客户端拿不到完整 Content-Length
            assertEquals(206, failed.status)
            assertTrue(failed.body.size < 10_000)
            assertEquals(0L, proxy.snapshot().totalCachedBytes)
            // 恢复上游后可成功取块
            stub.truncateBodyAt = null
            val ok = rawRequest("GET", proxy.localUrl, mapOf("Range" to "bytes=0-9999"))
            assertEquals(206, ok.status)
            assertTrue(ok.body.contentEquals(data.copyOfRange(0, 10_000)))
            assertNoSecrets(logs2.joinToString("\n"))
        } finally {
            proxy.close()
            stub.close()
            root2.deleteRecursively()
        }
    }

    @Test
    fun closeCancelsInflightFetchClosesPortAndStopsThreads() {
        val data = makeData(1_000_000, 7)
        val stub = UpstreamStub(data)
        stub.chunkDelayMs = 150
        val root = tempDir()
        val logs = CopyOnWriteArrayList<String>()
        val config = VlcCachePolicy.VlcCacheConfig(
            chunkSizeBytes = 65_536,
            maxCacheBytes = 4L * 1024 * 1024,
            readAheadSec = 10.0,
            lookbackSec = 2.0,
            maxWindowBytes = 300_000,
            maxFetchBytes = 65_536,
            sourceReadyTimeoutMs = 3_000L,
            connectTimeoutMs = 1_000,
            readTimeoutMs = 5_000,
        )
        val proxy = VlcCacheProxy(config, root, source(stub, data, 20.0, 0.0)) { event, detail ->
            logs.add("$event $detail")
        }
        try {
            proxy.start()
            val port = proxy.port
            // 等待预读 GET 真正开始传输 (HEAD 之后)
            assertTrue(stub.firstGetLatch.await(4, TimeUnit.SECONDS))
            Thread.sleep(100)
            val startedAt = System.currentTimeMillis()
            proxy.close()
            val closeMs = System.currentTimeMillis() - startedAt
            assertTrue("close took ${closeMs}ms", closeMs < 3_000)
            // 在飞上游连接被断开 (stub 写失败)
            assertTrue(
                "stub should observe disconnect",
                stub.disconnectedLatch.await(3, TimeUnit.SECONDS) || stub.clientDisconnected.get(),
            )
            // 监听端口已关闭
            val refused = try {
                Socket().use { s ->
                    s.connect(InetSocketAddress("127.0.0.1", port), 500)
                    false
                }
            } catch (_: IOException) {
                true
            }
            assertTrue("listener should be closed", refused)
            // 线程结束 (daemon 线程名)
            assertTrue(
                awaitUntil(3_000) {
                    Thread.getAllStackTraces().keys.none { it.isAlive && it.name.startsWith("kura-cache-") }
                },
            )
            // 未完成的临时块已清理
            assertFalse(root.listFiles()?.any { it.name.contains(".tmp-") } ?: false)
            assertTrue(logs.any { it.startsWith("CACHE_PROXY_STOP") })
            assertNoSecrets(logs.joinToString("\n"))
        } finally {
            proxy.close()
            stub.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun positionUpdateBeforeReadyIsPreservedForInitialWindow() {
        val data = makeData(1_000_000, 8)
        val stub = UpstreamStub(data)
        val root = tempDir()
        val logs = CopyOnWriteArrayList<String>()
        val config = VlcCachePolicy.VlcCacheConfig(
            chunkSizeBytes = 65_536,
            maxCacheBytes = 4L * 1024 * 1024,
            readAheadSec = 2.0,
            lookbackSec = 1.0,
            maxWindowBytes = 400_000,
            maxFetchBytes = 131_072,
            sourceReadyTimeoutMs = 3_000L,
            connectTimeoutMs = 1_000,
            readTimeoutMs = 2_000,
        )
        val proxy = VlcCacheProxy(config, root, source(stub, data, 20.0, 0.0)) { event, detail ->
            logs.add("$event $detail")
        }
        try {
            proxy.start()
            // HEAD 校验/打开缓存还没完成时收到 seek: 最新位置必须保留, 就绪后按它建窗口
            proxy.updatePlaybackPosition(15.0, 20.0, "SEEK")
            assertTrue(awaitUntil { proxy.snapshot().ready })
            // size=1,000,000 / 20s = 50,000 B/s; pos=750,000; ahead 100,000; lookback 50,000
            val snap = proxy.snapshot()
            assertEquals(700_000L, snap.windowStartByte)
            assertEquals(850_000L, snap.windowEndByte)
            // 预读从目标块开始, 不回源片头
            assertTrue(awaitUntil { stub.getRequests().isNotEmpty() })
            val firstGet = stub.getRequests().first()
            val start = firstGet.range?.removePrefix("bytes=")?.substringBefore('-')?.toLongOrNull()
            assertNotNull(start)
            assertTrue("first prefetch start=$start", start!! >= 700_000L)
            assertTrue(awaitUntil { (proxy.snapshot().cachedAheadBytes ?: 0) > 0 })
            assertNoSecrets(logs.joinToString("\n"))
        } finally {
            proxy.close()
            stub.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun seekCancelsStalePrefetchBatchAndStartsNewWindowQuickly() {
        val data = makeData(2_000_000, 9)
        val stub = UpstreamStub(data)
        // 每 8KB 延迟 150ms → 单个 64KB 块约 1.2s; 旧窗口批量任务不能阻塞新窗口预读
        stub.chunkDelayMs = 150
        val root = tempDir()
        val logs = CopyOnWriteArrayList<String>()
        val config = VlcCachePolicy.VlcCacheConfig(
            chunkSizeBytes = 65_536,
            maxCacheBytes = 8L * 1024 * 1024,
            readAheadSec = 5.0,
            lookbackSec = 1.0,
            maxWindowBytes = 600_000,
            maxFetchBytes = 262_144,
            sourceReadyTimeoutMs = 3_000L,
            connectTimeoutMs = 1_000,
            readTimeoutMs = 5_000,
        )
        val proxy = VlcCacheProxy(config, root, source(stub, data, 20.0, 0.0)) { event, detail ->
            logs.add("$event $detail")
        }
        try {
            proxy.start()
            assertTrue(awaitUntil { proxy.snapshot().ready })
            // 等旧窗口的首个预读 GET 真正开始
            assertTrue(stub.firstGetLatch.await(4, TimeUnit.SECONDS))
            Thread.sleep(80)
            // seek 到 10s: posByte=1,000,000; ahead 500,000; lookback 100,000 → 900,000..1,500,000
            proxy.updatePlaybackPosition(10.0, 20.0, "SEEK")
            val snap = proxy.snapshot()
            assertEquals(900_000L, snap.windowStartByte)
            assertEquals(1_500_000L, snap.windowEndByte)
            // 新窗口的首个回源应从目标附近 (块 15 起 = 983,040) 开始, 而不是等旧批量任务跑完
            val targetChunkStart = 15L * 65_536L
            val gotNewWindowFetch = awaitUntil(2_500) {
                stub.getRequests().any { req ->
                    val start = req.range?.removePrefix("bytes=")?.substringBefore('-')?.toLongOrNull()
                    start != null && start >= targetChunkStart
                }
            }
            assertTrue("expected new-window upstream GET, requests=${stub.getRequests().map { it.range }}", gotNewWindowFetch)
            assertTrue(logs.any { it.contains("CACHE_WINDOW") && it.contains("reason=SEEK") })
            assertNoSecrets(logs.joinToString("\n"))
        } finally {
            proxy.close()
            stub.close()
            root.deleteRecursively()
        }
    }

    private fun assertNoSecrets(text: String) {
        assertFalse(text.contains("TOKEN_SECRET"))
        assertFalse(text.contains("token="))
        assertFalse(text.contains("http://"))
        assertFalse(text.contains("/video/"))
    }
}

private fun readHttpLine(input: InputStream): String? {
    val sb = StringBuilder()
    var sawAny = false
    while (true) {
        val b = input.read()
        if (b < 0) return if (sawAny) sb.toString() else null
        sawAny = true
        if (b == '\n'.code) return sb.toString()
        if (b == '\r'.code) continue
        if (sb.length > 16_384) return null
        sb.append(b.toChar())
    }
}
