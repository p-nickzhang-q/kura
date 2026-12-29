@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.kura.remote.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kura.remote.AppState
import com.kura.remote.logic.FilterQuery
import com.kura.remote.logic.Format
import com.kura.remote.logic.authUrl
import com.kura.remote.state.LibraryState
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.distinctUntilChanged

@Composable
fun LibraryScreen(
    app: AppState,
    library: LibraryState,
    onOpenSettings: () -> Unit,
    onOpenDetail: (String) -> Unit,
) {
    val config = app.config
    var filterSheetOpen by remember { mutableStateOf(false) }
    val keyboard = LocalSoftwareKeyboardController.current
    val activeCount = FilterQuery.activeFiltersCount(library.filters)
    val resolveUrl: (String) -> String = { path ->
        if (config != null) authUrl(config.baseUrl, config.token, path) else path
    }

    LaunchedEffect(library) {
        snapshotFlow {
            val info = library.gridState.layoutInfo
            val lastVisible = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            Triple(lastVisible, info.totalItemsCount, library.items.size)
        }
            .distinctUntilChanged()
            .collect { (lastVisible, totalCount, _) ->
                if (totalCount > 0 && lastVisible >= totalCount - 4 &&
                    library.offset < library.total && !library.loading && !library.loadingMore &&
                    library.errorBanner == null
                ) {
                    library.loadItems(false)
                }
            }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(KuraColors.Bg)
            .drawBehind {
                drawRect(
                    Brush.radialGradient(
                        colors = listOf(KuraColors.Accent.copy(alpha = 0.12f), Color.Transparent),
                        center = Offset(size.width * 0.18f, 0f),
                        radius = size.width * 0.95f,
                    ),
                )
                drawRect(
                    Brush.radialGradient(
                        colors = listOf(KuraColors.Rose.copy(alpha = 0.07f), Color.Transparent),
                        center = Offset(size.width * 0.92f, size.height * 0.05f),
                        radius = size.width * 0.75f,
                    ),
                )
            },
    ) {
        Column(Modifier.fillMaxSize().navigationBarsPadding()) {
            LibraryHeader(
                library = library,
                activeCount = activeCount,
                onOpenSettings = onOpenSettings,
                onOpenFilter = {
                    filterSheetOpen = true
                    if (library.facets == null && !library.facetsLoading) library.loadFacets()
                },
                onSearchSubmit = {
                    library.submitSearch()
                    keyboard?.hide()
                },
            )
            LibraryFilterBar(library)
            QuickChips(library)
            LibraryGrid(
                library = library,
                resolveUrl = resolveUrl,
                onOpenDetail = onOpenDetail,
            )
        }
    }

    if (filterSheetOpen) {
        FilterSheet(
            initial = library.filters,
            facets = library.facets,
            facetsLoading = library.facetsLoading,
            facetsError = library.facetsError,
            onLoadFacets = { library.loadFacets() },
            onDismiss = { filterSheetOpen = false },
            onApply = { filters ->
                filterSheetOpen = false
                library.applyFilters(filters)
                keyboard?.hide()
            },
        )
    }
}

@Composable
private fun LibraryHeader(
    library: LibraryState,
    activeCount: Int,
    onOpenSettings: () -> Unit,
    onOpenFilter: () -> Unit,
    onSearchSubmit: () -> Unit,
) {
    val statusText = when (library.connected) {
        false -> "连接断开"
        true -> "局域网已连接"
        null -> "连接中…"
    }
    val statusColor = when (library.connected) {
        false -> KuraColors.Danger
        true -> KuraColors.Ok
        null -> KuraColors.Faint
    }
    val refreshTransition = rememberInfiniteTransition(label = "refresh")
    val refreshAngle by refreshTransition.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(900, easing = LinearEasing), RepeatMode.Restart),
        label = "refreshAngle",
    )

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(horizontal = 16.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().height(52.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BrandMark(36.dp)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = "Kura",
                    color = KuraColors.Text,
                    fontSize = 20.sp,
                    lineHeight = 22.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = KuraColors.Sans,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    ConnectionDot(statusColor)
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = statusText,
                        color = KuraColors.Muted,
                        fontSize = 12.sp,
                        fontFamily = KuraColors.Sans,
                        maxLines = 1,
                    )
                }
            }
            KuraIconButton(
                icon = KuraIconKind.Settings,
                onClick = onOpenSettings,
                label = "服务器设置",
            )
            Spacer(Modifier.width(8.dp))
            KuraIconButton(
                icon = KuraIconKind.Refresh,
                onClick = { library.reload() },
                modifier = Modifier.rotate(if (library.loading) refreshAngle else 0f),
                label = "刷新",
            )
        }
        Spacer(Modifier.height(8.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SearchBox(
                value = library.searchText,
                onValueChange = { library.searchText = it },
                onSubmit = onSearchSubmit,
                modifier = Modifier.weight(1f),
            )
            FilterButton(activeCount = activeCount, onClick = onOpenFilter)
        }
        Spacer(Modifier.height(12.dp))
    }
}

@Composable
private fun SearchBox(
    value: String,
    onValueChange: (String) -> Unit,
    onSubmit: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = modifier
            .height(44.dp)
            .clip(shape)
            .background(KuraColors.Surface)
            .border(1.dp, KuraColors.Line, shape)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        KuraIcon(KuraIconKind.Search, 18.dp, KuraColors.Faint)
        Spacer(Modifier.width(8.dp))
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (value.isEmpty()) {
                Text(
                    text = "搜番号 / 标题 / 演员 / 标签",
                    color = KuraColors.Faint,
                    fontSize = 14.sp,
                    fontFamily = KuraColors.Sans,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
                textStyle = TextStyle(color = KuraColors.Text, fontSize = 14.sp, fontFamily = KuraColors.Sans),
                cursorBrush = SolidColor(KuraColors.Accent),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { onSubmit() }),
            )
        }
    }
}

@Composable
private fun FilterButton(activeCount: Int, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = Modifier
            .height(44.dp)
            .clip(shape)
            .background(KuraColors.Surface)
            .border(1.dp, KuraColors.Line, shape)
            .clickable(onClickLabel = if (activeCount > 0) "筛选（已选 $activeCount 项）" else "筛选", onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        KuraIcon(KuraIconKind.Filter, 18.dp, KuraColors.Muted)
        Spacer(Modifier.width(6.dp))
        Text(
            text = "筛选",
            color = KuraColors.Text,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            fontFamily = KuraColors.Sans,
        )
        if (activeCount > 0) {
            Spacer(Modifier.width(6.dp))
            Box(
                modifier = Modifier
                    .height(20.dp)
                    .widthIn(min = 20.dp)
                    .clip(CircleShape)
                    .background(KuraColors.Accent)
                    .padding(horizontal = 5.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = activeCount.toString(),
                    color = KuraColors.Ink,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold,
                    fontFamily = KuraColors.Sans,
                    maxLines = 1,
                )
            }
        }
    }
}

/**
 * 媒体库选择栏 (对齐网页顶部 library-bar): 仅多库时显示, 位于 Header 与 QuickChips 之间。
 * 选项「全部库」+ 各库; 点击选择调用 applyLibraryFilter, 保留搜索词与其它筛选。
 */
@Composable
private fun LibraryFilterBar(library: LibraryState) {
    val libraries = library.libraries
    if (libraries.size <= 1) return
    var expanded by remember { mutableStateOf(false) }
    val selectedId = library.libraryId
    val currentName = if (selectedId != null) FilterQuery.libraryNameFor(selectedId, libraries) else "全部库"
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 16.dp, end = 16.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "媒体库",
            color = KuraColors.Muted,
            fontSize = 12.sp,
            fontFamily = KuraColors.Sans,
            modifier = Modifier.width(52.dp),
        )
        Box(Modifier.weight(1f)) {
            val shape = RoundedCornerShape(12.dp)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .clip(shape)
                    .background(KuraColors.Surface)
                    .border(1.dp, KuraColors.Line, shape)
                    .clickable(
                        onClickLabel = "选择媒体库，当前：$currentName",
                        onClick = { expanded = true },
                    )
                    .semantics { contentDescription = "媒体库：$currentName" }
                    .padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = currentName,
                    color = KuraColors.Text,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    fontFamily = KuraColors.Sans,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    text = "▾",
                    color = KuraColors.Muted,
                    fontSize = 12.sp,
                    fontFamily = KuraColors.Sans,
                )
            }
            DropdownMenu(
                expanded = expanded,
                onDismissRequest = { expanded = false },
            ) {
                val allActive = selectedId == null
                DropdownMenuItem(
                    text = {
                        Text(
                            text = "全部库",
                            color = if (allActive) KuraColors.Accent else KuraColors.Text,
                            fontSize = 13.sp,
                            fontWeight = if (allActive) FontWeight.SemiBold else FontWeight.Normal,
                            fontFamily = KuraColors.Sans,
                        )
                    },
                    onClick = {
                        expanded = false
                        library.applyLibraryFilter(null)
                    },
                )
                libraries.forEach { option ->
                    val active = selectedId == option.id
                    DropdownMenuItem(
                        text = {
                            Text(
                                text = option.name,
                                color = if (active) KuraColors.Accent else KuraColors.Text,
                                fontSize = 13.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                fontFamily = KuraColors.Sans,
                            )
                        },
                        onClick = {
                            expanded = false
                            library.applyLibraryFilter(option.id)
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun QuickChips(library: LibraryState) {
    val filters = library.filters
    val types = FilterQuery.visibleTypes(
        facetsLoaded = library.facets != null,
        typeFacets = library.facets?.type ?: emptyList(),
        selectedType = filters.type,
    )
    LazyRow(
        modifier = Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        item {
            KuraChip(
                "全部",
                null,
                FilterQuery.isAllSelected(filters, library.libraryId),
                onClick = { library.resetAll() },
            )
        }
        item {
            KuraChip("收藏", null, filters.favorite, onClick = { library.navFlag("favorite") })
        }
        item {
            KuraChip("破解", null, filters.cracked, onClick = { library.navFlag("cracked") })
        }
        item {
            KuraChip("缺封面", null, filters.missing, onClick = { library.navFlag("missing") })
        }
        items(types.size) { index ->
            val option = types[index]
            KuraChip(
                label = FilterQuery.typeLabel(option.value),
                count = null,
                active = filters.type == option.value,
                onClick = { library.toggleType(option.value) },
            )
        }
    }
}

@Composable
private fun LibraryGrid(
    library: LibraryState,
    resolveUrl: (String) -> String,
    onOpenDetail: (String) -> Unit,
) {
    LazyVerticalGrid(
        columns = GridCells.Fixed(2),
        state = library.gridState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 36.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        item(span = { GridItemSpan(maxLineSpan) }) {
            TitleRow(library)
        }
        val hasActiveChips = FilterQuery.isEmptyFiltered(library.q, library.filters, library.libraryId) ||
            library.filters.sort.isNotEmpty()
        if (hasActiveChips) {
            item(span = { GridItemSpan(maxLineSpan) }) {
                ActiveFiltersRow(library)
            }
        }
        val banner = library.errorBanner
        if (banner != null) {
            item(span = { GridItemSpan(maxLineSpan) }) {
                ErrorBanner(
                    message = banner,
                    onRetry = { library.loadItems(library.items.isEmpty()) },
                )
            }
        }
        if (library.skeletons && library.items.isEmpty() && banner == null) {
            items(8) {
                SkeletonCard()
            }
        } else if (!library.loading && banner == null && library.items.isEmpty() && library.loaded) {
            item(span = { GridItemSpan(maxLineSpan) }) {
                val selectedLibraryId = library.libraryId
                EmptyBox(
                    filtered = FilterQuery.isEmptyFiltered(library.q, library.filters, selectedLibraryId),
                    onClear = { library.resetAll() },
                    onlyLibrary = FilterQuery.isOnlyLibraryFilter(library.q, library.filters, selectedLibraryId),
                    onBackToAllLibraries = selectedLibraryId?.let { { library.applyLibraryFilter(null) } },
                )
            }
        } else {
            itemsIndexed(library.items, key = { _, item -> item.key }) { _, item ->
                PosterCard(
                    item = item,
                    resolveUrl = resolveUrl,
                    onClick = { onOpenDetail(item.key) },
                )
            }
            if (library.items.isNotEmpty()) {
                item(span = { GridItemSpan(maxLineSpan) }) {
                    GridFooter(library)
                }
            }
        }
    }
}

@Composable
private fun TitleRow(library: LibraryState) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
        verticalAlignment = Alignment.Bottom,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = FilterQuery.libraryTitle(library.filters, library.libraryId, library.libraries),
            color = KuraColors.Text,
            fontSize = 24.sp,
            lineHeight = 28.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Spacer(Modifier.width(12.dp))
        Row(verticalAlignment = Alignment.Bottom) {
            Text(text = "共 ", color = KuraColors.Faint, fontSize = 12.sp, fontFamily = KuraColors.Sans)
            Text(
                text = library.total.toString(),
                color = KuraColors.Text,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
            )
            Text(text = " 部", color = KuraColors.Faint, fontSize = 12.sp, fontFamily = KuraColors.Sans)
        }
    }
}

@Composable
private fun ActiveFiltersRow(library: LibraryState) {
    val chips = mutableListOf<Pair<String, () -> Unit>>()
    val f = library.filters
    if (library.q.isNotBlank()) {
        chips += ("搜索: ${library.q}") to {
            library.q = ""
            library.searchText = ""
            library.finishFilterChange(true)
        }
    }
    val selectedLibraryId = library.libraryId
    if (selectedLibraryId != null) {
        chips += ("媒体库: ${FilterQuery.libraryNameFor(selectedLibraryId, library.libraries)}") to {
            library.applyLibraryFilter(null)
        }
    }
    if (f.type.isNotEmpty()) {
        chips += ("类型: ${FilterQuery.typeLabel(f.type)}") to {
            library.filters = f.copy(type = "")
            library.finishFilterChange(true)
        }
    }
    if (f.state.isNotEmpty()) {
        chips += ("状态: ${FilterQuery.STATE_LABEL[f.state] ?: f.state}") to {
            library.filters = f.copy(state = "")
            library.finishFilterChange(true)
        }
    }
    if (f.studio.isNotEmpty()) {
        chips += ("片商: ${f.studio}") to {
            library.filters = f.copy(studio = "")
            library.finishFilterChange(true)
        }
    }
    if (f.label.isNotEmpty()) {
        chips += ("厂牌: ${f.label}") to {
            library.filters = f.copy(label = "")
            library.finishFilterChange(true)
        }
    }
    if (f.series.isNotEmpty()) {
        chips += ("系列: ${f.series}") to {
            library.filters = f.copy(series = "")
            library.finishFilterChange(true)
        }
    }
    if (f.director.isNotEmpty()) {
        chips += ("导演: ${f.director}") to {
            library.filters = f.copy(director = "")
            library.finishFilterChange(true)
        }
    }
    f.tags.forEach { tag ->
        chips += ("标签: $tag") to {
            library.filters = f.copy(tags = f.tags.filter { it != tag })
            library.finishFilterChange(true)
        }
    }
    f.actors.forEach { actor ->
        chips += ("演员: $actor") to {
            library.filters = f.copy(actors = f.actors.filter { it != actor })
            library.finishFilterChange(true)
        }
    }
    if (f.favorite) {
        chips += "只看收藏" to {
            library.filters = f.copy(favorite = false)
            library.finishFilterChange(true)
        }
    }
    if (f.cracked) {
        chips += "只看破解" to {
            library.filters = f.copy(cracked = false)
            library.finishFilterChange(true)
        }
    }
    if (f.missing) {
        chips += "只看缺封面" to {
            library.filters = f.copy(missing = false)
            library.finishFilterChange(true)
        }
    }
    if (f.sort.isNotEmpty()) {
        chips += "排序: ${FilterQuery.sortLabel(f.sort)}" to {
            library.filters = f.copy(sort = "")
            library.finishFilterChange(true)
        }
    }

    FlowRow(
        modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        chips.forEach { (label, remove) ->
            Row(
                modifier = Modifier
                    .height(44.dp)
                    .clip(CircleShape)
                    .background(KuraColors.Accent.copy(alpha = 0.10f))
                    .border(1.dp, KuraColors.Accent.copy(alpha = 0.32f), CircleShape)
                    .clickable(onClick = remove)
                    .padding(start = 14.dp, end = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = label,
                    color = KuraColors.Text,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    fontFamily = KuraColors.Sans,
                    maxLines = 1,
                )
                Spacer(Modifier.width(4.dp))
                Text(
                    text = "×",
                    color = KuraColors.Muted,
                    fontSize = 14.sp,
                    fontFamily = KuraColors.Sans,
                )
            }
        }
        Box(
            modifier = Modifier
                .height(44.dp)
                .clip(CircleShape)
                .clickable(onClick = { library.resetAll() })
                .padding(horizontal = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = "清空筛选",
                color = KuraColors.Accent,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                fontFamily = KuraColors.Sans,
            )
        }
    }
}

@Composable
private fun GridFooter(library: LibraryState) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = "已显示 ${library.offset} / 共 ${library.total} 部",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            fontFamily = KuraColors.Sans,
        )
        if (library.offset < library.total) {
            Spacer(Modifier.height(10.dp))
            KuraButton(
                text = if (library.loadingMore) "加载中…" else "加载更多",
                onClick = { library.loadItems(false) },
                primary = false,
                enabled = !library.loadingMore,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Suppress("unused")
private fun formatPreviewSeconds(sec: Double) = Format.formatTime(sec)
