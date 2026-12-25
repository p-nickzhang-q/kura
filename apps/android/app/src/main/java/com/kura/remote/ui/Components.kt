package com.kura.remote.ui

import androidx.compose.animation.core.animateFloat
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.kura.remote.AppState
import com.kura.remote.data.ItemSummary
import com.kura.remote.logic.Format

/** 应用根: 媒体库常驻底层, 详情页/设置页作为覆盖层 (列表状态天然保留)。 */
@Composable
fun KuraRoot(app: AppState) {
    Box(Modifier.fillMaxSize().background(KuraColors.Bg)) {
        val library = app.library
        if (library != null) {
            LibraryScreen(
                app = app,
                library = library,
                onOpenSettings = { app.openSettings() },
                onOpenDetail = { key -> app.openDetail(key) },
            )
            val detail = app.detail
            if (detail != null) {
                DetailScreen(app = app, detail = detail, onBack = { app.closeDetail() })
            }
        }
        if (app.settingsOpen) {
            SettingsScreen(app = app, onDone = { app.closeSettings() })
        }
    }
}

@Composable
fun BrandMark(size: Dp = 36.dp) {
    Box(
        modifier = Modifier
            .size(size)
            .clip(RoundedCornerShape(size * 0.28f))
            .background(KuraColors.Accent),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = "K",
            color = KuraColors.Ink,
            fontSize = (size.value * 0.52f).sp,
            lineHeight = (size.value * 0.58f).sp,
            fontWeight = FontWeight.Bold,
            fontFamily = KuraColors.Sans,
        )
    }
}

@Composable
fun ConnectionDot(color: Color, size: Dp = 6.dp, modifier: Modifier = Modifier) {
    Box(modifier.size(size).clip(CircleShape).background(color))
}

@Composable
fun KuraPill(
    text: String,
    modifier: Modifier = Modifier,
    background: Color = Color(0x8C0A0D14),
    border: Color = KuraColors.Line,
    textColor: Color = KuraColors.Text,
    fontSize: Int = 12,
    fontWeight: FontWeight = FontWeight.SemiBold,
    minHeight: Dp = 28.dp,
    horizontalPadding: Dp = 12.dp,
) {
    Box(
        modifier = modifier
            .heightIn(min = minHeight)
            .clip(CircleShape)
            .background(background)
            .border(1.dp, border, CircleShape)
            .padding(horizontal = horizontalPadding, vertical = 1.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = textColor,
            fontSize = fontSize.sp,
            fontWeight = fontWeight,
            fontFamily = KuraColors.Sans,
            maxLines = 1,
        )
    }
}

@Composable
fun KuraChip(
    label: String,
    count: Int?,
    active: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .heightIn(min = 44.dp)
            .clip(CircleShape)
            .background(if (active) KuraColors.Accent.copy(alpha = 0.14f) else KuraColors.Surface)
            .border(
                1.dp,
                if (active) KuraColors.Accent.copy(alpha = 0.55f) else KuraColors.Line,
                CircleShape,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            color = if (active) KuraColors.Text else KuraColors.Muted,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
        )
        if (count != null) {
            Spacer(Modifier.width(8.dp))
            Text(
                text = count.toString(),
                color = KuraColors.Faint,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

@Composable
fun KuraButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    primary: Boolean = true,
    enabled: Boolean = true,
    icon: KuraIconKind? = null,
    height: Dp = 44.dp,
    /** 次要按钮的已看/已选状态视觉区分 (is-on 等价)。 */
    active: Boolean = false,
    /** 无障碍切换状态 (aria-pressed 等价); null 不声明。 */
    stateDescription: String? = null,
) {
    val shape = RoundedCornerShape(12.dp)
    val activeBackground = KuraColors.Ok.copy(alpha = 0.14f)
    val activeBorder = KuraColors.Ok.copy(alpha = 0.42f)
    val background = when {
        primary -> KuraColors.Accent
        active -> activeBackground
        else -> Color(0x0DF4F6FA)
    }
    val borderColor = when {
        primary -> Color.Transparent
        active -> activeBorder
        else -> KuraColors.Line
    }
    val contentColor = when {
        primary -> KuraColors.Ink
        active -> KuraColors.Ok
        else -> KuraColors.Text
    }
    Row(
        modifier = modifier
            .height(height)
            .clip(shape)
            .background(if (enabled) background else background.copy(alpha = 0.55f))
            .border(1.dp, borderColor, shape)
            .then(
                if (stateDescription != null) {
                    Modifier.semantics { this.stateDescription = stateDescription }
                } else {
                    Modifier
                },
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) {
            KuraIcon(icon, 18.dp, contentColor.copy(alpha = if (enabled) 1f else 0.55f))
            Spacer(Modifier.width(8.dp))
        }
        Text(
            text = text,
            color = contentColor.copy(alpha = if (enabled) 1f else 0.55f),
            fontSize = 14.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun KuraIconButton(
    icon: KuraIconKind,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = KuraColors.Muted,
    background: Color = Color(0x0AF4F6FA),
    label: String? = null,
) {
    Box(
        modifier = modifier
            .size(44.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(background)
            .border(1.dp, KuraColors.Line, RoundedCornerShape(12.dp))
            .clickable(onClickLabel = label, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        KuraIcon(icon, 18.dp, tint)
    }
}

@Composable
fun KuraTextField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    trailing: (@Composable () -> Unit)? = null,
) {
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = modifier.fillMaxWidth(),
        singleLine = true,
        textStyle = TextStyle(color = KuraColors.Text, fontSize = 14.sp, fontFamily = KuraColors.Sans),
        cursorBrush = SolidColor(KuraColors.Accent),
        visualTransformation = visualTransformation,
        keyboardOptions = keyboardOptions,
        keyboardActions = keyboardActions,
        decorationBox = { inner ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(KuraColors.Surface2)
                    .border(1.dp, KuraColors.Line, RoundedCornerShape(12.dp))
                    .padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) {
                        Text(
                            text = placeholder,
                            color = KuraColors.Faint,
                            fontSize = 14.sp,
                            fontFamily = KuraColors.Sans,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    inner()
                }
                trailing?.invoke()
            }
        },
    )
}

/** 与网页 TYPE_ART 对应的占位图强调色。 */
fun artColor(contentType: String): Color = when (contentType) {
    "uncensored" -> KuraColors.Ok
    "fc2" -> KuraColors.Teal
    "chinese" -> KuraColors.Rose
    "amateur" -> KuraColors.Warm
    "western" -> KuraColors.Violet
    "anime" -> KuraColors.Sand
    "ugc" -> KuraColors.Muted
    else -> KuraColors.Accent
}

@Composable
fun PosterCard(
    item: ItemSummary,
    resolveUrl: (String) -> String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(14.dp)
    Column(
        modifier = modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(2f / 3f)
                .shadow(10.dp, shape, clip = false, ambientColor = Color.Black, spotColor = Color.Black)
                .clip(shape)
                .background(KuraColors.Surface2)
                .border(1.dp, KuraColors.Line, shape),
        ) {
            PosterPlaceholder(item, Modifier.matchParentSize())
            val cover = item.cover
            if (!cover.isNullOrEmpty()) {
                AsyncImage(
                    model = resolveUrl(cover),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.matchParentSize(),
                )
            }

            val typeText = Format.itemTypeLabel(item.contentTypeLabel, item.contentType, item.domainLabel)
            val year = Format.parseDateYear(item.releaseDate)
            if (typeText.isNotEmpty() || year.isNotEmpty() || item.watched) {
                Row(
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .fillMaxWidth()
                        .padding(12.dp),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (typeText.isNotEmpty()) {
                            KuraPill(
                                text = typeText,
                                minHeight = 26.dp,
                                horizontalPadding = 10.dp,
                                fontSize = 11,
                            )
                        }
                        if (item.watched) {
                            KuraPill(
                                text = "已看",
                                minHeight = 22.dp,
                                horizontalPadding = 8.dp,
                                background = KuraColors.Ok.copy(alpha = 0.18f),
                                border = KuraColors.Ok.copy(alpha = 0.42f),
                                textColor = KuraColors.Ok,
                                fontSize = 11,
                            )
                        }
                    }
                    if (year.isNotEmpty()) {
                        Text(
                            text = year,
                            color = KuraColors.Text.copy(alpha = 0.7f),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFamily = KuraColors.Sans,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                }
            }

            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .background(
                        Brush.verticalGradient(
                            listOf(Color.Transparent, KuraColors.Bg.copy(alpha = 0.88f)),
                        ),
                    )
                    .padding(start = 12.dp, end = 12.dp, top = 36.dp, bottom = 12.dp),
            ) {
                Column {
                    if (item.cracked) {
                        KuraPill(
                            text = "破解",
                            background = KuraColors.Warm,
                            border = KuraColors.Warm,
                            textColor = KuraColors.Ink,
                            fontWeight = FontWeight.Bold,
                            minHeight = 24.dp,
                            horizontalPadding = 9.dp,
                        )
                        Spacer(Modifier.height(6.dp))
                    }
                    Text(
                        text = Format.posterCode(item.number, item.key),
                        color = KuraColors.Text.copy(alpha = 0.72f),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        letterSpacing = 0.6.sp,
                        fontFamily = KuraColors.Sans,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = Format.posterTitle(item.title, item.number, item.key),
                        color = KuraColors.Text,
                        fontSize = 16.sp,
                        lineHeight = 20.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = KuraColors.Sans,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            val resume = item.resume
            if (resume != null && resume.durationSec.isFinite() && resume.durationSec > 0) {
                val fraction = (resume.positionSec / resume.durationSec).coerceIn(0.0, 1.0).toFloat()
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .height(4.dp)
                        .background(KuraColors.Bg.copy(alpha = 0.55f)),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth(fraction)
                            .fillMaxHeight()
                            .background(KuraColors.Accent),
                    )
                }
            }
        }
        Spacer(Modifier.height(12.dp))
        Column(Modifier.padding(horizontal = 2.dp)) {
            Text(
                text = Format.posterTitle(item.title, item.number, item.key),
                color = KuraColors.Text,
                fontSize = 13.sp,
                lineHeight = 18.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(4.dp))
            Text(
                text = Format.cardMeta(
                    item.releaseDate,
                    item.studio,
                    item.contentType,
                    item.contentTypeLabel,
                    item.domainLabel,
                ),
                color = KuraColors.Faint,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                fontFamily = KuraColors.Sans,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun PosterPlaceholder(item: ItemSummary, modifier: Modifier) {
    val glow = artColor(item.contentType)
    BoxWithConstraints(
        modifier = modifier.drawBehind {
            drawRect(
                Brush.linearGradient(
                    colors = listOf(KuraColors.Surface2, KuraColors.Bg),
                    start = Offset(0f, 0f),
                    end = Offset(size.width * 0.4f, size.height),
                ),
            )
            drawRect(
                Brush.radialGradient(
                    colors = listOf(glow.copy(alpha = 0.42f), Color.Transparent),
                    center = Offset(size.width * 0.74f, size.height * 0.26f),
                    radius = size.width * 0.78f,
                ),
            )
            drawCircle(
                color = KuraColors.Text.copy(alpha = 0.12f),
                radius = size.width * 0.34f,
                center = Offset(size.width * 0.82f, size.height * 0.2f),
                style = Stroke(width = 1.dp.toPx()),
            )
        },
    ) {
        Text(
            text = Format.posterNumText(item.number, item.key),
            color = KuraColors.Text.copy(alpha = 0.08f),
            fontSize = 52.sp,
            lineHeight = 52.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = KuraColors.Sans,
            maxLines = 1,
            modifier = Modifier
                .align(Alignment.TopEnd)
                .padding(top = maxHeight * 0.36f, end = 8.dp),
        )
    }
}

/** 加载失败可重试错误条 (warm 色)。 */
@Composable
fun ErrorBanner(message: String, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(KuraColors.Warm.copy(alpha = 0.06f))
            .border(1.dp, KuraColors.Warm.copy(alpha = 0.34f), RoundedCornerShape(12.dp))
            .padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = message,
            color = KuraColors.Warm,
            fontSize = 13.sp,
            lineHeight = 19.sp,
            fontFamily = KuraColors.Sans,
            modifier = Modifier.weight(1f).padding(vertical = 6.dp),
        )
        Box(
            modifier = Modifier
                .heightIn(min = 44.dp)
                .clip(RoundedCornerShape(10.dp))
                .clickable(onClick = onRetry)
                .padding(horizontal = 12.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = "重试",
                color = KuraColors.Warm,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}

/** 空库 / 空筛选结果占位盒; onlyLibrary/onBackToAllLibraries 用于「只选了媒体库」文案与切回全部库。 */
@Composable
fun EmptyBox(
    filtered: Boolean,
    onClear: () -> Unit,
    modifier: Modifier = Modifier,
    onlyLibrary: Boolean = false,
    onBackToAllLibraries: (() -> Unit)? = null,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .drawBehind {
                drawRoundRect(
                    color = KuraColors.Surface.copy(alpha = 0.5f),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(16.dp.toPx()),
                )
                drawRoundRect(
                    color = KuraColors.LineStrong,
                    style = Stroke(
                        width = 1.dp.toPx(),
                        pathEffect = androidx.compose.ui.graphics.PathEffect.dashPathEffect(floatArrayOf(10f, 10f)),
                    ),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(16.dp.toPx()),
                )
            }
            .padding(horizontal = 20.dp, vertical = 40.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = if (filtered) "没有符合条件的影片" else "库里还没有影片",
            color = KuraColors.Text,
            fontSize = 16.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
        )
        Text(
            text = when {
                !filtered -> "请先在电脑端的 Kura 里扫描、刮削，再回来刷新。"
                onlyLibrary -> "当前媒体库里还没有影片，可以切换到「全部库」。"
                else -> "试试移除筛选或换个关键词。"
            },
            color = KuraColors.Muted,
            fontSize = 14.sp,
            lineHeight = 22.sp,
            fontFamily = KuraColors.Sans,
        )
        if (filtered) {
            Spacer(Modifier.height(4.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (onBackToAllLibraries != null) {
                    KuraButton(
                        text = "切回全部库",
                        onClick = onBackToAllLibraries,
                        primary = false,
                        height = 44.dp,
                    )
                }
                KuraButton(text = "清空筛选", onClick = onClear, primary = false, height = 44.dp)
            }
        }
    }
}

/** 首次加载/重置时的占位卡片 (呼吸动画)。 */
@Composable
fun SkeletonCard(modifier: Modifier = Modifier) {
    val alpha = androidx.compose.animation.core.rememberInfiniteTransition(label = "skeleton")
        .animateFloat(
            initialValue = 0.45f,
            targetValue = 0.9f,
            animationSpec = androidx.compose.animation.core.infiniteRepeatable(
                animation = androidx.compose.animation.core.tween(1400),
                repeatMode = androidx.compose.animation.core.RepeatMode.Reverse,
            ),
            label = "skeletonAlpha",
        )
    val color = KuraColors.Surface2.copy(alpha = alpha.value)
    Column(modifier.fillMaxWidth()) {
        Box(
            Modifier
                .fillMaxWidth()
                .aspectRatio(2f / 3f)
                .clip(RoundedCornerShape(14.dp))
                .background(color),
        )
        Spacer(Modifier.height(12.dp))
        Box(Modifier.fillMaxWidth(0.78f).height(18.dp).clip(RoundedCornerShape(6.dp)).background(color))
        Spacer(Modifier.height(6.dp))
        Box(Modifier.fillMaxWidth(0.46f).height(14.dp).clip(RoundedCornerShape(6.dp)).background(color))
    }
}

@Suppress("unused")
private fun PaddingValues.unused() = Unit
