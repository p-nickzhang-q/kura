@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.kura.remote.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kura.remote.data.Facet
import com.kura.remote.data.Facets
import com.kura.remote.logic.FilterQuery
import com.kura.remote.logic.Filters

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FilterSheet(
    initial: Filters,
    facets: Facets?,
    facetsLoading: Boolean,
    facetsError: String,
    onLoadFacets: () -> Unit,
    onDismiss: () -> Unit,
    onApply: (Filters) -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var draft by remember(initial) {
        mutableStateOf(
            initial.copy(tags = initial.tags.toList(), actors = initial.actors.toList()),
        )
    }
    var query by remember { mutableStateOf("") }
    val lowerQuery = query.trim().lowercase()

    LaunchedEffect(Unit) {
        if (facets == null && !facetsLoading) onLoadFacets()
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = KuraColors.Surface,
        scrimColor = KuraColors.Scrim,
    ) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.88f)) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 20.dp, end = 16.dp, top = 4.dp, bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "筛选",
                    color = KuraColors.Text,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = KuraColors.Sans,
                    modifier = Modifier.weight(1f),
                )
                KuraIconButton(
                    icon = KuraIconKind.Close,
                    onClick = onDismiss,
                    label = "关闭筛选",
                )
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(KuraColors.Line))

            Column(
                modifier = Modifier
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(start = 20.dp, end = 20.dp, top = 16.dp, bottom = 8.dp),
            ) {
                if (facetsLoading) {
                    Text(
                        text = "候选加载中…",
                        color = KuraColors.Faint,
                        fontSize = 12.sp,
                        fontFamily = KuraColors.Sans,
                        modifier = Modifier.padding(bottom = 12.dp),
                    )
                } else if (facetsError.isNotEmpty()) {
                    Text(
                        text = "候选加载失败：$facetsError（仍可按快捷 / 状态 / 类型筛选）",
                        color = KuraColors.Warm,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                        fontFamily = KuraColors.Sans,
                        modifier = Modifier.padding(bottom = 12.dp),
                    )
                }

                val f = facets
                FilterGroup(title = "快捷") {
                    ChipFlow {
                        OptionChip("★ 收藏", f?.favorites, draft.favorite) {
                            draft = draft.copy(favorite = !draft.favorite)
                        }
                        OptionChip("破解", f?.cracked, draft.cracked) {
                            draft = draft.copy(cracked = !draft.cracked)
                        }
                        OptionChip("缺封面", f?.missingPoster, draft.missing) {
                            draft = draft.copy(missing = !draft.missing)
                        }
                    }
                }

                FilterGroup(title = "状态", hint = "单选") {
                    ChipFlow {
                        OptionChip("全部", null, draft.state == "") {
                            draft = draft.copy(state = "")
                        }
                        OptionChip("未刮削", f?.unscraped, draft.state == "unscraped") {
                            draft = draft.copy(state = "unscraped")
                        }
                        OptionChip("已刮削", f?.scraped, draft.state == "scraped") {
                            draft = draft.copy(state = "scraped")
                        }
                        OptionChip("抓取失败", f?.exhausted, draft.state == "exhausted") {
                            draft = draft.copy(state = "exhausted")
                        }
                    }
                }

                FilterGroup(title = "类型", hint = "单选") {
                    val typeFacets = f?.type ?: emptyList()
                    val counts = FilterQuery.typeCounts(typeFacets)
                    val order = FilterQuery.typeOrder(typeFacets, draft.type)
                    ChipFlow {
                        OptionChip("全部", null, draft.type == "") {
                            draft = draft.copy(type = "")
                        }
                        order.forEach { value ->
                            OptionChip(
                                label = FilterQuery.typeLabel(value),
                                count = counts[value],
                                active = draft.type == value,
                            ) {
                                draft = draft.copy(type = if (draft.type == value) "" else value)
                            }
                        }
                    }
                }

                FilterGroup(title = "排序", hint = "点字段切换 ↑↓，再点回到默认") {
                    ChipFlow {
                        OptionChip("默认", null, draft.sort.isEmpty()) {
                            draft = draft.copy(sort = "")
                        }
                        FilterQuery.SORT_ORDER.forEach { field ->
                            val active = FilterQuery.sortFieldOf(draft.sort) == field
                            val label = FilterQuery.SORT_LABEL[field] ?: field
                            val arrow = if (active) (if (FilterQuery.sortIsDesc(draft.sort)) " ↓" else " ↑") else ""
                            OptionChip(label + arrow, null, active) {
                                draft = draft.copy(sort = FilterQuery.cycleSort(draft.sort, field))
                            }
                        }
                    }
                }

                FilterGroup(title = "搜候选") {
                    KuraTextField(
                        value = query,
                        onValueChange = { query = it },
                        placeholder = "搜片商 / 厂牌 / 系列 / 导演 / 标签 / 演员",
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    )
                }

                FilterGroup(title = "片商", hint = "单选") {
                    SingleFacetChips(
                        list = f?.studios ?: emptyList(),
                        selected = draft.studio,
                        query = lowerQuery,
                        onSelect = { draft = draft.copy(studio = it) },
                    )
                }
                FilterGroup(title = "厂牌", hint = "单选") {
                    SingleFacetChips(
                        list = f?.labels ?: emptyList(),
                        selected = draft.label,
                        query = lowerQuery,
                        onSelect = { draft = draft.copy(label = it) },
                    )
                }
                FilterGroup(title = "系列", hint = "单选") {
                    SingleFacetChips(
                        list = f?.series ?: emptyList(),
                        selected = draft.series,
                        query = lowerQuery,
                        onSelect = { draft = draft.copy(series = it) },
                    )
                }
                FilterGroup(title = "导演", hint = "单选") {
                    SingleFacetChips(
                        list = f?.directors ?: emptyList(),
                        selected = draft.director,
                        query = lowerQuery,
                        onSelect = { draft = draft.copy(director = it) },
                    )
                }
                FilterGroup(title = "标签", hint = "多选 · 同时包含") {
                    MultiFacetChips(
                        list = f?.tags ?: emptyList(),
                        selected = draft.tags,
                        query = lowerQuery,
                        onToggle = { draft = draft.copy(tags = FilterQuery.toggleMulti(draft.tags, it)) },
                    )
                }
                FilterGroup(title = "演员", hint = "多选 · 任一") {
                    MultiFacetChips(
                        list = f?.actors ?: emptyList(),
                        selected = draft.actors,
                        query = lowerQuery,
                        onToggle = { draft = draft.copy(actors = FilterQuery.toggleMulti(draft.actors, it)) },
                    )
                }
            }

            Box(Modifier.fillMaxWidth().height(1.dp).background(KuraColors.Line))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                KuraButton(
                    text = "清空全部",
                    onClick = {
                        draft = Filters()
                        query = ""
                    },
                    primary = false,
                    modifier = Modifier.weight(1f),
                )
                KuraButton(
                    text = "完成",
                    onClick = { onApply(draft) },
                    primary = true,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun FilterGroup(
    title: String,
    hint: String? = null,
    content: @Composable () -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(bottom = 24.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = title,
                color = KuraColors.Muted,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
            )
            if (hint != null) {
                Spacer(Modifier.width(8.dp))
                Text(
                    text = hint,
                    color = KuraColors.Faint,
                    fontSize = 12.sp,
                    fontFamily = KuraColors.Sans,
                )
            }
        }
        Spacer(Modifier.height(10.dp))
        content()
    }
}

@Composable
private fun ChipFlow(content: @Composable () -> Unit) {
    FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        content()
    }
}

@Composable
private fun OptionChip(
    label: String,
    count: Int?,
    active: Boolean,
    onClick: () -> Unit,
) {
    KuraChip(label = label, count = count, active = active, onClick = onClick)
}

@Composable
private fun SingleFacetChips(
    list: List<Facet>,
    selected: String,
    query: String,
    onSelect: (String) -> Unit,
) {
    val merged = mutableListOf<Pair<String, Int?>>()
    val seen = mutableSetOf<String>()
    for (item in list) {
        if (seen.add(item.value)) merged += item.value to item.count
    }
    if (selected.isNotEmpty() && selected !in seen) {
        merged.add(0, selected to null)
    }
    val shown = merged.filter { it.first == selected || FilterQuery.matchesFacetQuery(it.first, query) }
    if (shown.isEmpty()) {
        Text(
            text = if (query.isNotEmpty()) "没有匹配的候选" else "暂无候选",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            fontFamily = KuraColors.Sans,
            modifier = Modifier.padding(vertical = 4.dp),
        )
        return
    }
    ChipFlow {
        shown.forEach { (value, count) ->
            OptionChip(label = value, count = count, active = value == selected) {
                onSelect(if (value == selected) "" else value)
            }
        }
    }
}

@Composable
private fun MultiFacetChips(
    list: List<Facet>,
    selected: List<String>,
    query: String,
    onToggle: (String) -> Unit,
) {
    val merged = mutableListOf<Pair<String, Int?>>()
    val seen = mutableSetOf<String>()
    for (item in list) {
        if (seen.add(item.value)) merged += item.value to item.count
    }
    val missing = selected.filter { it !in seen }
    if (missing.isNotEmpty()) {
        val prefix = missing.map { it to null }
        merged.addAll(0, prefix)
    }
    val shown = merged.filter { it.first in selected || FilterQuery.matchesFacetQuery(it.first, query) }
    if (shown.isEmpty()) {
        Text(
            text = if (query.isNotEmpty()) "没有匹配的候选" else "暂无候选",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            fontFamily = KuraColors.Sans,
            modifier = Modifier.padding(vertical = 4.dp),
        )
        return
    }
    ChipFlow {
        shown.forEach { (value, count) ->
            OptionChip(label = value, count = count, active = value in selected) {
                onToggle(value)
            }
        }
    }
}
