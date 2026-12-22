@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.kura.remote.ui

import android.os.SystemClock
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.annotation.OptIn
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.safeDrawing
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.PlayerView
import com.kura.remote.data.ItemDetail
import com.kura.remote.logic.DragAxis
import com.kura.remote.logic.Format
import com.kura.remote.logic.PlaybackLogic
import com.kura.remote.logic.PlaybackSourceLogic
import com.kura.remote.logic.DiagnosticsRow
import com.kura.remote.logic.QualityOption
import com.kura.remote.player.PlayerController
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private class TapHolder {
    var job: Job? = null
    var lastUpAt: Long = 0L
}

/**
 * 播放器画面 + 自绘控制层 (Media3 PlayerView useController=false)。
 * 手势与网页版一致: 单击显隐控制层 (播放中 3s 自动淡出), 双击暂停/继续,
 * 画面内横拖 scrub (span=min(duration,180s), 横移>10dp 且横向主导), 竖滑忽略。
 */
@Composable
@OptIn(UnstableApi::class)
fun PlayerStage(
    controller: PlayerController,
    item: ItemDetail,
    modifier: Modifier = Modifier,
    fullscreen: Boolean = false,
    onExit: (() -> Unit)? = null,
) {
    val density = LocalDensity.current
    val thresholdPx = with(density) { PlaybackLogic.SCRUB_DRAG_THRESHOLD_DP.dp.toPx().toDouble() }
    val scope = rememberCoroutineScope()
    val tapHolder = remember { TapHolder() }
    var showQualitySheet by remember { mutableStateOf(false) }
    var showInfoSheet by remember { mutableStateOf(false) }
    LaunchedEffect(showInfoSheet) {
        if (!showInfoSheet) {
            controller.clearPlaybackInfo()
            return@LaunchedEffect
        }
        // 只在面板打开期间每 2 秒低频刷新服务端会话信息, 不增加后台高频请求。
        while (true) {
            controller.refreshPlaybackInfo()
            delay(2000)
        }
    }
    androidx.compose.runtime.DisposableEffect(Unit) {
        onDispose {
            controller.clearPlaybackInfo()
        }
    }

    val currentPlayer = controller.player
    val hasSource = controller.hasSource
    val controlsHidden = controller.controlsHidden
    val errorText = controller.errorMessage
    val isBuffering = controller.isBuffering
    val isPlayingNow = controller.isPlayingNow
    val duration = controller.currentDuration()
    val displayPosition = controller.displayPosition()
    val hudFadeAlpha by animateFloatAsState(
        targetValue = if (controller.hudFading) 0f else 1f,
        animationSpec = tween(180),
        label = "seekHudAlpha",
    )

    Box(modifier.background(if (hasSource) Color.Black else Color.Transparent)) {
        if (!hasSource) {
            StagePlaceholder(item, Modifier.matchParentSize())
        } else {
            AndroidView(
                factory = { ctx ->
                    PlayerView(ctx).apply {
                        setUseController(false)
                        setShowBuffering(PlayerView.SHOW_BUFFERING_NEVER)
                        resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
                        setShutterBackgroundColor(android.graphics.Color.BLACK)
                        keepScreenOn = true
                    }
                },
                update = { view ->
                    if (view.player !== currentPlayer) view.setPlayer(currentPlayer)
                },
                modifier = Modifier.fillMaxSize(),
            )
        }

        // 手势层: 画面之上、控件之下。整块接管单击/双击/横拖; 竖滑忽略。
        Box(
            modifier = Modifier
                .fillMaxSize()
                .pointerInput(controller) {
                    awaitEachGesture {
                        val widthPx = size.width.toFloat()
                        val down = awaitFirstDown(requireUnconsumed = false)
                        val startAbs = controller.currentAbsPosition()
                        val wasPlaying = controller.isPlayingNow
                        var mode = 0 // 0 待判定, 1 横拖 scrub, 2 忽略/已处理
                        try {
                            while (true) {
                                val event = awaitPointerEvent()
                                val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                if (!change.pressed) {
                                    if (mode == 1) {
                                        controller.endScrub(true)
                                        mode = 2
                                    } else if (mode == 0) {
                                        mode = 2
                                        val now = SystemClock.uptimeMillis()
                                        if (tapHolder.lastUpAt != 0L && now - tapHolder.lastUpAt <= 280L) {
                                            tapHolder.lastUpAt = 0L
                                            tapHolder.job?.cancel()
                                            tapHolder.job = null
                                            controller.onDoubleTap()
                                        } else {
                                            tapHolder.lastUpAt = now
                                            tapHolder.job?.cancel()
                                            tapHolder.job = scope.launch {
                                                delay(280)
                                                tapHolder.lastUpAt = 0L
                                                tapHolder.job = null
                                                controller.onTap()
                                            }
                                        }
                                    }
                                    break
                                }
                                val dx = (change.position.x - down.position.x).toDouble()
                                val dy = (change.position.y - down.position.y).toDouble()
                                if (mode == 0) {
                                    when (PlaybackLogic.classifyDragAxis(dx, dy, thresholdPx)) {
                                        DragAxis.HORIZONTAL -> {
                                            if (controller.currentDuration() > 0) {
                                                mode = 1
                                                controller.beginScrub(startAbs, wasPlaying)
                                                controller.updateScrub(
                                                    PlaybackLogic.computeScrubTarget(
                                                        startAbs, dx, widthPx.toDouble(), controller.currentDuration(),
                                                    ),
                                                )
                                                change.consume()
                                            } else {
                                                mode = 2
                                            }
                                        }
                                        DragAxis.VERTICAL -> mode = 2
                                        DragAxis.NONE -> {}
                                    }
                                } else if (mode == 1) {
                                    controller.updateScrub(
                                        PlaybackLogic.computeScrubTarget(
                                            startAbs, dx, widthPx.toDouble(), controller.currentDuration(),
                                        ),
                                    )
                                    change.consume()
                                }
                            }
                        } finally {
                            if (mode == 1) controller.endScrub(false)
                        }
                    }
                },
        )

        // 控件层: 全屏时避让刘海/手势条安全区; 竖屏嵌在页面流里不需要。
        Box(
            modifier = Modifier
                .fillMaxSize()
                .then(if (fullscreen) Modifier.windowInsetsPadding(WindowInsets.safeDrawing) else Modifier),
        ) {
            // 顶部: 状态胶囊 + 播放源胶囊 (自动转码 / 原文件直连)
            AnimatedVisibility(
                visible = !controlsHidden,
                enter = fadeIn(tween(200)),
                exit = fadeOut(tween(200)),
                modifier = Modifier.align(Alignment.TopCenter),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.verticalGradient(
                                listOf(
                                    KuraColors.Bg.copy(alpha = 0.6f),
                                    KuraColors.Bg.copy(alpha = 0.24f),
                                    Color.Transparent,
                                ),
                            ),
                        )
                        .padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 22.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (onExit != null) {
                                Box(
                                    modifier = Modifier
                                        .size(44.dp)
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(KuraColors.Glass)
                                        .border(1.dp, KuraColors.Line, RoundedCornerShape(12.dp))
                                        .clickable(onClickLabel = "退出播放") { onExit() },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    KuraIcon(KuraIconKind.Back, 20.dp, KuraColors.Text)
                                }
                            }
                            LivePill(controller)
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            // 质量标签复用为手动选源入口 (44dp 触控目标, 横屏/竖屏都可用)。
                            Box(
                                modifier = Modifier
                                    .heightIn(min = 44.dp)
                                    .clip(CircleShape)
                                    .clickable(onClickLabel = "选择播放质量") {
                                        controller.showControls()
                                        showQualitySheet = true
                                    }
                                    .padding(vertical = 6.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                KuraPill(
                                    text = controller.qualityLabel,
                                    minHeight = 32.dp,
                                    background = KuraColors.Glass,
                                    border = KuraColors.LineStrong,
                                    textColor = KuraColors.Text,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                            // 播放信息入口 (44dp 触控目标, 不抢占/阻挡手势层)。
                            Box(
                                modifier = Modifier
                                    .size(44.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(KuraColors.Glass)
                                    .border(1.dp, KuraColors.Line, RoundedCornerShape(12.dp))
                                    .clickable(onClickLabel = "播放信息") {
                                        controller.showControls()
                                        showInfoSheet = true
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                KuraIcon(KuraIconKind.Info, 20.dp, KuraColors.Text)
                            }
                        }
                    }
                }
            }

            // 缓冲提示: 顶部居中
            if (isBuffering && errorText == null) {
                Box(
                    modifier = Modifier.align(Alignment.TopCenter).padding(top = 12.dp),
                ) {
                    BufferingPill()
                }
            }

            // 错误面板: 文件损坏/解码不支持/网络中断; 提供重试与外部播放器打开。
            if (errorText != null) {
                ErrorPanel(
                    message = errorText,
                    onRetry = { controller.retry() },
                    onExternal = { controller.openExternally() },
                    modifier = Modifier.align(Alignment.Center).padding(start = 20.dp, end = 20.dp, top = 48.dp),
                )
            }

            // 画面横拖定位 HUD
            val hud = controller.seekHud
            if (hud != null) {
                Box(
                    modifier = Modifier.align(Alignment.Center).graphicsLayer(alpha = hudFadeAlpha),
                ) {
                    SeekHud(hud)
                }
            }

            // 中心播放键 (播放中/缓冲中隐藏; 出错时不显示)
            val canPlay = hasSource || item.files.isNotEmpty()
            AnimatedVisibility(
                visible = !controlsHidden && errorText == null && !isPlayingNow && canPlay,
                enter = fadeIn(tween(200)),
                exit = fadeOut(tween(200)),
                modifier = Modifier.align(Alignment.Center),
            ) {
                CenterPlayButton(onClick = {
                    controller.togglePlay()
                    controller.showControls()
                })
            }

            // 底部控制条: 时间轴 + 播放/±10s/时间/倍速/全屏
            AnimatedVisibility(
                visible = !controlsHidden && errorText == null,
                enter = fadeIn(tween(200)),
                exit = fadeOut(tween(200)),
                modifier = Modifier.align(Alignment.BottomCenter),
            ) {
                val horizontalPadding = if (fullscreen) 20.dp else 8.dp
                val bottomPadding = if (fullscreen) 16.dp else 8.dp
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.verticalGradient(
                                listOf(
                                    Color.Transparent,
                                    KuraColors.Bg.copy(alpha = 0.42f),
                                    KuraColors.Bg.copy(alpha = 0.86f),
                                ),
                            ),
                        )
                        .padding(start = horizontalPadding, end = horizontalPadding, top = 30.dp, bottom = bottomPadding),
                ) {
                    PlayerTimeline(controller)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            ControlButton(
                                icon = if (isPlayingNow) KuraIconKind.Pause else KuraIconKind.Play,
                                onClick = {
                                    controller.togglePlay()
                                    controller.showControls()
                                },
                            )
                            ControlButton(KuraIconKind.Back10, onClick = {
                                controller.seekBy(-10.0)
                                controller.showControls()
                            })
                            ControlButton(KuraIconKind.Forward10, onClick = {
                                controller.seekBy(10.0)
                                controller.showControls()
                            })
                            val timeSize = if (fullscreen) 13.sp else 11.sp
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    text = Format.formatTime(displayPosition),
                                    color = KuraColors.Text,
                                    fontSize = timeSize,
                                    fontWeight = FontWeight.Medium,
                                    fontFamily = KuraColors.Sans,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                                Text(
                                    text = " / ${Format.formatTime(if (duration > 0) duration else null)}",
                                    color = KuraColors.Muted,
                                    fontSize = timeSize,
                                    fontWeight = FontWeight.Medium,
                                    fontFamily = KuraColors.Sans,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                            }
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Box(
                                modifier = Modifier
                                    .height(44.dp)
                                    .widthIn(44.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .clickable {
                                        controller.cycleSpeed()
                                        controller.showControls()
                                    }
                                    .padding(horizontal = 8.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = Format.formatRate(controller.rate),
                                    color = KuraColors.Muted,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = KuraColors.Sans,
                                    maxLines = 1,
                                )
                            }
                            ControlButton(
                                icon = KuraIconKind.Fullscreen,
                                tint = if (fullscreen) KuraColors.Text else KuraColors.Muted,
                                active = fullscreen,
                                onClick = {
                                    controller.toggleFullscreen()
                                    controller.showControls()
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    if (showQualitySheet) {
        QualityPickerSheet(
            controller = controller,
            onDismiss = { showQualitySheet = false },
            onSelect = { preference ->
                controller.selectPreference(preference)
                showQualitySheet = false
                controller.showControls()
            },
        )
    }
    if (showInfoSheet) {
        PlaybackInfoSheet(
            controller = controller,
            onDismiss = {
                showInfoSheet = false
                controller.clearPlaybackInfo()
                controller.showControls()
            },
        )
    }
}

@Composable
private fun PlaybackInfoSheet(
    controller: PlayerController,
    onDismiss: () -> Unit,
) {
    val rows: List<DiagnosticsRow> = controller.diagnosticsRows()
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(KuraColors.Scrim)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                ),
            contentAlignment = Alignment.BottomCenter,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 560.dp)
                    .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .background(KuraColors.Surface)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                    )
                    .navigationBarsPadding()
                    .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            text = "播放信息",
                            color = KuraColors.Text,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFamily = KuraColors.Sans,
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = "当前播放会话的只读诊断",
                            color = KuraColors.Muted,
                            fontSize = 12.sp,
                            fontFamily = KuraColors.Sans,
                        )
                    }
                    KuraIconButton(icon = KuraIconKind.Close, onClick = onDismiss, label = "关闭播放信息")
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(KuraColors.Line))
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(top = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    rows.forEach { row ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(KuraColors.Surface2)
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Text(
                                text = row.label,
                                color = KuraColors.Faint,
                                fontSize = 12.sp,
                                fontFamily = KuraColors.Sans,
                            )
                            Spacer(Modifier.height(2.dp))
                            Text(
                                text = row.value,
                                color = KuraColors.Text,
                                fontSize = 13.sp,
                                lineHeight = 19.sp,
                                fontFamily = KuraColors.Sans,
                            )
                        }
                    }
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = "仅显示当前播放会话可获取的数据，不包含地址、本地路径、token 或其它会话信息。",
                        color = KuraColors.Faint,
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        fontFamily = KuraColors.Sans,
                    )
                }
            }
        }
    }
}

@Composable
private fun QualityPickerSheet(
    controller: PlayerController,
    onDismiss: () -> Unit,
    onSelect: (com.kura.remote.logic.PlaybackPreference) -> Unit,
) {
    val options: List<QualityOption> = controller.qualityOptions()
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(KuraColors.Scrim)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                ),
            contentAlignment = Alignment.BottomCenter,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .background(KuraColors.Surface)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                    )
                    .navigationBarsPadding()
                    .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 18.dp),
            ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(
                        text = "播放质量",
                        color = KuraColors.Text,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = KuraColors.Sans,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = "当前实际路径：${controller.qualityLabel}",
                        color = KuraColors.Muted,
                        fontSize = 12.sp,
                        fontFamily = KuraColors.Sans,
                    )
                }
                KuraIconButton(icon = KuraIconKind.Close, onClick = onDismiss, label = "关闭播放质量")
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(KuraColors.Line))
            Spacer(Modifier.height(8.dp))
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                options.forEach { option ->
                    val selected = option.current && option.enabled
                    val shape = RoundedCornerShape(14.dp)
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 64.dp)
                            .clip(shape)
                            .background(if (selected) KuraColors.Accent.copy(alpha = 0.12f) else KuraColors.Surface2)
                            .border(
                                1.dp,
                                if (selected) KuraColors.Accent.copy(alpha = 0.65f) else KuraColors.Line,
                                shape,
                            )
                            .clickable(enabled = option.enabled, onClickLabel = option.label) {
                                onSelect(option.preference)
                            }
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                text = option.label,
                                color = if (option.enabled) KuraColors.Text else KuraColors.Faint,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                fontFamily = KuraColors.Sans,
                                modifier = Modifier.weight(1f),
                            )
                            if (selected) {
                                KuraPill(
                                    text = "当前",
                                    minHeight = 24.dp,
                                    background = KuraColors.Accent.copy(alpha = 0.16f),
                                    border = KuraColors.Accent.copy(alpha = 0.45f),
                                    textColor = KuraColors.Accent,
                                    fontSize = 11,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            } else if (!option.enabled) {
                                KuraPill(
                                    text = "不可用",
                                    minHeight = 24.dp,
                                    background = KuraColors.Warm.copy(alpha = 0.12f),
                                    border = KuraColors.Warm.copy(alpha = 0.4f),
                                    textColor = KuraColors.Warm,
                                    fontSize = 11,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = option.description,
                            color = if (!option.enabled) KuraColors.Warm else KuraColors.Muted,
                            fontSize = 12.sp,
                            lineHeight = 18.sp,
                            fontFamily = KuraColors.Sans,
                        )
                    }
                }
            }
            Spacer(Modifier.height(10.dp))
            Text(
                text = "自动模式按本机解码能力选源，需要转码时优先流式转码（fMP4 连续流），失败自动回退 HLS 分段/原画；手动选原画直连不会自动切换，兼容转码优先流式转码。不可用项会标明原因。",
                color = KuraColors.Faint,
                fontSize = 11.sp,
                lineHeight = 16.sp,
                fontFamily = KuraColors.Sans,
            )
            }
        }
    }
}

@Composable
private fun LivePill(controller: PlayerController) {
    val stateText = when {
        controller.errorMessage != null -> "已暂停"
        controller.isBuffering -> "缓冲中"
        controller.isPlayingNow -> "正在播放"
        else -> "已暂停"
    }
    val pulseTransition = rememberInfiniteTransition(label = "pulse")
    val pulse by pulseTransition.animateFloat(
        initialValue = 0.45f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "pulseAlpha",
    )
    Row(
        modifier = Modifier
            .height(32.dp)
            .clip(CircleShape)
            .background(KuraColors.Glass)
            .border(1.dp, KuraColors.Line, CircleShape)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(KuraColors.Ok.copy(alpha = pulse)),
        )
        Spacer(Modifier.width(8.dp))
        Text(
            text = stateText,
            color = KuraColors.Text,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
            maxLines = 1,
        )
    }
}

@Composable
private fun BufferingPill() {
    val transition = rememberInfiniteTransition(label = "buffering")
    val angle by transition.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(800, easing = LinearEasing), RepeatMode.Restart),
        label = "bufferingAngle",
    )
    Row(
        modifier = Modifier
            .height(32.dp)
            .clip(CircleShape)
            .background(Color(0xCC090B0F))
            .border(1.dp, KuraColors.LineStrong, CircleShape)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Canvas(Modifier.size(12.dp).rotate(angle)) {
            val stroke = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round)
            drawArc(
                color = KuraColors.Text.copy(alpha = 0.25f),
                startAngle = 0f,
                sweepAngle = 360f,
                useCenter = false,
                style = stroke,
            )
            drawArc(
                color = KuraColors.Text,
                startAngle = -90f,
                sweepAngle = 120f,
                useCenter = false,
                style = stroke,
            )
        }
        Spacer(Modifier.width(8.dp))
        Text(
            text = "缓冲中…",
            color = KuraColors.Text,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
        )
    }
}

@Composable
private fun SeekHud(hud: com.kura.remote.player.SeekHudState) {
    Column(
        modifier = Modifier
            .clip(RoundedCornerShape(16.dp))
            .background(Color(0xBD090B0F))
            .border(1.dp, KuraColors.LineStrong, RoundedCornerShape(16.dp))
            .padding(horizontal = 20.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(verticalAlignment = Alignment.Bottom) {
            Text(
                text = Format.formatTime(hud.target),
                color = KuraColors.Text,
                fontSize = 28.sp,
                lineHeight = 30.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
                maxLines = 1,
            )
            Spacer(Modifier.width(8.dp))
            Text(
                text = "/ ${Format.formatTime(hud.duration)}",
                color = KuraColors.Muted,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                fontFamily = KuraColors.Sans,
                maxLines = 1,
            )
        }
        Spacer(Modifier.height(6.dp))
        KuraPill(
            text = PlaybackLogic.formatScrubDelta(hud.target - hud.startAbs),
            minHeight = 24.dp,
            horizontalPadding = 10.dp,
            background = KuraColors.Text.copy(alpha = 0.12f),
            border = KuraColors.Line,
            textColor = KuraColors.Text,
            fontSize = 12,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
private fun ErrorPanel(
    message: String,
    onRetry: () -> Unit,
    onExternal: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val interaction = remember { MutableInteractionSource() }
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(14.dp))
            .background(Color(0xE6090B0F))
            .border(1.dp, KuraColors.Warm.copy(alpha = 0.42f), RoundedCornerShape(14.dp))
            .clickable(interactionSource = interaction, indication = null, onClick = {})
            .padding(horizontal = 14.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = message,
            color = KuraColors.Warm,
            fontSize = 13.sp,
            lineHeight = 19.sp,
            fontFamily = KuraColors.Sans,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            KuraButton(text = "重试", onClick = onRetry, primary = true, height = 44.dp)
            KuraButton(text = "外部打开", onClick = onExternal, primary = false, height = 44.dp)
        }
    }
}

@Composable
private fun CenterPlayButton(onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .size(56.dp)
            .clip(CircleShape)
            .background(KuraColors.Text.copy(alpha = 0.94f))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        KuraIcon(KuraIconKind.Play, 26.dp, KuraColors.Ink)
    }
}

@Composable
private fun ControlButton(
    icon: KuraIconKind,
    onClick: () -> Unit,
    tint: Color = KuraColors.Text,
    active: Boolean = false,
) {
    Box(
        modifier = Modifier
            .size(44.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(if (active) KuraColors.Text.copy(alpha = 0.16f) else Color.Transparent)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        KuraIcon(icon, 20.dp, tint)
    }
}

@Composable
private fun PlayerTimeline(controller: PlayerController) {
    val duration = controller.currentDuration()
    val displayPosition = controller.displayPosition()
    val ratio = if (duration > 0) (displayPosition / duration).coerceIn(0.0, 1.0).toFloat() else 0f
    val bufferedRatio = if (duration > 0) {
        (controller.bufferedPositionSec / duration).coerceIn(0.0, 1.0).toFloat()
    } else {
        0f
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(24.dp)
            .pointerInput(controller) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    if (controller.currentDuration() <= 0) return@awaitEachGesture
                    val width = size.width.toFloat()
                    if (width <= 0f) return@awaitEachGesture
                    controller.beginTimelineDrag()
                    controller.updateTimelineDrag((down.position.x / width).toDouble().coerceIn(0.0, 1.0))
                    down.consume()
                    var completed = false
                    try {
                        while (true) {
                            val event = awaitPointerEvent()
                            val change = event.changes.firstOrNull { it.id == down.id } ?: break
                            val r = (change.position.x / width).toDouble().coerceIn(0.0, 1.0)
                            controller.updateTimelineDrag(r)
                            if (!change.pressed) {
                                completed = true
                                break
                            }
                            change.consume()
                        }
                    } finally {
                        if (completed) controller.endTimelineDrag() else controller.cancelTimelineDrag()
                    }
                }
            },
    ) {
        Canvas(Modifier.fillMaxSize()) {
            val cy = size.height / 2f
            val trackHeight = 4.dp.toPx()
            val radius = CornerRadius(trackHeight / 2f, trackHeight / 2f)
            val top = cy - trackHeight / 2f
            drawRoundRect(
                color = Color(0x2EF4F6FA),
                topLeft = Offset(0f, top),
                size = Size(size.width, trackHeight),
                cornerRadius = radius,
            )
            if (bufferedRatio > 0f) {
                drawRoundRect(
                    color = Color(0x52F4F6FA),
                    topLeft = Offset(0f, top),
                    size = Size(size.width * bufferedRatio, trackHeight),
                    cornerRadius = radius,
                )
            }
            if (ratio > 0f) {
                drawRoundRect(
                    color = KuraColors.Accent,
                    topLeft = Offset(0f, top),
                    size = Size(size.width * ratio, trackHeight),
                    cornerRadius = radius,
                )
            }
            val knobRadius = 8.dp.toPx()
            val knobX = (size.width * ratio).coerceIn(knobRadius, (size.width - knobRadius).coerceAtLeast(knobRadius))
            drawCircle(
                color = KuraColors.Text,
                radius = knobRadius,
                center = Offset(knobX, cy),
            )
        }
    }
}

@Composable
private fun StagePlaceholder(item: ItemDetail, modifier: Modifier) {
    BoxWithConstraints(
        modifier = modifier.drawBehind {
            drawRect(
                Brush.linearGradient(
                    colors = listOf(KuraColors.Surface2, KuraColors.Bg),
                    start = Offset(0f, 0f),
                    end = Offset(0f, size.height),
                ),
            )
            drawRect(
                Brush.radialGradient(
                    colors = listOf(KuraColors.Warm.copy(alpha = 0.42f), Color.Transparent),
                    center = Offset(size.width * 0.76f, size.height * 0.28f),
                    radius = size.width * 0.5f,
                ),
            )
            drawRect(
                Brush.radialGradient(
                    colors = listOf(KuraColors.Accent.copy(alpha = 0.36f), Color.Transparent),
                    center = Offset(size.width * 0.18f, size.height * 0.74f),
                    radius = size.width * 0.46f,
                ),
            )
        },
    ) {
        Text(
            text = Format.posterNumText(item.number, item.key),
            color = KuraColors.Text.copy(alpha = 0.08f),
            fontSize = 80.sp,
            lineHeight = 82.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = KuraColors.Sans,
            maxLines = 1,
            modifier = Modifier
                .align(Alignment.TopStart)
                .padding(start = 20.dp, top = maxHeight * 0.4f),
        )
        Text(
            text = Format.posterTitle(item.title, item.number, item.key),
            color = KuraColors.Text,
            fontSize = 20.sp,
            lineHeight = 23.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .align(Alignment.TopStart)
                .fillMaxWidth(0.6f)
                .padding(start = 22.dp, top = maxHeight * 0.3f),
        )
    }
}
