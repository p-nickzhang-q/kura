package com.kura.remote.logic

import com.kura.remote.data.Facet
import com.kura.remote.data.LibraryOption
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.net.URLEncoder

/** 筛选状态, 与手机网页版 state.filters 一一对应。 */
data class Filters(
    val type: String = "",
    val state: String = "",
    val studio: String = "",
    val label: String = "",
    val series: String = "",
    val director: String = "",
    val tags: List<String> = emptyList(),
    val actors: List<String> = emptyList(),
    val favorite: Boolean = false,
    val cracked: Boolean = false,
    val missing: Boolean = false,
    /** 排序: 空串=默认(按文件加入顺序倒序); 否则 `<字段>` 或 `<字段>:desc`。 */
    val sort: String = "",
)

data class TypeOption(val value: String, val count: Int?)

object FilterQuery {
    const val UNTYPED_VALUE = "__untyped__"
    const val UNTYPED_LABEL = "影视"
    const val MULTI_LIMIT = 30

    /** 类型显示顺序 (与内嵌网页 TYPE_LABEL 的键序一致)。 */
    val TYPE_ORDER: List<String> = listOf(
        "censored", "uncensored", "fc2", "chinese", "amateur", "western", "anime", "ugc",
    )

    val TYPE_LABEL: Map<String, String> = mapOf(
        "censored" to "有码",
        "uncensored" to "无码",
        "fc2" to "FC2",
        "chinese" to "国产",
        "amateur" to "素人",
        "western" to "欧美",
        "anime" to "动漫",
        "ugc" to "UGC（本地）",
    )

    val STATE_LABEL: Map<String, String> = mapOf(
        "unscraped" to "未刮削",
        "scraped" to "已刮削",
        "exhausted" to "抓取失败",
    )

    /** 排序字段 (与桌面端表头 / core SORT_COLUMNS 白名单同口径)。 */
    val SORT_ORDER: List<String> = listOf("number", "title", "studio", "release", "duration", "updated")

    val SORT_LABEL: Map<String, String> = linkedMapOf(
        "number" to "番号",
        "title" to "标题",
        "studio" to "片商",
        "release" to "发行日期",
        "duration" to "时长",
        "updated" to "更新时间",
    )

    fun sortFieldOf(sort: String): String = if (sort.isEmpty()) "" else sort.substringBefore(':')

    fun sortIsDesc(sort: String): Boolean = sort.endsWith(":desc")

    fun sortLabel(sort: String): String {
        if (sort.isEmpty()) return "默认"
        val field = sortFieldOf(sort)
        val label = SORT_LABEL[field] ?: field
        return label + if (sortIsDesc(sort)) " ↓" else " ↑"
    }

    /** 点字段 chips 的循环: 升序 → 降序 → 默认。 */
    fun cycleSort(current: String, field: String): String = when (current) {
        field -> "$field:desc"
        "$field:desc" -> ""
        else -> field
    }

    fun typeLabel(value: String): String {
        if (value == UNTYPED_VALUE) return UNTYPED_LABEL
        return TYPE_LABEL[value] ?: value
    }

    /** facet 的 content_type 空串表示影视域无类型条目, 映射成哨兵值。 */
    fun normalizeTypeValue(value: String?): String = if (value.isNullOrEmpty()) UNTYPED_VALUE else value

    /** 已选条件数 (筛选按钮徽标 + 空结果判断)。 */
    fun activeFiltersCount(f: Filters): Int {
        var n = 0
        if (f.type.isNotEmpty()) n++
        if (f.state.isNotEmpty()) n++
        if (f.studio.isNotEmpty()) n++
        if (f.label.isNotEmpty()) n++
        if (f.series.isNotEmpty()) n++
        if (f.director.isNotEmpty()) n++
        n += f.tags.size + f.actors.size
        if (f.favorite) n++
        if (f.cracked) n++
        if (f.missing) n++
        return n
    }

    fun isAllFilters(f: Filters): Boolean =
        f.type.isEmpty() && f.state.isEmpty() && f.studio.isEmpty() && f.label.isEmpty() &&
            f.series.isEmpty() && f.director.isEmpty() && f.tags.isEmpty() && f.actors.isEmpty() &&
            !f.favorite && !f.cracked && !f.missing

    /**
     * 构建 /api/items 的 query (不含 token, 由 KuraApi 拼)。
     * 与网页 buildItemsPath 同参数: limit/offset/q/libraryId/type/state/studio/label/series/director/
     * tags(重复 AND)/actors(重复 OR)/favorite=1/cracked=1/missing=poster。
     * libraryId 仅接受正整数; null/非法不带该参数。
     */
    fun buildItemsQuery(f: Filters, q: String, offset: Int, limit: Int, libraryId: Int? = null): String {
        val parts = mutableListOf("limit=$limit", "offset=$offset")
        fun add(key: String, value: String?) {
            if (value.isNullOrEmpty()) return
            parts += encode(key) + "=" + encode(value)
        }
        add("q", q.trim())
        if (libraryId != null && libraryId > 0) add("libraryId", libraryId.toString())
        add("type", f.type)
        add("state", f.state)
        add("studio", f.studio)
        add("label", f.label)
        add("series", f.series)
        add("director", f.director)
        f.tags.forEach { add("tags", it) }
        f.actors.forEach { add("actors", it) }
        if (f.favorite) add("favorite", "1")
        if (f.cracked) add("cracked", "1")
        if (f.missing) add("missing", "poster")
        add("sort", f.sort)
        return "/api/items?" + parts.joinToString("&")
    }

    /** 标题行主标题 (全部影片 / 收藏 / 破解版 / 缺封面 / 类型 / 状态 / 单标签 ...)。 */
    fun libraryTitle(f: Filters): String = filterTitle(f) ?: "全部影片"

    /**
     * 带媒体库的标题 (对齐网页 updateHeader): 其它筛选/收藏优先覆盖标题,
     * 都没有时选中库显示库名, 否则「全部影片」。
     */
    fun libraryTitle(f: Filters, libraryId: Int?, libraries: List<LibraryOption>): String =
        filterTitle(f) ?: if (libraryId != null) libraryNameFor(libraryId, libraries) else "全部影片"

    private fun filterTitle(f: Filters): String? {
        if (f.favorite) return "收藏"
        if (f.cracked) return "破解版"
        if (f.missing) return "缺封面"
        if (f.type.isNotEmpty()) return typeLabel(f.type)
        if (f.state.isNotEmpty()) return STATE_LABEL[f.state] ?: f.state
        if (f.tags.size == 1) return "标签: ${f.tags[0]}"
        if (f.actors.size == 1) return "演员: ${f.actors[0]}"
        if (f.studio.isNotEmpty()) return f.studio
        if (f.series.isNotEmpty()) return f.series
        if (f.label.isNotEmpty()) return f.label
        if (f.director.isNotEmpty()) return f.director
        return null
    }

    /** 媒体库 id 对应显示名; 列表里找不到时回退「库 <id>」(同网页 libraryNameFor)。 */
    fun libraryNameFor(id: Int, libraries: List<LibraryOption>): String =
        libraries.firstOrNull { it.id == id }?.name ?: "库 $id"

    /** /api/libraries 刷新后: 当前选中库仍存在则保留, 否则归零为全部库 (null)。 */
    fun resolveLibraryId(current: Int?, libraries: List<LibraryOption>): Int? =
        if (current != null && libraries.any { it.id == current }) current else null

    /** 快捷「全部」active: 无其它筛选且未选媒体库 (网页 isAllFilters(f) && !state.libraryId)。 */
    fun isAllSelected(f: Filters, libraryId: Int?): Boolean = isAllFilters(f) && libraryId == null

    /** 空态/已筛选判断: 搜索词、其它筛选或选中媒体库任一即 filtered。 */
    fun isEmptyFiltered(q: String, f: Filters, libraryId: Int?): Boolean =
        q.isNotBlank() || activeFiltersCount(f) > 0 || libraryId != null

    /** 只选了媒体库而没有搜索词/其它筛选 (空态专用文案与切回全部库)。 */
    fun isOnlyLibraryFilter(q: String, f: Filters, libraryId: Int?): Boolean =
        libraryId != null && q.isBlank() && activeFiltersCount(f) == 0

    /**
     * 快捷「收藏 / 破解 / 缺封面」行为: 已只选中它则清空, 否则清空其它条件只留它。
     * 与网页 navFlag 一致 (不碰搜索词 q)。
     */
    fun navFlag(current: Filters, key: String): Filters {
        val otherQuick = when (key) {
            "favorite" -> current.cracked || current.missing
            "cracked" -> current.favorite || current.missing
            else -> current.favorite || current.cracked
        }
        val otherFilters = current.type.isNotEmpty() || current.state.isNotEmpty() ||
            current.studio.isNotEmpty() || current.label.isNotEmpty() ||
            current.series.isNotEmpty() || current.director.isNotEmpty() ||
            current.tags.isNotEmpty() || current.actors.isNotEmpty()
        val onlyThis = when (key) {
            "favorite" -> current.favorite
            "cracked" -> current.cracked
            else -> current.missing
        } && !otherQuick && !otherFilters
        if (onlyThis) return Filters()
        return Filters(
            favorite = key == "favorite",
            cracked = key == "cracked",
            missing = key == "missing",
            sort = current.sort,
        )
    }

    /** facets.type 聚合成 normalized 值 -> 条数 (同值累加)。 */
    fun typeCounts(typeFacets: List<Facet>): Map<String, Int> {
        val map = LinkedHashMap<String, Int>()
        for (item in typeFacets) {
            val value = normalizeTypeValue(item.value)
            map[value] = (map[value] ?: 0) + item.count
        }
        return map
    }

    /**
     * 快捷 chips / 侧栏的类型列表: 固定顺序, facets 未加载时全给; 加载后 0 条隐藏 (除非已选中)。
     * facetsLoaded=false 对应网页 state.facets == null。
     */
    fun visibleTypes(facetsLoaded: Boolean, typeFacets: List<Facet>, selectedType: String): List<TypeOption> {
        val counts = typeCounts(typeFacets)
        val out = mutableListOf<TypeOption>()
        val seen = mutableSetOf<String>()
        for (value in TYPE_ORDER) {
            seen += value
            val count = counts[value]
            if (facetsLoaded && ((count ?: 0) <= 0) && selectedType != value) continue
            out += TypeOption(value, count)
        }
        for (value in counts.keys) {
            if (value in seen) continue
            val count = counts[value]
            if (((count ?: 0) <= 0) && selectedType != value) continue
            out += TypeOption(value, count)
        }
        if (selectedType == UNTYPED_VALUE && UNTYPED_VALUE !in counts) {
            out += TypeOption(UNTYPED_VALUE, null)
        }
        return out
    }

    /** 筛选抽屉类型组顺序: 固定类型 -> facets 里额外类型 -> 已选中的影视哨兵。 */
    fun typeOrder(typeFacets: List<Facet>, selectedType: String): List<String> {
        val counts = typeCounts(typeFacets)
        val order = TYPE_ORDER.toMutableList()
        for (value in counts.keys) {
            if (value !in order) order += value
        }
        if (selectedType == UNTYPED_VALUE && UNTYPED_VALUE !in order) order += UNTYPED_VALUE
        return order
    }

    fun toggleMulti(list: List<String>, value: String): List<String> {
        if (value in list) return list - value
        if (list.size >= MULTI_LIMIT) return list
        return list + value
    }

    /** 候选搜索: 小写子串匹配 (与网页 filterMatches 同规则)。 */
    fun matchesFacetQuery(value: String, query: String): Boolean {
        if (query.isEmpty()) return true
        return value.lowercase().contains(query)
    }

    private fun encode(value: String): String = URLEncoder.encode(value, "UTF-8")
}

/**
 * 解析 /api/libraries: 兼容顶层数组与 {libraries: []}; 只保留正整数 id 并去重(保留首个/服务端顺序),
 * name trim 后为空回退「库 <id>」; 非法 JSON/结构返回空列表 (旧端 404 或异常时调用方隐藏库栏)。
 */
fun parseLibrariesJson(text: String): List<LibraryOption> {
    val root = try {
        JSONTokener(text).nextValue()
    } catch (_: Exception) {
        return emptyList()
    }
    val array: JSONArray = when (root) {
        is JSONArray -> root
        is JSONObject -> root.optJSONArray("libraries") ?: return emptyList()
        else -> return emptyList()
    }
    val out = ArrayList<LibraryOption>(array.length())
    val seen = HashSet<Int>()
    for (i in 0 until array.length()) {
        val obj = array.optJSONObject(i) ?: continue
        val id = positiveIntId(obj.opt("id")) ?: continue
        if (!seen.add(id)) continue
        val rawName = obj.opt("name")
        val name = if (rawName == null || rawName == JSONObject.NULL) "" else rawName.toString().trim()
        out += LibraryOption(id, name.ifEmpty { "库 $id" })
    }
    return out
}

private fun positiveIntId(value: Any?): Int? {
    val d = when (value) {
        is Number -> value.toDouble()
        is String -> value.trim().toDoubleOrNull() ?: return null
        else -> return null
    }
    if (!d.isFinite() || d <= 0.0 || d > Int.MAX_VALUE.toDouble()) return null
    if (d != kotlin.math.floor(d)) return null
    return d.toInt()
}
