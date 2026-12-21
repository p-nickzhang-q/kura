package com.kura.remote.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.kura.remote.AppState
import com.kura.remote.data.ItemDetail
import com.kura.remote.data.KuraApi
import com.kura.remote.data.MediaFile
import com.kura.remote.data.PlaybackProgress
import com.kura.remote.logic.PlaybackLogic
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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
                val detail = withContext(Dispatchers.IO) { KuraApi(cfg).fetchItem(key) }
                if (seq != loadSeq) return@launch
                item = detail
                files = detail.files
                loading = false
                error = null
                app.library?.connected = true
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

    fun dispose() {
        loadSeq++
        scope.cancel()
    }
}
