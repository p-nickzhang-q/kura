package com.kura.remote.state

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.kura.remote.logic.CurrentVersion
import com.kura.remote.logic.UpdateCheckResult
import com.kura.remote.logic.UpdateCheckService
import com.kura.remote.logic.UpdateFailure
import com.kura.remote.logic.UpdateFailureKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

data class UpdateUiState(
    val checking: Boolean = false,
    val result: UpdateCheckResult? = null,
    val error: UpdateFailure? = null,
)

/**
 * 设置页版本更新检查状态机:
 * - 检查中重复点击直接忽略 (单飞)
 * - 取消/页面销毁时取消协程并恢复检查前结果, 迟到响应不污染状态
 * - 只持有检查 UI 状态, 不触碰服务器配置/播放记录/媒体库
 */
class UpdateState(
    private val service: UpdateCheckService,
    private val current: CurrentVersion,
    private val scope: CoroutineScope,
) {
    var state by mutableStateOf(UpdateUiState())
        private set

    private var job: Job? = null
    private var restoreOnCancel: UpdateUiState? = null
    private var requestSeq = 0L
    private var disposed = false

    fun check() {
        if (disposed) return
        if (state.checking || job?.isActive == true) return

        val previous = state
        val seq = ++requestSeq
        restoreOnCancel = previous
        state = previous.copy(checking = true, error = null)

        job = scope.launch {
            val next = try {
                when (val result = service.check(current)) {
                    is UpdateCheckResult.Failed -> UpdateUiState(
                        checking = false,
                        result = null,
                        error = result.failure,
                    )
                    else -> UpdateUiState(checking = false, result = result, error = null)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                UpdateUiState(
                    checking = false,
                    result = null,
                    error = UpdateFailure(
                        UpdateFailureKind.UNKNOWN,
                        "检查更新失败，请稍后重试或打开 Releases 页面",
                    ),
                )
            }
            if (seq == requestSeq && !disposed) {
                state = next
                restoreOnCancel = null
                job = null
            }
        }
    }

    fun cancel() {
        if (disposed) return
        if (!state.checking && job?.isActive != true) return
        requestSeq++
        val running = job
        job = null
        running?.cancel()
        val restored = restoreOnCancel ?: state
        state = restored.copy(checking = false)
        restoreOnCancel = null
    }

    fun dispose() {
        if (disposed) return
        cancel()
        disposed = true
    }
}
