package com.kura.remote.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.kura.remote.AppState
import com.kura.remote.data.HlsProbeOutcome
import com.kura.remote.data.ItemDetail
import com.kura.remote.data.KuraApi
import com.kura.remote.data.MediaFile
import com.kura.remote.data.PlaybackProgress
import com.kura.remote.data.ServerCapabilities
import com.kura.remote.logic.HlsAvailability
import com.kura.remote.logic.HlsAvailabilityCache
import com.kura.remote.logic.PlaybackLogic
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 详情页数据 + 进度本地聚合。POST /playback 先乐观更新本地 (回列表立刻生效),
 * 成功后用服务端返回的 updatedAt 校准; 请求失败静默忽略, 不影响播放。
 */
class DetailState(private val app: AppState, val key: String) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    var item by mutableStateOf<ItemDetail?>(null)
    var files by mutableStateOf<List<MediaFile>>(emptyList())
    var loading by mutableStateOf(true)
    var error by mutableStateOf<String?>(null)
    /** /api/capabilities; 旧端没有 hls 字段时 hls=null。失败为 null 不阻断详情。 */
    var capabilities by mutableStateOf<ServerCapabilities?>(null)
    /** 手动标记已看/未看时同步当前播放器节流基线 (详情页的 PlayerController 注册; 只对活动匹配文件生效)。 */
    var onPlaybackMarked: ((fileId: Int, progress: PlaybackProgress) -> Unit)? = null

    private var loadSeq = 0
    // 单调递增的本地时间戳: 手机与电脑时钟有偏差时也能保证乐观更新不被旧值覆盖。
    private var maxUpdatedAt = 0L

    fun load() {
        val cfg = app.config ?: return
        val seq = ++loadSeq
        loading = true
        error = null
        scope.launch {
            try {
                val api = KuraApi(cfg)
                val (detail, caps) = withContext(Dispatchers.IO) {
                    coroutineScope {
                        val itemDeferred = async { api.fetchItem(key) }
                        val capsDeferred = async {
                            runCatching { api.fetchCapabilities() }.getOrNull()
                        }
                        itemDeferred.await() to capsDeferred.await()
                    }
                }
                if (seq != loadSeq) return@launch
                item = detail
                files = detail.files
                capabilities = caps
                loading = false
                error = null
                app.library?.connected = true
                probeLegacyHls(cfg, detail.files)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (seq != loadSeq) return@launch
                loading = false
                error = e.message ?: "请求失败"
                app.library?.connected = false
            }
        }
    }

    /**
     * 与网页 applyProgressLocal 同口径: 只用不旧于本地的进度覆盖文件, 再聚合 watched/resume,
     * 同时更新列表卡片对应条目。
     */
    fun applyProgressLocal(fileId: Int, progress: PlaybackProgress) {
        val current = item ?: return
        if (progress.updatedAt > maxUpdatedAt) maxUpdatedAt = progress.updatedAt
        var matched = false
        val updatedFiles = files.map { file ->
            if (file.id != fileId) {
                file
            } else {
                val existing = file.progress
                if (existing != null && existing.updatedAt > progress.updatedAt) {
                    file
                } else {
                    matched = true
                    file.copy(progress = progress)
                }
            }
        }
        if (!matched) return
        files = updatedFiles
        val summary = PlaybackLogic.computePlaybackSummary(updatedFiles)
        item = current.copy(watched = summary.watched, resume = summary.resume, files = updatedFiles)
        app.library?.applyProgressToItem(key, summary)
    }

    /**
     * 发进度: 先按 buildPlaybackPayload 校验/钳制, 本地乐观更新; 网络请求 fire-and-forget,
     * 任何失败 (断网/404/超时) 都吞掉, 绝不打断播放。
     */
    fun postProgress(fileId: Int, positionSec: Double, durationSec: Double, finished: Boolean) {
        val cfg = app.config ?: return
        val payload = PlaybackLogic.buildPlaybackPayload(fileId, positionSec, durationSec, finished) ?: return
        val localStamp = maxOf(System.currentTimeMillis(), maxUpdatedAt + 1)
        applyProgressLocal(
            fileId,
            PlaybackProgress(
                positionSec = payload.positionSec,
                durationSec = payload.durationSec,
                finished = payload.finished,
                updatedAt = localStamp,
            ),
        )
        app.scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { KuraApi(cfg).postPlayback(payload) }
                if (result != null) applyProgressLocal(fileId, result)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // 静默: 进度保存失败不能影响播放
            }
        }
    }

    /**
     * 手动标记单个文件已看/未看: 先构造标记进度 (未知时长回退 1s), 乐观更新本地 + 同步播放器基线,
     * 再独立异步 POST /playback; 失败静默并保留乐观结果, 不阻断其他文件。
     */
    fun markFileWatched(fileId: Int, watched: Boolean) {
        val cfg = app.config ?: return
        val file = files.firstOrNull { it.id == fileId } ?: return
        val payload = PlaybackLogic.markPlaybackState(file, watched) ?: return
        val localStamp = maxOf(System.currentTimeMillis(), maxUpdatedAt + 1)
        val localProgress = PlaybackProgress(
            positionSec = payload.positionSec,
            durationSec = payload.durationSec,
            finished = payload.finished,
            updatedAt = localStamp,
        )
        applyProgressLocal(fileId, localProgress)
        onPlaybackMarked?.invoke(fileId, localProgress)
        app.scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { KuraApi(cfg).postPlayback(payload) }
                if (result != null) applyProgressLocal(fileId, result)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // 静默: 单个文件标记失败不能阻断其他文件或播放
            }
        }
    }

    /**
     * 手动标记条目所有文件已看/未看: 逐文件独立提交 /playback,
     * 一个失败不阻断其它 (与网页 toggleItemWatched 同口径)。
     */
    fun markItemWatched(watched: Boolean) {
        val snapshot = files.toList()
        for (file in snapshot) {
            markFileWatched(file.id, watched)
        }
    }

    /**
     * 旧端 /api/item 没有 hls 字段时, 在后台对 playlist 做一次有界 HEAD 探测并缓存;
     * 不阻塞详情渲染或起播, 失败不缓存、起播仍按旧端兼容假设尝试并自动回退。
     */
    private fun probeLegacyHls(cfg: com.kura.remote.data.ServerConfig, list: List<MediaFile>) {
        for (file in list) {
            if (file.hls != null || file.id <= 0) continue
            if (HlsAvailabilityCache.get(cfg.baseUrl, file) != null) continue
            app.scope.launch {
                val result = withContext(Dispatchers.IO) {
                    runCatching { KuraApi(cfg).probeHlsPlaylist(file.id) }.getOrNull()
                } ?: return@launch
                val availability = when (result.outcome) {
                    HlsProbeOutcome.AVAILABLE -> HlsAvailability.Available
                    HlsProbeOutcome.UNAVAILABLE -> HlsAvailability.Unavailable(
                        when (result.statusCode) {
                            400 -> "legacy-hls-400"
                            404 -> "legacy-hls-404"
                            503 -> "legacy-hls-503"
                            else -> "legacy-hls-404"
                        },
                    )
                    HlsProbeOutcome.UNKNOWN -> null
                } ?: return@launch
                HlsAvailabilityCache.put(cfg.baseUrl, file, availability)
                withContext(Dispatchers.Main.immediate) { app.markHlsProbeUpdated() }
            }
        }
    }

    fun dispose() {
        loadSeq++
        scope.cancel()
    }
}
