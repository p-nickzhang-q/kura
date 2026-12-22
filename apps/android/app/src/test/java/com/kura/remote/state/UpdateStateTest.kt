package com.kura.remote.state

import com.kura.remote.logic.CurrentVersion
import com.kura.remote.logic.UpdateCheckResult
import com.kura.remote.logic.UpdateCheckService
import com.kura.remote.logic.UpdateFailure
import com.kura.remote.logic.UpdateFailureKind
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateStateTest {

    private val current = CurrentVersion("0.6.76", 676, listOf("arm64-v8a"))

    private val available = UpdateCheckResult.Available(
        currentVersion = "0.6.76",
        currentVersionCode = 676,
        latestVersion = "0.6.77",
        latestVersionCode = null,
        releaseDate = "2026-12-22",
        releaseNotes = "修复问题",
        releaseUrl = "https://github.com/p-nickzhang-q/kura/releases/tag/v0.6.77",
        asset = null,
        assetMissingMessage = "无 APK",
    )

    private class FakeService(results: List<Result<UpdateCheckResult>> = emptyList()) : UpdateCheckService {
        private val queue = ArrayDeque<Result<UpdateCheckResult>>().apply { addAll(results) }
        var calls = 0
        val gates = mutableListOf<CompletableDeferred<Unit>>()
        var cancelled = 0

        override suspend fun check(current: CurrentVersion): UpdateCheckResult {
            calls++
            val gate = gates.removeFirstOrNull()
            if (gate != null) {
                try {
                    gate.await()
                } catch (e: kotlinx.coroutines.CancellationException) {
                    cancelled++
                    throw e
                }
            }
            val result = queue.removeFirstOrNull() ?: Result.success(UpdateCheckResult.UpToDate("0.6.76", "0.6.76", null, "2026-12-22", "https://github.com/p-nickzhang-q/kura/releases/latest"))
            return result.getOrThrow()
        }
    }

    private fun waitUntil(timeoutMs: Long = 1000, condition: () -> Boolean) = runBlocking {
        withTimeout(timeoutMs) {
            while (!condition()) Thread.sleep(1)
        }
    }

    @Test
    fun duplicateClickOnlyStartsOneRequest() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val service = FakeService(listOf(Result.success(available)))
            val gate = CompletableDeferred<Unit>()
            service.gates += gate
            val state = UpdateState(service, current, scope)

            assertFalse(state.state.checking)
            state.check()
            waitUntil { state.state.checking }
            state.check()
            state.check()
            Thread.sleep(30)
            assertEquals(1, service.calls)

            gate.complete(Unit)
            waitUntil { !state.state.checking }
            assertTrue(state.state.result is UpdateCheckResult.Available)
            assertNull(state.state.error)
            assertEquals(1, service.calls)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun cancelRestoresPreviousResultAndIgnoresLateResponse() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val service = FakeService(listOf(Result.success(available), Result.success(available.copy(latestVersion = "0.6.78"))))
            val state = UpdateState(service, current, scope)

            // 先拿到一次成功结果
            state.check()
            waitUntil { state.state.result != null && !state.state.checking }
            val first = state.state.result

            // 第二次检查进行中取消：恢复之前结果、不显示 checking；迟到的响应不能污染状态
            val gate = CompletableDeferred<Unit>()
            service.gates += gate
            state.check()
            waitUntil { state.state.checking }
            state.cancel()
            assertFalse(state.state.checking)
            assertEquals(first, state.state.result)
            assertNull(state.state.error)

            gate.complete(Unit)
            Thread.sleep(30)
            assertEquals(first, state.state.result)
            assertFalse(state.state.checking)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun failureSetsErrorWithoutLeavingCheckingFlag() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val failure = UpdateFailure(UpdateFailureKind.RATE_LIMITED, "GitHub API 请求被限流")
            val service = FakeService(listOf(Result.success(UpdateCheckResult.Failed(failure))))
            val state = UpdateState(service, current, scope)
            state.check()
            waitUntil { !state.state.checking && state.state.error != null }
            assertNull(state.state.result)
            assertEquals(failure, state.state.error)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun thrownExceptionBecomesReadableFailureAndDisposeCancelsInFlight() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val service = FakeService(listOf(Result.failure(IllegalStateException("boom"))))
            val state = UpdateState(service, current, scope)
            state.check()
            waitUntil { !state.state.checking && state.state.error != null }
            assertTrue(state.state.error!!.message.isNotEmpty())

            val gate = CompletableDeferred<Unit>()
            service.gates += gate
            state.check()
            waitUntil { state.state.checking }
            state.dispose()
            waitUntil { service.cancelled == 1 }
            assertFalse(state.state.checking)
            // dispose 后不再发新请求
            state.check()
            Thread.sleep(20)
            assertEquals(2, service.calls)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun cancelWhileIdleIsNoop() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val state = UpdateState(FakeService(), current, scope)
            state.cancel()
            assertFalse(state.state.checking)
            assertNull(state.state.result)
            assertNull(state.state.error)
        } finally {
            scope.cancel()
        }
    }
}
