package com.kura.remote

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.kura.remote.data.ServerConfig
import com.kura.remote.data.SettingsStore
import com.kura.remote.state.DetailState
import com.kura.remote.state.LibraryState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

class KuraApp : Application() {
    lateinit var state: AppState

    override fun onCreate() {
        super.onCreate()
        state = AppState(this)
    }
}

/**
 * App 级单例状态 (挂在 Application 上, 方向变化/Activity 重建不丢):
 * 当前服务器配置、媒体库状态、打开的详情、设置页开关。
 * 列表与详情作为「常驻层 + 覆盖层」保留, 返回列表时无需重新加载即可保留滚动与筛选。
 */
class AppState(app: Application) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val settings = SettingsStore(app)

    var config by mutableStateOf<ServerConfig?>(settings.load())
        private set
    /** 播放器质量标签的手动选择 (进程内保留, 默认自动); 跨详情页保留。 */
    var playbackPreference by mutableStateOf(com.kura.remote.logic.PlaybackPreference.AUTO)
    /** 旧端 HLS HEAD 探测完成后递增, 触发详情/质量面板刷新。 */
    var hlsProbeRevision by mutableStateOf(0)
        private set
    var library by mutableStateOf<LibraryState?>(null)
        private set
    var detail by mutableStateOf<DetailState?>(null)
        private set
    var settingsOpen by mutableStateOf(config == null)
        private set

    init {
        if (config != null) {
            library = LibraryState(this).also { it.ensureStarted() }
        }
    }

    fun openSettings() {
        settingsOpen = true
    }

    fun closeSettings() {
        // 首次启动没配置时不能关掉设置页 (没有可显示的媒体库)
        if (config != null) settingsOpen = false
    }

    /** 设置页验证成功后调用: 落盘新配置、废弃旧列表/详情、重新加载媒体库。 */
    fun applyConfig(newConfig: ServerConfig) {
        settings.save(newConfig)
        config = newConfig
        com.kura.remote.logic.HlsAvailabilityCache.clear()
        detail?.dispose()
        detail = null
        library?.dispose()
        library = LibraryState(this).also { it.ensureStarted() }
        settingsOpen = false
    }

    fun markHlsProbeUpdated() {
        hlsProbeRevision += 1
    }

    fun openDetail(key: String) {
        detail?.dispose()
        val state = DetailState(this, key)
        detail = state
        state.load()
    }

    fun closeDetail() {
        detail?.dispose()
        detail = null
    }
}
