package com.kura.remote.player.cache

import com.kura.remote.logic.VlcCachePolicy
import com.kura.remote.logic.VlcCachePolicy.CacheDiagnostics
import com.kura.remote.logic.VlcCachePolicy.CacheWindow
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.Closeable
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 上游直连源描述。token 只保存在内存里用于拼上游 `/video/:id?token=...` 请求,
 * 不进入日志、缓存键、meta 或交给 VLC 的本地 URL。
 */
class UpstreamSource(
    baseUrl: String,
    token: String,
    val fileId: Int,
    val expectedSize: Long,
    val durationSec: Double,
    val initialPositionSec: Double,
    val contentTypeHint: String,
    val extensionHint: String,
) {
    val baseUrl: String = VlcCachePolicy.sanitizeBaseUrl(baseUrl)
    private val token: String = token

    fun openConnection(config: VlcCachePolicy.VlcCacheConfig): HttpURLConnection {
        val encoded = URLEncoder.encode(token, "UTF-8")
        val url = URL("$baseUrl/video/$fileId?token=$encoded")
        val conn = url.openConnection() as HttpURLConnection
        conn.connectTimeout = config.connectTimeoutMs
        conn.readTimeout = config.readTimeoutMs
        // 不跟随重定向: 避免把带 token 的请求转发到未知地址。
        conn.instanceFollowRedirects = false
        conn.setRequestProperty("User-Agent", "KuraAndroid")
        conn.setRequestProperty("Accept-Encoding", "identity")
        return conn
    }

    override fun toString(): String = "UpstreamSource(fileId=$fileId)"
}

/**
 * 直连 `/video/:id` 的本地回环缓存代理 (ADR 0027)。
 *
 * 职责:
 * - 只监听 127.0.0.1 随机端口, 只接受随机能力路径 `/v/<capability>/video.<ext>` 的 GET/HEAD,
 *   只代理当前绑定的一个文件, 不是开放代理; 不把 token 交给 VLC/日志/缓存键;
 * - 代理启动后先有界探测上游 (HEAD, 405/501 时退回 GET Range 0-0) 拿 size/ETag/Last-Modified,
 *   再打开磁盘块缓存并按 ETag/Last-Modified 失效旧块;
 * - 后台按 [VlcCachePolicy.computeWindow] 预读前方窗口 (默认 90s, 封顶 128MB/缓存上限),
 *   保留 30s 回看; 播放器请求未命中时按块回源并与预读合并同一区间 (in-flight 去重);
 * - 支持 HEAD/GET、单区间 Range、206/Content-Range/Accept-Ranges/416/404, 尾字节/后缀区间/完整流;
 * - 关闭时取消在飞回源、关闭监听与连接 socket、停止线程池并清理临时块; 磁盘缓存按有界 LRU 保留。
 *
 * 该类不依赖 Android, 可直接用 JVM 单测 + 本地 ServerSocket/HTTP stub 验证。
 */
class VlcCacheProxy(
    private val config: VlcCachePolicy.VlcCacheConfig,
    private val cacheRoot: File,
    private val source: UpstreamSource,
    private val logger: (String, String) -> Unit = { _, _ -> },
) : Closeable {

    private data class SourceInfo(
        val size: Long,
        val etag: String?,
        val lastModified: String?,
        val contentType: String,
        val acceptRanges: Boolean,
    )

    private data class Request(
        val method: String,
        val target: String,
        val headers: Map<String, String>,
    )

    private data class StreamOutcome(
        val hitBytes: Long,
        val missBytes: Long,
        val ok: Boolean,
    )

    private val capability: String = randomHex(16)
    val extensionHint: String = source.extensionHint
    private val expectedPath = "/v/$capability/video.$extensionHint"

    private val serverSocket = ServerSocket()
    private val closed = AtomicBoolean(false)
    private val readyLatch = java.util.concurrent.CountDownLatch(1)

    @Volatile
    private var sourceInfo: SourceInfo? = null

    @Volatile
    private var probeErrorStatus: Int? = null

    @Volatile
    private var cache: DiskChunkCache? = null

    @Volatile
    private var window: CacheWindow? = null

    @Volatile
    private var currentPositionSec: Double = source.initialPositionSec

    @Volatile
    private var currentDurationSec: Double = source.durationSec

    private val windowVersion = AtomicLong(0L)
    private val windowLock = Any()
    private val prefetchWake = Object()
    private var lastLoggedWindowPos = Double.NaN

    private val fetchLock = Any()
    private val chunkTasks = HashMap<Long, FetchTask>()
    private val activeTasks = HashSet<FetchTask>()

    @Volatile
    private var connectionPool: ExecutorService? = null

    @Volatile
    private var fetchPool: ExecutorService? = null

    @Volatile
    private var acceptThread: Thread? = null

    @Volatile
    private var controlThread: Thread? = null

    private val activeSockets: MutableSet<Socket> = ConcurrentHashMap.newKeySet()

    private val servedHitBytes = AtomicLong(0L)
    private val servedMissBytes = AtomicLong(0L)
    private val upstreamBytes = AtomicLong(0L)
    private val prefetchBytes = AtomicLong(0L)
    private val upstreamRequests = AtomicLong(0L)
    private val requestCount = AtomicLong(0L)

    /** 监听端口 (仅 127.0.0.1); start() 之后有效。 */
    val port: Int
        get() = serverSocket.localPort

    /** 交给 libVLC 的本地 URL; 不含 token/真实文件名, 只有随机能力路径与扩展名。 */
    val localUrl: String
        get() = "http://127.0.0.1:$port$expectedPath"

    /** 绑定 127.0.0.1 随机端口并启动接受/控制线程; 失败时关闭已创建资源并抛出。 */
    fun start() {
        if (closed.get()) throw IOException("proxy closed")
        try {
            serverSocket.reuseAddress = true
            serverSocket.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 16)
            connectionPool = Executors.newFixedThreadPool(4) { r ->
                Thread(r, "kura-cache-conn-${threadSeq.incrementAndGet()}").apply { isDaemon = true }
            }
            fetchPool = Executors.newFixedThreadPool(2) { r ->
                Thread(r, "kura-cache-fetch-${threadSeq.incrementAndGet()}").apply { isDaemon = true }
            }
            acceptThread = Thread({ acceptLoop() }, "kura-cache-accept-$port").apply {
                isDaemon = true
                start()
            }
            controlThread = Thread({ controlLoop() }, "kura-cache-control-$port").apply {
                isDaemon = true
                start()
            }
            logger(
                "CACHE_PROXY_START",
                "fileId=${source.fileId} chunkBytes=${config.chunkSizeBytes} maxCacheBytes=${config.maxCacheBytes}" +
                    " aheadSec=${fmt1(config.readAheadSec)} lookbackSec=${fmt1(config.lookbackSec)}" +
                    " maxWindowBytes=${config.maxWindowBytes} maxFetchBytes=${config.maxFetchBytes}",
            )
        } catch (t: Throwable) {
            close()
            throw t
        }
    }

    /**
     * 控制器回报播放位置/时长 (来自 libVLC TimeChanged 或 seekTo 目标)。
     * 窗口只由这里驱动: VLC 打开时的尾部 moov 探测/小 Range 请求不会移动或丢弃预读窗口。
     */
    fun updatePlaybackPosition(positionSec: Double, durationSec: Double, reason: String = "PLAYBACK") {
        val info = sourceInfo
        val dur = if (durationSec.isFinite() && durationSec > 0.0) durationSec else currentDurationSec
        val safeDur = if (dur.isFinite() && dur > 0.0) dur else 0.0
        val rawPos = if (positionSec.isFinite()) positionSec.coerceAtLeast(0.0) else 0.0
        val pos = if (safeDur > 0.0) rawPos.coerceAtMost(safeDur) else rawPos
        if (info == null) {
            // 初始化 (HEAD + 打开磁盘缓存) 期间收到的 seek 位置也要保留, 就绪后按最新位置建窗口。
            synchronized(windowLock) {
                if (!closed.get()) {
                    currentPositionSec = pos
                    currentDurationSec = safeDur
                }
            }
            return
        }
        synchronized(windowLock) {
            if (closed.get()) return
            currentPositionSec = pos
            currentDurationSec = safeDur
            val newWindow = VlcCachePolicy.computeWindow(info.size, safeDur, pos, config)
            val old = window
            if (old == newWindow && reason != "SEEK") return
            window = newWindow
            windowVersion.incrementAndGet()
            val store = cache
            if (store != null) {
                val range = VlcCachePolicy.chunkRangeForWindow(newWindow, info.size, config.chunkSizeBytes)
                if (range == null) store.evictOutside(1L, 0L) else store.evictOutside(range.first, range.last)
            }
            cancelStalePrefetch(newWindow)
            synchronized(prefetchWake) { prefetchWake.notifyAll() }
            val shouldLog = reason == "SEEK" || lastLoggedWindowPos.isNaN() ||
                Math.abs(pos - lastLoggedWindowPos) >= 5.0
            if (shouldLog) {
                lastLoggedWindowPos = pos
                val ahead = cachedAheadBytesLocked(store, info.size, newWindow.positionByte)
                val aheadSec = VlcCachePolicy.aheadSeconds(ahead, info.size, safeDur)
                logger(
                    "CACHE_WINDOW",
                    "reason=$reason posSec=${fmt3(pos)} windowStart=${newWindow.windowStartByte}" +
                        " windowEnd=${newWindow.windowEndByte} cachedAheadBytes=$ahead" +
                        " cachedAheadSec=${aheadSec?.let { fmt1(it) } ?: "unknown"}" +
                        " cachedBytes=${store?.totalCachedBytes() ?: 0}",
                )
            }
        }
    }

    /** 当前诊断快照 (纯数据, 不含 URL/token/本地路径); 面板调用。 */
    fun snapshot(): CacheDiagnostics {
        val strategy = VlcCachePolicy.strategyLabel(config)
        val info = sourceInfo
        val store = cache
        val win = window
        if (info == null || store == null || win == null) {
            return CacheDiagnostics(
                ready = false,
                strategyLabel = strategy,
                totalCachedBytes = store?.totalCachedBytes() ?: 0L,
                maxCacheBytes = config.maxCacheBytes,
                servedHitBytes = servedHitBytes.get(),
                servedMissBytes = servedMissBytes.get(),
                upstreamBytes = upstreamBytes.get(),
                prefetchBytes = prefetchBytes.get(),
                upstreamRequests = upstreamRequests.get(),
            )
        }
        val indices = store.cachedChunkIndices()
        val ahead = VlcCachePolicy.contiguousCachedAheadBytes(win.positionByte, info.size, config.chunkSizeBytes) {
            it in indices
        }
        val aheadSec = VlcCachePolicy.aheadSeconds(ahead, info.size, currentDurationSec)
        return CacheDiagnostics(
            ready = true,
            strategyLabel = strategy,
            cachedAheadBytes = ahead,
            cachedAheadSec = aheadSec,
            totalCachedBytes = store.totalCachedBytes(),
            maxCacheBytes = config.maxCacheBytes,
            windowStartByte = win.windowStartByte,
            windowEndByte = win.windowEndByte,
            fileSize = info.size,
            servedHitBytes = servedHitBytes.get(),
            servedMissBytes = servedMissBytes.get(),
            upstreamBytes = upstreamBytes.get(),
            prefetchBytes = prefetchBytes.get(),
            upstreamRequests = upstreamRequests.get(),
        )
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        val stats = snapshot()
        logger(
            "CACHE_PROXY_STOP",
            "requests=${requestCount.get()} hitBytes=${stats.servedHitBytes} missBytes=${stats.servedMissBytes}" +
                " upstreamBytes=${stats.upstreamBytes} prefetchBytes=${stats.prefetchBytes}" +
                " upstreamRequests=${stats.upstreamRequests} cachedBytes=${stats.totalCachedBytes}",
        )
        runCatching { serverSocket.close() }
        for (socket in activeSockets) {
            runCatching { socket.close() }
        }
        activeSockets.clear()
        val tasks = synchronized(fetchLock) {
            val copy = activeTasks.toList()
            activeTasks.clear()
            chunkTasks.clear()
            copy
        }
        for (task in tasks) {
            task.cancel()
            task.forceComplete()
        }
        runCatching { connectionPool?.shutdownNow() }
        runCatching { fetchPool?.shutdownNow() }
        synchronized(prefetchWake) { prefetchWake.notifyAll() }
        val accept = acceptThread
        val control = controlThread
        accept?.interrupt()
        control?.interrupt()
        val current = Thread.currentThread()
        if (accept != null && accept !== current) runCatching { accept.join(100) }
        if (control != null && control !== current) runCatching { control.join(100) }
        runCatching { connectionPool?.awaitTermination(100, TimeUnit.MILLISECONDS) }
        runCatching { fetchPool?.awaitTermination(100, TimeUnit.MILLISECONDS) }
        runCatching { cache?.close() }
        cache = null
        readyLatch.countDown()
    }

    /* ---------- 接受连接 / 请求处理 ---------- */

    private fun acceptLoop() {
        while (!closed.get()) {
            val socket = try {
                serverSocket.accept()
            } catch (_: IOException) {
                if (closed.get()) break
                continue
            }
            if (closed.get()) {
                runCatching { socket.close() }
                break
            }
            val remote = socket.inetAddress
            if (remote == null || !remote.isLoopbackAddress) {
                runCatching { socket.close() }
                continue
            }
            activeSockets.add(socket)
            val pool = connectionPool
            if (pool == null || pool.isShutdown) {
                activeSockets.remove(socket)
                runCatching { socket.close() }
                continue
            }
            try {
                pool.execute { handleConnection(socket) }
            } catch (_: Throwable) {
                activeSockets.remove(socket)
                runCatching { socket.close() }
            }
        }
    }

    private fun handleConnection(socket: Socket) {
        try {
            socket.tcpNoDelay = true
            socket.soTimeout = 5_000
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream())
            val request = readRequest(input) ?: return
            socket.soTimeout = 0
            handleRequest(request, output)
            runCatching { output.flush() }
        } catch (_: IOException) {
            // 客户端关闭/断连属于常态 (VLC 打开/探测会主动断开), 不记为错误。
        } catch (t: Throwable) {
            if (!closed.get()) {
                logger("CACHE_PROXY_ERROR", "stage=connection class=${t.javaClass.simpleName}")
            }
        } finally {
            activeSockets.remove(socket)
            runCatching { socket.close() }
        }
    }

    private fun readRequest(input: InputStream): Request? {
        val requestLine = readLine(input, 8192) ?: return null
        val parts = requestLine.split(' ')
        if (parts.size < 2) return null
        val method = parts[0].uppercase(Locale.ROOT)
        val target = parts[1]
        val headers = HashMap<String, String>()
        var total = 0
        var lines = 0
        while (lines < 80) {
            val line = readLine(input, 8192) ?: break
            if (line.isEmpty()) break
            total += line.length
            if (total > 16_384) break
            val colon = line.indexOf(':')
            if (colon > 0) {
                val name = line.substring(0, colon).trim().lowercase(Locale.ROOT)
                val value = line.substring(colon + 1).trim()
                if (name.isNotEmpty()) headers[name] = value
            }
            lines += 1
        }
        return Request(method, target, headers)
    }

    private fun handleRequest(request: Request, output: OutputStream) {
        val startedAt = System.nanoTime()
        val rawTarget = request.target
        val path = if (rawTarget.startsWith("http://", ignoreCase = true) ||
            rawTarget.startsWith("https://", ignoreCase = true)
        ) {
            runCatching { java.net.URI(rawTarget).rawPath }.getOrNull()
                ?: rawTarget.substringBefore('?').substringAfter("://").substringAfter('/', "")
                    .let { "/$it" }
        } else {
            rawTarget.substringBefore('?')
        }
        if (path != expectedPath) {
            respondEmpty(output, 404, "Not Found")
            logger("CACHE_REQUEST", "method=${request.method} status=404 reason=path")
            return
        }
        if (request.method != "GET" && request.method != "HEAD") {
            respondEmpty(output, 405, "Method Not Allowed", extraHeaders = mapOf("Allow" to "GET, HEAD"))
            logger("CACHE_REQUEST", "method=${request.method} status=405 reason=method")
            return
        }
        val ready = try {
            readyLatch.await(config.sourceReadyTimeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            false
        }
        val info = sourceInfo
        if (!ready || info == null) {
            val status = (probeErrorStatus ?: 502).let { if (it in 400..599) it else 502 }
            respondEmpty(output, status, reasonPhrase(status))
            logger("CACHE_REQUEST", "method=${request.method} status=$status reason=source-unavailable")
            return
        }
        val store = cache
        if (store == null) {
            respondEmpty(output, 502, "Bad Gateway")
            logger("CACHE_REQUEST", "method=${request.method} status=502 reason=cache-unavailable")
            return
        }
        val contentType = info.contentType.ifBlank { source.contentTypeHint }.sanitizeHeader()
        val parsed = resolveRange(request.headers, info)
        if (parsed is VlcCachePolicy.RangeParseResult.Invalid) {
            val headers = LinkedHashMap<String, String>()
            headers["Content-Range"] = "bytes */${info.size}"
            headers["Accept-Ranges"] = "bytes"
            headers["Content-Length"] = "0"
            respondHead(output, 416, "Range Not Satisfiable", headers)
            logger(
                "CACHE_REQUEST",
                "method=${request.method} status=416 rangeInvalid=1",
            )
            return
        }
        val isRange = parsed is VlcCachePolicy.RangeParseResult.Range
        val start: Long
        val endInclusive: Long
        if (parsed is VlcCachePolicy.RangeParseResult.Range) {
            start = parsed.start
            endInclusive = parsed.endInclusive
        } else {
            start = 0L
            endInclusive = (info.size - 1L).coerceAtLeast(0L)
        }
        val length = if (info.size <= 0L) 0L else endInclusive - start + 1L
        val headers = LinkedHashMap<String, String>()
        headers["Content-Type"] = contentType
        headers["Content-Length"] = length.toString()
        headers["Accept-Ranges"] = "bytes"
        if (isRange) headers["Content-Range"] = "bytes $start-$endInclusive/${info.size}"
        info.etag?.let { headers["ETag"] = it.sanitizeHeader() }
        info.lastModified?.let { headers["Last-Modified"] = it.sanitizeHeader() }
        val status = if (isRange) 206 else 200
        respondHead(output, status, reasonPhrase(status), headers)
        if (request.method == "HEAD") {
            logger(
                "CACHE_REQUEST",
                "method=HEAD status=$status range=${if (isRange) "$start-$endInclusive" else "full"} size=${info.size}",
            )
            return
        }
        if (info.size <= 0L) {
            requestCount.incrementAndGet()
            logger("CACHE_REQUEST", "method=GET status=$status range=empty size=0")
            return
        }
        val outcome = streamRange(store, info, start, endInclusive, output)
        requestCount.incrementAndGet()
        val ms = (System.nanoTime() - startedAt) / 1_000_000.0
        logger(
            "CACHE_REQUEST",
            "method=GET status=$status range=${if (isRange) "$start-$endInclusive" else "full"}" +
                " hitBytes=${outcome.hitBytes} missBytes=${outcome.missBytes} ms=${fmt1(ms)}" +
                (if (outcome.ok) "" else " aborted=1"),
        )
    }

    private fun resolveRange(
        headers: Map<String, String>,
        info: SourceInfo,
    ): VlcCachePolicy.RangeParseResult {
        val rangeHeader = headers["range"]
        if (rangeHeader == null || rangeHeader.trim().isEmpty()) return VlcCachePolicy.RangeParseResult.Full
        val ifRange = headers["if-range"]
        if (ifRange != null && ifRange.trim().isNotEmpty() &&
            !VlcCachePolicy.ifRangeMatches(ifRange, info.etag, info.lastModified)
        ) {
            return VlcCachePolicy.RangeParseResult.Full
        }
        return VlcCachePolicy.parseRangeHeader(rangeHeader, info.size)
    }

    private fun streamRange(
        store: DiskChunkCache,
        info: SourceInfo,
        start: Long,
        endInclusive: Long,
        output: OutputStream,
    ): StreamOutcome {
        var pos = start
        var hitBytes = 0L
        var missBytes = 0L
        val chunkSize = config.chunkSizeBytes
        while (pos <= endInclusive && !closed.get()) {
            val index = pos / chunkSize
            val chunkLen = store.chunkLength(index)
            if (chunkLen <= 0L) {
                servedHitBytes.addAndGet(hitBytes)
                servedMissBytes.addAndGet(missBytes)
                return StreamOutcome(hitBytes, missBytes, ok = false)
            }
            val offset = pos - index * chunkSize
            val want = minOf(endInclusive - pos + 1L, chunkLen - offset).toInt()
            if (want <= 0) break
            val cachedBefore = store.hasChunk(index)
            var written = -1L
            var attempts = 0
            while (written < 0L && attempts < 3 && !closed.get()) {
                if (!store.hasChunk(index)) {
                    val future = ensureChunk(index, essential = true, reason = "request")
                    if (future == null || !awaitChunk(future, index)) {
                        attempts += 1
                        if (attempts < 3 && !closed.get()) {
                            runCatching { Thread.sleep(20) }
                        }
                        continue
                    }
                }
                written = store.readChunkSlice(index, offset, want.toLong(), output)
                attempts += 1
                if (written < 0L && store.hasChunk(index)) {
                    // 块仍在但写 socket 失败 (客户端断开/IO 错误): 不再重试或回源。
                    break
                }
            }
            if (written != want.toLong()) {
                servedHitBytes.addAndGet(hitBytes)
                servedMissBytes.addAndGet(missBytes)
                return StreamOutcome(hitBytes, missBytes, ok = false)
            }
            if (cachedBefore) hitBytes += want else missBytes += want
            pos += want
        }
        val ok = pos > endInclusive
        servedHitBytes.addAndGet(hitBytes)
        servedMissBytes.addAndGet(missBytes)
        return StreamOutcome(hitBytes, missBytes, ok)
    }

    private fun awaitChunk(future: CompletableFuture<Boolean>, index: Long): Boolean {
        val store = cache ?: return false
        while (!closed.get()) {
            try {
                val ok = future.get(250, TimeUnit.MILLISECONDS)
                if (ok) return true
                return store.hasChunk(index)
            } catch (_: TimeoutException) {
                continue
            } catch (_: ExecutionException) {
                return store.hasChunk(index)
            } catch (_: InterruptedException) {
                return false
            }
        }
        return false
    }

    /* ---------- 启动初始化 / 预读 ---------- */

    private fun controlLoop() {
        try {
            val info = probeUpstream()
            if (closed.get()) return
            if (info == null) {
                readyLatch.countDown()
                logger("CACHE_PROXY_READY", "status=unavailable code=${probeErrorStatus ?: "network"}")
                return
            }
            sourceInfo = info
            val key = VlcCachePolicy.cacheKey(source.baseUrl, source.fileId, info.size, config)
            val store = DiskChunkCache(cacheRoot, key, info.size, config.chunkSizeBytes, config.maxCacheBytes, logger)
            store.validateUpstream(info.etag, info.lastModified, info.contentType)
            cache = store
            val win = VlcCachePolicy.computeWindow(info.size, currentDurationSec, currentPositionSec, config)
            synchronized(windowLock) {
                window = win
                windowVersion.incrementAndGet()
                lastLoggedWindowPos = currentPositionSec
            }
            val ahead = VlcCachePolicy.contiguousCachedAheadBytes(
                win.positionByte,
                info.size,
                config.chunkSizeBytes,
            ) { store.hasChunk(it) }
            logger(
                "CACHE_PROXY_READY",
                "status=ready size=${info.size} chunks=${VlcCachePolicy.chunkCount(info.size, config.chunkSizeBytes)}" +
                    " cachedChunks=${store.cachedChunkCount()} cachedBytes=${store.totalCachedBytes()}" +
                    " windowStart=${win.windowStartByte} windowEnd=${win.windowEndByte}" +
                    " cachedAheadBytes=$ahead posSec=${fmt3(currentPositionSec)} acceptRanges=${info.acceptRanges}",
            )
            readyLatch.countDown()
            prefetchLoop()
        } catch (t: Throwable) {
            if (!closed.get()) {
                logger("CACHE_PROXY_ERROR", "stage=control class=${t.javaClass.simpleName}")
            }
            if (probeErrorStatus == null) probeErrorStatus = 502
            readyLatch.countDown()
        }
    }

    private fun probeUpstream(): SourceInfo? {
        probeErrorStatus = null
        try {
            val head = source.openConnection(config)
            try {
                head.requestMethod = "HEAD"
                val code = head.responseCode
                if (code in 200..299) {
                    val info = buildSourceInfo(parseContentLength(head.getHeaderField("Content-Length")), head, code)
                    if (info != null) return info
                } else if (code != 405 && code != 501) {
                    probeErrorStatus = normalizeErrorStatus(code)
                    return null
                }
            } finally {
                runCatching { head.disconnect() }
            }
            val get = source.openConnection(config)
            try {
                get.requestMethod = "GET"
                get.setRequestProperty("Range", "bytes=0-0")
                val code = get.responseCode
                if (code == 206) {
                    val total = parseContentRangeTotal(get.getHeaderField("Content-Range"))
                    val info = buildSourceInfo(total, get, code)
                    if (info != null) return info
                    probeErrorStatus = 502
                    return null
                }
                if (code in 200..299) {
                    val info = buildSourceInfo(parseContentLength(get.getHeaderField("Content-Length")), get, code)
                    if (info != null) return info
                    probeErrorStatus = 502
                    return null
                }
                probeErrorStatus = normalizeErrorStatus(code)
                return null
            } finally {
                runCatching { get.inputStream?.close() }
                runCatching { get.disconnect() }
            }
        } catch (t: Throwable) {
            // 网络错误/超时: 不把异常 message (可能带 URL/token) 写入日志。
            if (!closed.get()) {
                logger("CACHE_PROXY_ERROR", "stage=probe class=${t.javaClass.simpleName}")
            }
            probeErrorStatus = null
            return null
        }
    }

    private fun buildSourceInfo(size: Long, conn: HttpURLConnection, code: Int): SourceInfo? {
        if (size <= 0L) return null
        val contentType = conn.getHeaderField("Content-Type")
            ?.substringBefore(';')
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: source.contentTypeHint
        val acceptHeader = conn.getHeaderField("Accept-Ranges")?.trim()?.lowercase(Locale.ROOT)
        val acceptRanges = code == 206 || acceptHeader == "bytes" || acceptHeader == null
        return SourceInfo(
            size = size,
            etag = conn.getHeaderField("ETag")?.trim()?.takeIf { it.isNotEmpty() }?.take(200),
            lastModified = conn.getHeaderField("Last-Modified")?.trim()?.takeIf { it.isNotEmpty() }?.take(100),
            contentType = contentType,
            acceptRanges = acceptRanges,
        )
    }

    private fun prefetchLoop() {
        while (!closed.get()) {
            val store = cache ?: break
            val info = sourceInfo ?: break
            val win = window ?: break
            val version = windowVersion.get()
            val range = VlcCachePolicy.prefetchChunkRange(win, info.size, config.chunkSizeBytes)
            if (range == null) {
                waitForWake(500L)
                continue
            }
            var failed = false
            var attempted = false
            var index = range.first
            while (index <= range.last && !closed.get() && windowVersion.get() == version) {
                if (!store.hasChunk(index)) {
                    attempted = true
                    val future = ensureChunk(index, essential = false, reason = "prefetch")
                    if (future == null) {
                        failed = true
                        break
                    }
                    val ok = awaitPrefetchFuture(future, version, 250L)
                    if (closed.get()) return
                    if (windowVersion.get() != version) break
                    if (!ok && !store.hasChunk(index)) {
                        failed = true
                        break
                    }
                }
                index += 1L
            }
            if (failed) {
                waitForWake(500L)
            } else if (!attempted) {
                waitForWake(500L)
            }
        }
    }

    private fun awaitPrefetchFuture(future: CompletableFuture<Boolean>, version: Long, timeoutMs: Long): Boolean {
        while (!closed.get()) {
            if (windowVersion.get() != version) return false
            try {
                return future.get(timeoutMs, TimeUnit.MILLISECONDS)
            } catch (_: TimeoutException) {
                continue
            } catch (_: ExecutionException) {
                return false
            } catch (_: InterruptedException) {
                return false
            }
        }
        return false
    }

    private fun waitForWake(timeoutMs: Long) {
        synchronized(prefetchWake) {
            if (closed.get()) return
            try {
                prefetchWake.wait(timeoutMs)
            } catch (_: InterruptedException) {
                // close/窗口变化会 notify; 忽略中断继续检查 closed。
            }
        }
    }

    /* ---------- 分块回源 / in-flight 合并 / 取消 ---------- */

    private fun ensureChunk(index: Long, essential: Boolean, reason: String): CompletableFuture<Boolean>? {
        val store = cache ?: return null
        if (closed.get()) return CompletableFuture.completedFuture(false)
        if (store.hasChunk(index)) return CompletableFuture.completedFuture(true)
        val info = sourceInfo ?: return null
        val totalChunks = VlcCachePolicy.chunkCount(info.size, config.chunkSizeBytes)
        if (index < 0L || index >= totalChunks) return CompletableFuture.completedFuture(false)
        synchronized(fetchLock) {
            if (closed.get()) return CompletableFuture.completedFuture(false)
            val existing = chunkTasks[index]
            if (existing != null && !existing.isCanceled()) {
                if (essential) existing.essential = true
                return existing.futureFor(index)
            }
            var end = index
            val maxChunks = maxOf(1L, config.maxFetchBytes / config.chunkSizeBytes)
            while (end + 1L < totalChunks && (end + 1L - index + 1L) <= maxChunks &&
                !store.hasChunk(end + 1L) && !chunkTasks.containsKey(end + 1L)
            ) {
                end += 1L
            }
            val task = FetchTask(index, end, essential, reason, info.size)
            for (i in index..end) chunkTasks[i] = task
            activeTasks.add(task)
            val pool = fetchPool
            if (pool == null || pool.isShutdown) {
                for (i in index..end) if (chunkTasks[i] === task) chunkTasks.remove(i)
                activeTasks.remove(task)
                task.forceComplete()
                return task.futureFor(index)
            }
            try {
                pool.execute { task.run() }
            } catch (_: Throwable) {
                for (i in index..end) if (chunkTasks[i] === task) chunkTasks.remove(i)
                activeTasks.remove(task)
                task.forceComplete()
                return task.futureFor(index)
            }
            return task.futureFor(index)
        }
    }

    private fun cancelStalePrefetch(newWindow: CacheWindow) {
        val info = sourceInfo ?: return
        val prefetchRange = VlcCachePolicy.prefetchChunkRange(newWindow, info.size, config.chunkSizeBytes)
        synchronized(fetchLock) {
            if (activeTasks.isEmpty()) return
            for (task in activeTasks.toList()) {
                if (task.essential) continue
                val outside = prefetchRange == null ||
                    task.endChunk < prefetchRange.first ||
                    task.startChunk > prefetchRange.last
                // 旧窗口的批量任务从当前位置之前开始: seek 后取消, 由新任务从目标块重新开始。
                val farBehind = prefetchRange != null && task.startChunk < prefetchRange.first - 1L
                if (outside || farBehind) task.cancel()
            }
        }
    }

    private inner class FetchTask(
        val startChunk: Long,
        val endChunk: Long,
        @Volatile var essential: Boolean,
        val reason: String,
        val totalSize: Long,
    ) {
        @Volatile
        private var canceled = false

        @Volatile
        private var connection: HttpURLConnection? = null

        private val futures = HashMap<Long, CompletableFuture<Boolean>>()

        init {
            for (i in startChunk..endChunk) futures[i] = CompletableFuture()
        }

        fun futureFor(index: Long): CompletableFuture<Boolean> =
            synchronized(futures) { futures[index] } ?: CompletableFuture.completedFuture(false)

        fun isCanceled(): Boolean = canceled

        fun cancel() {
            if (canceled) return
            canceled = true
            runCatching { connection?.disconnect() }
        }

        fun forceComplete() {
            completeAll(false)
        }

        private fun complete(index: Long, value: Boolean) {
            val future = synchronized(futures) { futures[index] } ?: return
            if (value) future.complete(true) else if (!future.isDone) future.complete(false)
        }

        private fun completeAll(value: Boolean) {
            val list = synchronized(futures) { futures.values.toList() }
            for (future in list) {
                if (value) future.complete(true) else if (!future.isDone) future.complete(false)
            }
        }

        fun run() {
            val startedAt = System.nanoTime()
            val store = cache
            var completedChunks = 0
            var completedBytes = 0L
            var status = 0
            var errorClass: String? = null
            var requestStarted = false
            try {
                if (closed.get() || canceled || store == null) return
                val startByte = startChunk * config.chunkSizeBytes
                val endByteExclusive = minOf(totalSize, (endChunk + 1L) * config.chunkSizeBytes)
                if (endByteExclusive <= startByte) return
                val conn = source.openConnection(config)
                connection = conn
                conn.requestMethod = "GET"
                conn.setRequestProperty("Range", "bytes=$startByte-${endByteExclusive - 1L}")
                requestStarted = true
                status = conn.responseCode
                if (canceled || closed.get()) return
                if (status != 206 && !(status == 200 && startByte == 0L)) {
                    errorClass = "http_$status"
                    return
                }
                if (status == 206) {
                    val actualStart = parseContentRangeStart(conn.getHeaderField("Content-Range"))
                    if (actualStart != null && actualStart != startByte) {
                        errorClass = "range_mismatch"
                        return
                    }
                }
                val input = conn.inputStream
                input.use { inp ->
                    for (idx in startChunk..endChunk) {
                        if (canceled || closed.get()) break
                        val len = VlcCachePolicy.chunkLength(idx, totalSize, config.chunkSizeBytes)
                        if (len <= 0L) continue
                        val temp = store.newTempFile(idx)
                        var committed = false
                        try {
                            FileOutputStream(temp).use { out ->
                                val buffer = ByteArray(64 * 1024)
                                var remaining = len
                                while (remaining > 0L) {
                                    if (canceled || closed.get()) throw IOException("canceled")
                                    val want = minOf(buffer.size.toLong(), remaining).toInt()
                                    val read = inp.read(buffer, 0, want)
                                    if (read <= 0) throw IOException("short read")
                                    out.write(buffer, 0, read)
                                    remaining -= read
                                }
                            }
                            if (canceled || closed.get()) {
                                runCatching { temp.delete() }
                                break
                            }
                            committed = store.commitChunk(idx, temp)
                        } catch (e: IOException) {
                            runCatching { temp.delete() }
                            if (!canceled && !closed.get()) errorClass = e.javaClass.simpleName
                            break
                        }
                        if (!committed) {
                            runCatching { temp.delete() }
                            break
                        }
                        completedChunks += 1
                        completedBytes += len
                        upstreamBytes.addAndGet(len)
                        if (reason == "prefetch") prefetchBytes.addAndGet(len)
                        complete(idx, true)
                    }
                }
            } catch (t: Throwable) {
                if (!canceled && !closed.get()) errorClass = t.javaClass.simpleName
            } finally {
                runCatching { connection?.disconnect() }
                connection = null
                if (requestStarted) upstreamRequests.incrementAndGet()
                synchronized(fetchLock) {
                    for (i in startChunk..endChunk) {
                        if (chunkTasks[i] === this) chunkTasks.remove(i)
                    }
                    activeTasks.remove(this)
                }
                completeAll(false)
                val ms = (System.nanoTime() - startedAt) / 1_000_000.0
                if (completedChunks > 0 || (!canceled && !closed.get() && errorClass != null)) {
                    logger(
                        "CACHE_UPSTREAM",
                        "reason=$reason chunks=$completedChunks bytes=$completedBytes status=$status" +
                            " ms=${fmt1(ms)}" + (errorClass?.let { " error=$it" } ?: ""),
                    )
                }
                synchronized(prefetchWake) { prefetchWake.notifyAll() }
            }
        }
    }

    /* ---------- 工具 ---------- */

    private fun cachedAheadBytesLocked(store: DiskChunkCache?, size: Long, positionByte: Long): Long {
        if (store == null) return 0L
        val indices = store.cachedChunkIndices()
        return VlcCachePolicy.contiguousCachedAheadBytes(positionByte, size, config.chunkSizeBytes) {
            it in indices
        }
    }

    private fun respondEmpty(
        output: OutputStream,
        status: Int,
        reason: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ) {
        val headers = LinkedHashMap<String, String>()
        headers["Content-Length"] = "0"
        headers.putAll(extraHeaders)
        respondHead(output, status, reason, headers)
    }

    private fun respondHead(
        output: OutputStream,
        status: Int,
        reason: String,
        headers: Map<String, String>,
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        for ((name, value) in headers) {
            sb.append(name).append(": ").append(value.sanitizeHeader()).append("\r\n")
        }
        sb.append("Connection: close\r\n\r\n")
        output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        output.flush()
    }

    private fun readLine(input: InputStream, maxLength: Int): String? {
        val sb = StringBuilder()
        var sawAny = false
        while (true) {
            val b = input.read()
            if (b < 0) return if (sawAny) sb.toString() else null
            sawAny = true
            if (b == '\n'.code) return sb.toString()
            if (b == '\r'.code) continue
            if (sb.length >= maxLength) return null
            sb.append(b.toChar())
        }
    }

    private fun String.sanitizeHeader(): String =
        this.replace(Regex("[\\r\\n]"), " ").trim().take(200)

    private fun parseContentLength(raw: String?): Long =
        raw?.trim()?.toLongOrNull()?.takeIf { it > 0L } ?: -1L

    private val contentRangePattern = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)$", RegexOption.IGNORE_CASE)

    private fun parseContentRangeTotal(raw: String?): Long {
        val match = contentRangePattern.matchEntire(raw?.trim().orEmpty()) ?: return -1L
        return match.groupValues[3].toLongOrNull()?.takeIf { it > 0L } ?: -1L
    }

    private fun parseContentRangeStart(raw: String?): Long? {
        val match = contentRangePattern.matchEntire(raw?.trim().orEmpty()) ?: return null
        return match.groupValues[1].toLongOrNull()
    }

    private fun normalizeErrorStatus(code: Int): Int =
        if (code in 400..599) code else 502

    private fun reasonPhrase(status: Int): String = when (status) {
        200 -> "OK"
        206 -> "Partial Content"
        400 -> "Bad Request"
        403 -> "Forbidden"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        416 -> "Range Not Satisfiable"
        500 -> "Internal Server Error"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        else -> "Error"
    }

    private fun randomHex(byteCount: Int): String {
        val bytes = ByteArray(byteCount)
        SecureRandom().nextBytes(bytes)
        val sb = StringBuilder(byteCount * 2)
        for (b in bytes) sb.append(String.format(Locale.US, "%02x", b.toInt() and 0xFF))
        return sb.toString()
    }

    private fun fmt1(value: Double): String = String.format(Locale.US, "%.1f", value)
    private fun fmt3(value: Double): String = String.format(Locale.US, "%.3f", value)

    companion object {
        private val threadSeq = AtomicInteger(0)
    }
}
