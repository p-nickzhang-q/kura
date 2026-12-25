package com.kura.remote.state

import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.kura.remote.AppState
import com.kura.remote.data.Facets
import com.kura.remote.data.ItemSummary
import com.kura.remote.data.KuraApi
import com.kura.remote.data.LibraryOption
import com.kura.remote.data.PlaybackSummary
import com.kura.remote.logic.FilterQuery
import com.kura.remote.logic.Filters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

const val PAGE_LIMIT = 24

/**
 * 媒体库页状态。列表状态保存在 App 级 AppState 里, 详情页作为覆盖层压在媒体库上,
 * 所以返回时筛选/搜索/已加载分页/滚动位置天然保留。
 */
class LibraryState(private val app: AppState) {

    // 每换一次服务器就换一个新实例, 旧请求的 seq 自然失效。
    private var scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    var filters by mutableStateOf(Filters())
    var searchText by mutableStateOf("")
    var q by mutableStateOf("")
    /** 当前选中的媒体库 id; null = 全部库 (与网页 state.libraryId 同口径)。 */
    var libraryId by mutableStateOf<Int?>(null)
        private set
    /** /api/libraries 返回的媒体库列表; 旧端 404/失败时为空 → UI 隐藏库栏。 */
    var libraries by mutableStateOf<List<LibraryOption>>(emptyList())
        private set

    val items = mutableStateListOf<ItemSummary>()
    var total by mutableStateOf(0)
        private set
    var offset by mutableStateOf(0)
        private set
    var loading by mutableStateOf(false)
        private set
    var loadingMore by mutableStateOf(false)
        private set
    var skeletons by mutableStateOf(false)
        private set
    var loaded by mutableStateOf(false)
        private set
    var errorBanner by mutableStateOf<String?>(null)
        private set
    var connected by mutableStateOf<Boolean?>(null)
    var libraryTotal: Int? = null
        private set

    var facets by mutableStateOf<Facets?>(null)
        private set
    var facetsLoading by mutableStateOf(false)
        private set
    var facetsError by mutableStateOf("")
        private set

    var gridState by mutableStateOf(LazyGridState())
        private set

    private var loadSeq = 0
    private var started = false
    private var librariesLoading = false

    fun ensureStarted() {
        if (started || app.config == null) return
        started = true
        loadLibraries()
        loadFacets()
        loadItems(true)
    }

    fun dispose() {
        scope.cancel()
        loadSeq++
    }

    /**
     * 读取 /api/libraries; 失败/旧端 404 不阻断影片列表也不报大错, 只隐藏库栏。
     * 刷新后当前选中的库不存在 (被删/改名) 时归零为全部库并重载 (同网页 renderLibraryFilter)。
     */
    fun loadLibraries() {
        val cfg = app.config ?: return
        if (librariesLoading) return
        librariesLoading = true
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { KuraApi(cfg).fetchLibraries() }
                libraries = result
                connected = true
                val resolved = FilterQuery.resolveLibraryId(libraryId, result)
                if (resolved != libraryId) {
                    libraryId = resolved
                    finishFilterChange(true)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                libraries = emptyList()
                if (libraryId != null) {
                    libraryId = null
                    finishFilterChange(true)
                }
            } finally {
                librariesLoading = false
            }
        }
    }

    fun loadFacets() {
        val cfg = app.config ?: return
        if (facetsLoading) return
        facetsLoading = true
        facetsError = ""
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { KuraApi(cfg).fetchFacets(200) }
                facets = result
                facetsError = ""
                connected = true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                facetsError = e.message ?: "请求失败"
                if (e is com.kura.remote.data.ApiException && e.kind == com.kura.remote.data.ApiErrorKind.CONNECTION) {
                    connected = false
                }
            } finally {
                facetsLoading = false
            }
        }
    }

    /** reset=true 从头加载第一页; false 追加下一页 (每次 24 条)。 */
    fun loadItems(reset: Boolean) {
        val cfg = app.config ?: return
        if (!reset && (loading || loadingMore)) return
        if (reset) {
            loadSeq++
            offset = 0
            total = 0
            loaded = false
            skeletons = true
            errorBanner = null
            items.clear()
        }
        val seq = ++loadSeq
        loading = true
        if (!reset) loadingMore = true
        val query = FilterQuery.buildItemsQuery(filters, q, offset, PAGE_LIMIT, libraryId)
        scope.launch {
            try {
                val page = withContext(Dispatchers.IO) { KuraApi(cfg).fetchItems(query) }
                if (seq != loadSeq) return@launch
                if (reset) items.clear()
                items.addAll(page.items)
                total = page.total
                offset += page.items.size
                loaded = true
                errorBanner = null
                connected = true
                if (q.isBlank() && FilterQuery.activeFiltersCount(filters) == 0 && libraryId == null) {
                    libraryTotal = total
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (seq != loadSeq) return@launch
                if (reset) items.clear()
                loaded = true
                errorBanner = buildString {
                    append("加载失败：")
                    append(e.message ?: "未知错误")
                    append("。请确认电脑端 Kura 还开着、手机和电脑在同一 Wi-Fi。")
                }
                connected = false
            } finally {
                if (seq == loadSeq) {
                    loading = false
                    loadingMore = false
                    skeletons = false
                }
            }
        }
    }

    fun finishFilterChange(scrollToTop: Boolean) {
        if (scrollToTop) {
            scope.launch {
                runCatching { gridState.scrollToItem(0) }
            }
        }
        loadItems(true)
    }

    fun submitSearch() {
        q = searchText.trim()
        finishFilterChange(true)
    }

    fun resetAll() {
        filters = Filters()
        searchText = ""
        q = ""
        libraryId = null
        finishFilterChange(true)
    }

    /** 切换媒体库 (null = 全部库): 保留搜索词与其它筛选, 归零第一页并滚顶 (同网页 applyLibraryFilter)。 */
    fun applyLibraryFilter(id: Int?) {
        if (id != null && id <= 0) return
        if (id == libraryId) return
        libraryId = id
        finishFilterChange(true)
    }

    fun navFlag(key: String) {
        filters = FilterQuery.navFlag(filters, key)
        finishFilterChange(true)
    }

    fun toggleType(value: String) {
        filters = filters.copy(type = if (filters.type == value) "" else value)
        finishFilterChange(true)
    }

    fun applyFilters(newFilters: Filters) {
        filters = newFilters
        finishFilterChange(true)
    }

    fun reload() {
        loadLibraries()
        loadFacets()
        finishFilterChange(false)
    }

    /** 详情页保存进度后本地同步卡片 (已看徽标 / resume 进度条), 不回列表重拉。 */
    fun applyProgressToItem(key: String, summary: PlaybackSummary) {
        val index = items.indexOfFirst { it.key == key }
        if (index < 0) return
        val current = items[index]
        items[index] = current.copy(watched = summary.watched, resume = summary.resume)
    }
}
