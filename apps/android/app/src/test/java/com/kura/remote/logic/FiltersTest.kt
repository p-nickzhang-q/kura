package com.kura.remote.logic

import com.kura.remote.data.Facet
import com.kura.remote.data.LibraryOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FiltersTest {

    @Test
    fun emptyQueryOnlyHasPaging() {
        assertEquals("/api/items?limit=24&offset=0", FilterQuery.buildItemsQuery(Filters(), "", 0, 24))
        assertEquals(0, FilterQuery.activeFiltersCount(Filters()))
        assertTrue(FilterQuery.isAllFilters(Filters()))
    }

    @Test
    fun buildsAllFilterParamsInWebOrder() {
        val filters = Filters(
            type = FilterQuery.UNTYPED_VALUE,
            state = "scraped",
            studio = "S1",
            label = "L1",
            series = "Ser",
            director = "Dir",
            tags = listOf("a", "b"),
            actors = listOf("x", "y"),
            favorite = true,
            cracked = true,
            missing = true,
        )
        val path = FilterQuery.buildItemsQuery(filters, "  hello world ", 48, 24)
        assertEquals(
            "/api/items?limit=24&offset=48&q=hello+world&type=__untyped__&state=scraped&studio=S1&label=L1&series=Ser&director=Dir&tags=a&tags=b&actors=x&actors=y&favorite=1&cracked=1&missing=poster",
            path,
        )
        assertEquals(13, FilterQuery.activeFiltersCount(filters))
    }

    @Test
    fun sortQueryAndCycleMatchWeb() {
        assertEquals(
            "/api/items?limit=24&offset=0&type=censored&sort=release%3Adesc",
            FilterQuery.buildItemsQuery(Filters(type = "censored", sort = "release:desc"), "", 0, 24),
        )
        assertEquals("默认", FilterQuery.sortLabel(""))
        assertEquals("发行日期 ↑", FilterQuery.sortLabel("release"))
        assertEquals("发行日期 ↓", FilterQuery.sortLabel("release:desc"))
        assertEquals("release:desc", FilterQuery.cycleSort("release", "release"))
        assertEquals("", FilterQuery.cycleSort("release:desc", "release"))
        assertEquals("number", FilterQuery.cycleSort("release:desc", "number"))
        assertEquals(0, FilterQuery.activeFiltersCount(Filters(sort = "release:desc")))
        assertTrue(FilterQuery.isAllFilters(Filters(sort = "release:desc")))
        assertEquals(
            listOf("number", "title", "studio", "release", "duration", "updated"),
            FilterQuery.SORT_ORDER,
        )
        // 快捷筛选不清掉当前排序
        assertEquals(
            Filters(favorite = true, sort = "release:desc"),
            FilterQuery.navFlag(Filters(sort = "release:desc"), "favorite"),
        )
    }

    @Test
    fun titleMatchesWebPrecedence() {
        assertEquals("全部影片", FilterQuery.libraryTitle(Filters()))
        assertEquals("收藏", FilterQuery.libraryTitle(Filters(favorite = true, type = "censored")))
        assertEquals("破解版", FilterQuery.libraryTitle(Filters(cracked = true)))
        assertEquals("缺封面", FilterQuery.libraryTitle(Filters(missing = true)))
        assertEquals("无码", FilterQuery.libraryTitle(Filters(type = "uncensored")))
        assertEquals("影视", FilterQuery.libraryTitle(Filters(type = FilterQuery.UNTYPED_VALUE)))
        assertEquals("未刮削", FilterQuery.libraryTitle(Filters(state = "unscraped")))
        assertEquals("标签: 单人", FilterQuery.libraryTitle(Filters(tags = listOf("单人"))))
        assertEquals("演员: 某人", FilterQuery.libraryTitle(Filters(actors = listOf("某人"))))
        assertEquals("S1", FilterQuery.libraryTitle(Filters(studio = "S1", series = "Ser")))
        assertEquals("Ser", FilterQuery.libraryTitle(Filters(series = "Ser", label = "L")))
        assertEquals("L", FilterQuery.libraryTitle(Filters(label = "L", director = "D")))
        assertEquals("D", FilterQuery.libraryTitle(Filters(director = "D")))
    }

    @Test
    fun navFlagTogglesQuickOnly() {
        // 已只选收藏 -> 再点收藏清空
        assertEquals(Filters(), FilterQuery.navFlag(Filters(favorite = true), "favorite"))
        // 有其它条件 -> 只留新快捷
        assertEquals(Filters(cracked = true), FilterQuery.navFlag(Filters(favorite = true, type = "censored"), "cracked"))
        assertEquals(Filters(missing = true), FilterQuery.navFlag(Filters(), "missing"))
    }

    @Test
    fun visibleTypesFollowsFacetCountsAndSelection() {
        val facets = listOf(
            Facet("censored", 5),
            Facet("uncensored", 0),
            Facet("", 2),
            Facet("custom", 1),
        )
        val loaded = FilterQuery.visibleTypes(true, facets, "")
        // 0 条类型隐藏 (未选中时), 额外类型 (空串归为 __untyped__ / custom) 排后面
        assertEquals(listOf("censored", FilterQuery.UNTYPED_VALUE, "custom"), loaded.map { it.value })
        assertEquals(5, loaded[0].count)
        assertFalse(loaded.any { it.value == "uncensored" })

        // 已选中的 0 条类型仍然显示, 方便取消
        val selectedZero = FilterQuery.visibleTypes(true, facets, "uncensored")
        assertTrue(selectedZero.any { it.value == "uncensored" && it.count == 0 })

        // facets 未加载 -> 固定类型全部列出 (count null), 无 untyped (除非已选)
        val unloaded = FilterQuery.visibleTypes(false, emptyList(), "")
        assertEquals(FilterQuery.TYPE_ORDER, unloaded.map { it.value })
        assertTrue(unloaded.all { it.count == null })

        // facets 已加载但没有类型计数时, 只显示已选中的影视哨兵
        val untypedSelected = FilterQuery.visibleTypes(true, emptyList(), FilterQuery.UNTYPED_VALUE)
        assertEquals(listOf(FilterQuery.UNTYPED_VALUE), untypedSelected.map { it.value })
        assertNull(untypedSelected[0].count)
    }

    @Test
    fun toggleMultiRespectsLimit() {
        assertEquals(listOf("a", "b"), FilterQuery.toggleMulti(listOf("a"), "b"))
        assertEquals(listOf("b"), FilterQuery.toggleMulti(listOf("a", "b"), "a"))
        val full = (1..FilterQuery.MULTI_LIMIT).map { it.toString() }
        assertEquals(full, FilterQuery.toggleMulti(full, "overflow"))
    }

    @Test
    fun typeOrderAppendsUnknownAndSelectedUntyped() {
        val facets = listOf(Facet("", 3), Facet("custom", 2))
        val order = FilterQuery.typeOrder(facets, "")
        assertEquals(FilterQuery.TYPE_ORDER, order.take(FilterQuery.TYPE_ORDER.size))
        assertTrue(order.contains("__untyped__"))
        assertTrue(order.contains("custom"))
        val selected = FilterQuery.typeOrder(emptyList(), FilterQuery.UNTYPED_VALUE)
        assertEquals(FilterQuery.UNTYPED_VALUE, selected.last())
    }

    @Test
    fun facetQueryIsCaseInsensitiveSubstring() {
        assertTrue(FilterQuery.matchesFacetQuery("S1 NOIR", "noir"))
        assertTrue(FilterQuery.matchesFacetQuery("anything", ""))
        assertFalse(FilterQuery.matchesFacetQuery("abc", "zzz"))
    }

    @Test
    fun buildItemsQueryAddsLibraryIdAfterQBeforeFilters() {
        val filters = Filters(type = "censored", tags = listOf("a"), favorite = true)
        assertEquals(
            "/api/items?limit=24&offset=48&q=hello+world&libraryId=7&type=censored&tags=a&favorite=1",
            FilterQuery.buildItemsQuery(filters, " hello world ", 48, 24, 7),
        )
        // 空搜索词也保留 libraryId 在 type 前
        assertEquals(
            "/api/items?limit=24&offset=0&libraryId=7&type=censored&tags=a&favorite=1",
            FilterQuery.buildItemsQuery(filters, "", 0, 24, 7),
        )
        // null / 非法 id (<=0) 不带 libraryId 参数
        assertEquals(
            "/api/items?limit=24&offset=0&type=censored&tags=a&favorite=1",
            FilterQuery.buildItemsQuery(filters, "", 0, 24, null),
        )
        assertEquals(
            "/api/items?limit=24&offset=0&type=censored&tags=a&favorite=1",
            FilterQuery.buildItemsQuery(filters, "", 0, 24, 0),
        )
        assertEquals(
            "/api/items?limit=24&offset=0&type=censored&tags=a&favorite=1",
            FilterQuery.buildItemsQuery(filters, "", 0, 24, -3),
        )
    }

    @Test
    fun libraryTitlePrefersFiltersThenLibraryNameThenAll() {
        val libraries = listOf(LibraryOption(1, "主库"), LibraryOption(2, "4K 库"))
        assertEquals("主库", FilterQuery.libraryTitle(Filters(), 1, libraries))
        assertEquals("4K 库", FilterQuery.libraryTitle(Filters(), 2, libraries))
        // 其它筛选优先覆盖库名
        assertEquals("收藏", FilterQuery.libraryTitle(Filters(favorite = true), 1, libraries))
        assertEquals("破解版", FilterQuery.libraryTitle(Filters(cracked = true), 1, libraries))
        assertEquals("缺封面", FilterQuery.libraryTitle(Filters(missing = true), 1, libraries))
        assertEquals("有码", FilterQuery.libraryTitle(Filters(type = "censored"), 1, libraries))
        assertEquals("未刮削", FilterQuery.libraryTitle(Filters(state = "unscraped"), 1, libraries))
        assertEquals("标签: 单人", FilterQuery.libraryTitle(Filters(tags = listOf("单人")), 1, libraries))
        assertEquals("演员: 某人", FilterQuery.libraryTitle(Filters(actors = listOf("某人")), 1, libraries))
        assertEquals("S1", FilterQuery.libraryTitle(Filters(studio = "S1"), 1, libraries))
        assertEquals("Ser", FilterQuery.libraryTitle(Filters(series = "Ser"), 1, libraries))
        assertEquals("厂牌A", FilterQuery.libraryTitle(Filters(label = "厂牌A"), 1, libraries))
        assertEquals("导演A", FilterQuery.libraryTitle(Filters(director = "导演A"), 1, libraries))
        // 多标签/多演员不单独决定标题, 回退库名 (同网页)
        assertEquals("主库", FilterQuery.libraryTitle(Filters(tags = listOf("a", "b")), 1, libraries))
        assertEquals("全部影片", FilterQuery.libraryTitle(Filters(), null, libraries))
        // 库 id 不在列表里回退「库 <id>」
        assertEquals("库 99", FilterQuery.libraryTitle(Filters(), 99, libraries))
        assertEquals("库 7", FilterQuery.libraryNameFor(7, emptyList()))
    }

    @Test
    fun librarySelectionHelpersMatchWebSemantics() {
        val libraries = listOf(LibraryOption(1, "主库"), LibraryOption(2, "4K 库"))
        assertTrue(FilterQuery.isAllSelected(Filters(), null))
        assertFalse(FilterQuery.isAllSelected(Filters(), 1))
        assertFalse(FilterQuery.isAllSelected(Filters(favorite = true), null))

        assertEquals(2, FilterQuery.resolveLibraryId(2, libraries))
        assertNull(FilterQuery.resolveLibraryId(3, libraries))
        assertNull(FilterQuery.resolveLibraryId(null, libraries))
        assertNull(FilterQuery.resolveLibraryId(1, emptyList()))

        assertFalse(FilterQuery.isEmptyFiltered("", Filters(), null))
        assertTrue(FilterQuery.isEmptyFiltered("q", Filters(), null))
        assertTrue(FilterQuery.isEmptyFiltered("", Filters(favorite = true), null))
        assertTrue(FilterQuery.isEmptyFiltered("", Filters(), 1))

        assertTrue(FilterQuery.isOnlyLibraryFilter("", Filters(), 1))
        assertFalse(FilterQuery.isOnlyLibraryFilter("  ", Filters(), null))
        assertFalse(FilterQuery.isOnlyLibraryFilter("q", Filters(), 1))
        assertFalse(FilterQuery.isOnlyLibraryFilter("", Filters(type = "anime"), 1))
    }

    @Test
    fun parseLibrariesJsonAcceptsArrayAndWrapper() {
        val arrayJson = """
            [
              {"id": 2, "name": " 主库 "},
              {"id": 1, "name": ""},
              {"id": 2, "name": "重复"},
              {"id": 0, "name": "零"},
              {"id": -1, "name": "负"},
              {"id": 1.5, "name": "小数"},
              {"id": "abc", "name": "文本"},
              {"name": "缺 id"},
              null,
              {"id": 3}
            ]
        """.trimIndent()
        assertEquals(
            listOf(LibraryOption(2, "主库"), LibraryOption(1, "库 1"), LibraryOption(3, "库 3")),
            parseLibrariesJson(arrayJson),
        )

        assertEquals(
            listOf(LibraryOption(5, "B")),
            parseLibrariesJson("""{"libraries":[{"id":5,"name":"B"}]}"""),
        )
        // 无 libraries 字段 / 非法 JSON / 非数组结构 -> 空列表 (调用方隐藏库栏)
        assertTrue(parseLibrariesJson("""{"foo":[]}""").isEmpty())
        assertTrue(parseLibrariesJson("not json").isEmpty())
        assertTrue(parseLibrariesJson("""{"libraries":"oops"}""").isEmpty())
        assertTrue(parseLibrariesJson("").isEmpty())
    }
}
