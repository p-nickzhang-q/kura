@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.kura.remote.ui

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.kura.remote.AppState
import com.kura.remote.data.ItemDetail
import com.kura.remote.data.MediaFile
import com.kura.remote.logic.Format
import com.kura.remote.logic.HlsAvailability
import com.kura.remote.logic.PlaybackLogic
import com.kura.remote.logic.PlaybackPreference
import com.kura.remote.logic.PlaybackSourceLogic
import com.kura.remote.logic.ProgressiveAvailability
import com.kura.remote.logic.SourceDecision
import com.kura.remote.logic.SourcePath
import com.kura.remote.logic.authUrl
import com.kura.remote.player.PlayerController
import com.kura.remote.state.DetailState

@Composable
fun DetailScreen(app: AppState, detail: DetailState, onBack: () -> Unit) {
    val context = LocalContext.current
    val activity = remember(context) { context.findActivity() }
    val controller = remember(detail.key) { PlayerController(context, activity, app, detail) }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, controller) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_STOP -> controller.onHostStop()
                Lifecycle.Event.ON_START -> controller.onHostStart()
                else -> {}
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            controller.onHostDispose()
        }
    }

    val goBack: () -> Unit = {
        if (controller.fullscreen) {
            controller.exitFullscreen()
        } else {
            controller.flushBeforeLeave()
            onBack()
        }
    }
    BackHandler {
        goBack()
    }

    val item = detail.item
    val error = detail.error
    Box(Modifier.fillMaxSize().background(KuraColors.Bg)) {
        when {
            item != null -> DetailContent(
                app = app,
                detail = detail,
                item = item,
                controller = controller,
                onBack = goBack,
            )
            error != null -> DetailLoadError(
                message = error,
                crumb = detail.key,
                onBack = goBack,
                onRetry = { detail.load() },
            )
            else -> DetailLoading(
                crumb = detail.key,
                onBack = goBack,
            )
        }
    }
}

@Composable
private fun DetailContent(
    app: AppState,
    detail: DetailState,
    item: ItemDetail,
    controller: PlayerController,
    onBack: () -> Unit,
) {
    val fullscreen = controller.fullscreen
    val scrollState = rememberScrollState()
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(KuraColors.Bg)
            .then(if (fullscreen) Modifier else Modifier.verticalScroll(scrollState)),
    ) {
        if (!fullscreen) {
            DetailTopBar(
                crumb = item.number.ifEmpty { detail.key },
                onBack = onBack,
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (fullscreen) Modifier.weight(1f) else Modifier.aspectRatio(16f / 9f))
                .background(Color.Black),
        ) {
            PlayerStage(
                controller = controller,
                item = item,
                modifier = Modifier.fillMaxSize(),
                fullscreen = fullscreen,
            )
        }
        if (!fullscreen) {
            DetailBody(
                app = app,
                detail = detail,
                item = item,
                controller = controller,
            )
        }
    }
}

@Composable
private fun DetailTopBar(crumb: String, onBack: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .height(44.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(Color(0x0DF4F6FA))
                .border(1.dp, KuraColors.Line, RoundedCornerShape(12.dp))
                .clickable(onClick = onBack)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            KuraIcon(KuraIconKind.Back, 18.dp, KuraColors.Text)
            Spacer(Modifier.width(6.dp))
            Text(
                text = "返回媒体库",
                color = KuraColors.Text,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
                maxLines = 1,
            )
        }
        Spacer(Modifier.width(12.dp))
        Text(
            text = crumb,
            color = KuraColors.Faint,
            fontSize = 12.sp,
            letterSpacing = 0.5.sp,
            fontFamily = KuraColors.Sans,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.End,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun DetailBody(
    app: AppState,
    detail: DetailState,
    item: ItemDetail,
    controller: PlayerController,
) {
    val context = LocalContext.current
    val config = app.config
    val files = detail.files

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .padding(start = 16.dp, end = 16.dp, top = 20.dp, bottom = 40.dp),
    ) {
        // eyebrow: 破解胶囊 + 类型/年份/时长
        val eyebrowBits = mutableListOf<String>()
        val itemType = Format.itemTypeLabel(item.contentTypeLabel, item.contentType, item.domainLabel)
        if (itemType.isNotEmpty()) eyebrowBits += itemType
        val year = Format.parseDateYear(item.releaseDate)
        if (year.isNotEmpty()) eyebrowBits += year
        item.durationMin?.let { if (it > 0) eyebrowBits += "$it 分钟" }
        if (item.cracked || eyebrowBits.isNotEmpty()) {
            FlowRow(
                modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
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
                }
                if (eyebrowBits.isNotEmpty()) {
                    Text(
                        text = eyebrowBits.joinToString(" · "),
                        color = KuraColors.Warm,
                        fontSize = 12.sp,
                        letterSpacing = 0.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = KuraColors.Sans,
                    )
                }
            }
        }

        Text(
            text = Format.posterTitle(item.title, item.number, item.key),
            color = KuraColors.Text,
            fontSize = 24.sp,
            lineHeight = 29.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
        )

        val codeBits = mutableListOf<String>()
        if (item.number.isNotEmpty()) codeBits += item.number
        if (item.studio.isNotEmpty()) codeBits += item.studio
        if (codeBits.isNotEmpty()) {
            Spacer(Modifier.height(6.dp))
            Text(
                text = codeBits.joinToString(" · "),
                color = KuraColors.Muted,
                fontSize = 14.sp,
                fontFamily = KuraColors.Sans,
            )
        }

        if (item.plot.isNotBlank()) {
            Spacer(Modifier.height(12.dp))
            Text(
                text = item.plot,
                color = KuraColors.Muted,
                fontSize = 14.sp,
                lineHeight = 24.sp,
                fontFamily = KuraColors.Sans,
            )
        }

        // 播放动作按钮 (与网页版同口径: 有 resume 用继续播放 + 从头播放; 已看重新播放; 否则从头播放)
        if (files.isNotEmpty()) {
            Spacer(Modifier.height(16.dp))
            val resumeInfo = item.resume
            val resumeFile = resumeInfo?.let { r -> files.firstOrNull { it.id == r.fileId } }
            val effectiveResume = if (resumeFile != null) resumeInfo else null
            val primaryLabel = PlaybackLogic.mainActionLabel(item.watched, effectiveResume)
            val primaryAction: () -> Unit = {
                if (effectiveResume != null && resumeFile != null) {
                    controller.playFile(resumeFile, effectiveResume.positionSec)
                } else {
                    files.firstOrNull()?.let { controller.playFile(it, 0.0) }
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                KuraButton(
                    text = primaryLabel,
                    onClick = primaryAction,
                    primary = true,
                    icon = KuraIconKind.Play,
                    modifier = Modifier.fillMaxWidth(),
                    height = 48.dp,
                )
                if (effectiveResume != null && resumeFile != null) {
                    KuraButton(
                        text = "从头播放",
                        onClick = { controller.playFile(resumeFile, 0.0) },
                        primary = false,
                        icon = KuraIconKind.Play,
                        modifier = Modifier.fillMaxWidth(),
                        height = 48.dp,
                    )
                }
                KuraButton(
                    text = "复制直链给 VLC / MX",
                    onClick = {
                        val file = files.firstOrNull() ?: return@KuraButton
                        if (config == null) return@KuraButton
                        val url = authUrl(config.baseUrl, config.token, file.url)
                        copyToClipboard(context, url, "已复制直链，可粘贴到 VLC / MX")
                    },
                    primary = false,
                    icon = KuraIconKind.Link,
                    modifier = Modifier.fillMaxWidth(),
                    height = 48.dp,
                )
            }
            Spacer(Modifier.height(24.dp))
        }

        // 元信息 2 列
        val metaRows = mutableListOf<Pair<String, String>>()
        if (item.studio.isNotEmpty()) metaRows += "片商" to item.studio
        if (item.label.isNotEmpty()) metaRows += "厂牌" to item.label
        if (item.series.isNotEmpty()) metaRows += "系列" to item.series
        if (item.directors.isNotEmpty()) metaRows += "导演" to item.directors.joinToString(" / ")
        if (item.actors.isNotEmpty()) metaRows += "演员" to item.actors.joinToString(" / ")
        if (item.tags.isNotEmpty()) metaRows += "标签" to item.tags.joinToString(" / ")
        if (item.releaseDate.isNotEmpty()) metaRows += "发行日期" to item.releaseDate
        item.durationMin?.let { if (it > 0) metaRows += "时长" to "$it 分钟" }
        if (item.titleOriginal.isNotEmpty() && item.titleOriginal != item.title) {
            metaRows += "原名" to item.titleOriginal
        }
        if (metaRows.isNotEmpty()) {
            Box(Modifier.fillMaxWidth().height(1.dp).background(KuraColors.Line))
            Column(
                modifier = Modifier.fillMaxWidth().padding(vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                metaRows.chunked(2).forEach { row ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        row.forEach { (label, value) ->
                            Column(Modifier.weight(1f)) {
                                Text(
                                    text = label,
                                    color = KuraColors.Faint,
                                    fontSize = 12.sp,
                                    fontFamily = KuraColors.Sans,
                                )
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    text = value,
                                    color = KuraColors.Text,
                                    fontSize = 14.sp,
                                    lineHeight = 21.sp,
                                    fontFamily = KuraColors.Sans,
                                )
                            }
                        }
                        if (row.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(KuraColors.Line))
            Spacer(Modifier.height(24.dp))
        }

        // 文件列表
        Row(
            modifier = Modifier.fillMaxWidth().padding(bottom = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "文件",
                color = KuraColors.Text,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
            )
            val totalSize = files.sumOf { it.size }
            Text(
                text = files.size.toString() + " 个文件" +
                    if (totalSize > 0) " · 共 ${Format.formatSize(totalSize)}" else "",
                color = KuraColors.Faint,
                fontSize = 12.sp,
                fontFamily = KuraColors.Sans,
            )
        }

        if (files.isEmpty()) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(16.dp))
                    .background(KuraColors.Surface.copy(alpha = 0.5f))
                    .border(1.dp, KuraColors.LineStrong, RoundedCornerShape(16.dp))
                    .padding(horizontal = 20.dp, vertical = 28.dp),
            ) {
                Text(
                    text = "这个条目还没有登记视频文件。可能盘没插，或还没扫描到。",
                    color = KuraColors.Muted,
                    fontSize = 14.sp,
                    lineHeight = 22.sp,
                    fontFamily = KuraColors.Sans,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                files.forEach { file ->
                    key(file.id) {
                        FileRow(
                            file = file,
                            controller = controller,
                            onPlay = {
                                controller.playFile(file, PlaybackLogic.fileStartSec(file.progress))
                            },
                            onCopy = {
                                if (config != null) {
                                    val url = authUrl(config.baseUrl, config.token, file.url)
                                    copyToClipboard(context, url, "已复制直链，可粘贴到 VLC / MX")
                                }
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FileRow(
    file: MediaFile,
    controller: PlayerController,
    onPlay: () -> Unit,
    onCopy: () -> Unit,
) {
    val shape = RoundedCornerShape(16.dp)
    val progress = file.progress
    val progressText = Format.progressSummaryText(progress)
    val preference = controller.preference
    val decision = controller.previewDecision(file)
    val hls = controller.previewHlsAvailability(file)
    val progressive = controller.previewProgressiveAvailability(file)
    val capabilities = controller.detailCapabilities()
    val directIncompatibility = controller.previewDirectIncompatibility(file)
    val selectedLabel = when (decision) {
        is SourceDecision.Play -> when (preference) {
            PlaybackPreference.AUTO -> "自动 · ${PlaybackSourceLogic.sourceLabel(decision.path)}"
            PlaybackPreference.DIRECT -> "原画直连（强制）"
            PlaybackPreference.TRANSCODE -> if (decision.path == SourcePath.PROGRESSIVE) "流式转码（强制）" else "兼容转码（强制）"
            PlaybackPreference.HLS -> "HLS 分段转码（调试强制）"
        }
        is SourceDecision.Unavailable -> "所选模式不可用"
    }
    val hlsUnavailableText = (hls as? HlsAvailability.Unavailable)?.let {
        PlaybackSourceLogic.hlsUnavailableMessage(it.reasonCode, capabilities)
    }
    val progressiveUnavailableText = (progressive as? ProgressiveAvailability.Unavailable)?.let {
        PlaybackSourceLogic.progressiveUnavailableMessage(it.reasonCode, capabilities)
    }
    val sourceDetail = when (decision) {
        is SourceDecision.Unavailable -> {
            val msg = if (preference == PlaybackPreference.HLS) {
                hlsUnavailableText ?: "电脑端未启用 HLS 分段转码"
            } else {
                progressiveUnavailableText ?: hlsUnavailableText ?: "电脑端未启用流式转码"
            }
            if (preference == PlaybackPreference.HLS) "HLS 调试选项不可用：$msg" else "兼容转码不可用：$msg"
        }
        is SourceDecision.Play -> when (decision.path) {
            SourcePath.DIRECT -> when (preference) {
                PlaybackPreference.DIRECT -> if (directIncompatibility != null) {
                    "强制播放 /video 原文件，不自动切换；设备可能无法解码：$directIncompatibility。"
                } else {
                    "强制播放 /video 原文件，不自动切换；设备解码失败时直接报错。"
                }
                else -> buildString {
                    append("按本机解码能力自动选择原画直连（兼容原画优先）；解码/解析失败且可转码时自动切流式转码（旧端回退 HLS 分段）。")
                    if (progressiveUnavailableText != null) append("流式转码当前不可用：").append(progressiveUnavailableText).append("。")
                    else if (hlsUnavailableText != null) append("HLS 分段当前不可用：").append(hlsUnavailableText).append("。")
                }
            }
            SourcePath.PROGRESSIVE -> when (preference) {
                PlaybackPreference.TRANSCODE ->
                    "强制服务端转码：优先流式转码 /transcode（fMP4 连续流，边转边播，H.264/AAC）；旧端不支持时回退 HLS 分段；不自动切原画。"
                else ->
                    "按设备解码能力自动选择流式转码（fMP4 连续流，边转边播，H.264/AAC）；失败会自动回退 HLS 分段/原画直连，每条路径每会话最多试一次。"
            }
            SourcePath.HLS -> when (preference) {
                PlaybackPreference.HLS ->
                    "DEBUG 测试：强制 HLS 2s（/hls，2 秒分段 H.264/AAC），不自动切换；用于真机对比缓冲内/远距 seek 与缓冲。"
                PlaybackPreference.TRANSCODE ->
                    if (hls is HlsAvailability.LegacyUnknown) {
                        "强制兼容转码（HLS 分段），不自动切换；旧版电脑端未声明 HLS 能力，将尝试并在失败时显示原因。"
                    } else {
                        "强制兼容转码（HLS 分段，2 秒分段 H.264/AAC），不自动切换；失败时直接报错。"
                    }
                else ->
                    "按设备解码能力自动选择 HLS 分段转码（2 秒分段 H.264/AAC）；失败会自动回原画直连，每条路径每会话最多试一次。"
            }
        }
    }
    val metaBits = mutableListOf<String>()
    val ext = Format.fileExtension(file.name)
    if (ext.isNotEmpty()) metaBits += ext.uppercase()
    metaBits += Format.formatSize(file.size)
    file.season?.let { metaBits += "S${Format.pad2(it)}" }
    file.episode?.let { metaBits += "E${Format.pad2(it)}" }
    metaBits += selectedLabel

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(KuraColors.Surface)
            .border(1.dp, KuraColors.Line, shape)
            .padding(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                modifier = Modifier
                    .size(40.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(KuraColors.Accent.copy(alpha = 0.14f)),
                contentAlignment = Alignment.Center,
            ) {
                KuraIcon(KuraIconKind.Film, 20.dp, KuraColors.Accent)
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = file.name,
                    color = KuraColors.Text,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    fontFamily = KuraColors.Sans,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(2.dp))
                Text(
                    text = metaBits.joinToString(" · "),
                    color = KuraColors.Faint,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    fontFamily = KuraColors.Sans,
                )
                if (progressText.isNotEmpty()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = progressText,
                        color = if (progress?.finished == true) KuraColors.Ok else KuraColors.Muted,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                        fontFamily = KuraColors.Sans,
                    )
                }
                Spacer(Modifier.height(4.dp))
                Text(
                    text = sourceDetail,
                    color = if (decision is SourceDecision.Unavailable) KuraColors.Warm else KuraColors.Faint,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    fontFamily = KuraColors.Sans,
                )
            }
        }
        Spacer(Modifier.height(12.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            KuraButton(
                text = PlaybackLogic.fileRowButtonLabel(progress),
                onClick = onPlay,
                primary = true,
                icon = KuraIconKind.Play,
                modifier = Modifier.weight(1f),
                height = 44.dp,
            )
            KuraButton(
                text = "复制直链",
                onClick = onCopy,
                primary = false,
                icon = KuraIconKind.Link,
                modifier = Modifier.weight(1f),
                height = 44.dp,
            )
        }
    }
}

@Composable
private fun DetailLoading(crumb: String, onBack: () -> Unit) {
    Column(Modifier.fillMaxSize().background(KuraColors.Bg)) {
        DetailTopBar(crumb = crumb, onBack = onBack)
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(
                text = "加载中…",
                color = KuraColors.Faint,
                fontSize = 14.sp,
                fontFamily = KuraColors.Sans,
            )
        }
    }
}

@Composable
private fun DetailLoadError(
    message: String,
    crumb: String,
    onBack: () -> Unit,
    onRetry: () -> Unit,
) {
    Column(Modifier.fillMaxSize().background(KuraColors.Bg)) {
        DetailTopBar(crumb = crumb, onBack = onBack)
        Column(
            modifier = Modifier.fillMaxSize().padding(horizontal = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(
                text = "加载失败",
                color = KuraColors.Text,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
            )
            Spacer(Modifier.height(8.dp))
            Text(
                text = "$message。检查电脑端 Kura 是否还开着。",
                color = KuraColors.Muted,
                fontSize = 14.sp,
                lineHeight = 22.sp,
                fontFamily = KuraColors.Sans,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(16.dp))
            KuraButton(text = "重试", onClick = onRetry, primary = false)
        }
    }
}

private fun copyToClipboard(context: Context, text: String, toast: String) {
    try {
        val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        manager?.setPrimaryClip(ClipData.newPlainText("Kura 播放直链", text))
        Toast.makeText(context, toast, Toast.LENGTH_SHORT).show()
    } catch (_: Exception) {
        Toast.makeText(context, "复制失败", Toast.LENGTH_SHORT).show()
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
