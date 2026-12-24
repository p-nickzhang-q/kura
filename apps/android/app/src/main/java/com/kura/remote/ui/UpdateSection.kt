package com.kura.remote.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kura.remote.logic.UpdateAsset
import com.kura.remote.logic.UpdateCheckResult
import com.kura.remote.logic.UpdateDownloadSource
import com.kura.remote.logic.UpdateUrls
import com.kura.remote.state.UpdateState

/**
 * 设置页「版本更新」区 (纯文本展示, 不加载 HTML/远程脚本):
 * - 手动检查 GitHub Releases 最新正式版
 * - 新版本可选 GitHub 官方 / 国内公益加速节点下载, 交给系统浏览器/下载器
 * - 失败时给出原因与 Releases 页面兜底入口
 */
@Composable
fun UpdateSection(
    controller: UpdateState,
    currentVersionName: String,
    currentVersionCode: Int,
    onOpenUrl: (String) -> Unit,
    openError: String?,
    onClearOpenError: () -> Unit,
) {
    val state = controller.state
    var selectedSource by remember(state.result) {
        mutableStateOf(UpdateDownloadSource.GITHUB_OFFICIAL)
    }

    Column(Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    text = "版本更新",
                    color = KuraColors.Text,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = KuraColors.Sans,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    text = "当前版本 v$currentVersionName（versionCode $currentVersionCode）",
                    color = KuraColors.Muted,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    fontFamily = KuraColors.Sans,
                )
            }
        }
        Spacer(Modifier.height(12.dp))

        KuraButton(
            text = if (state.checking) "正在检查…" else "检查更新",
            onClick = {
                onClearOpenError()
                controller.check()
            },
            icon = KuraIconKind.Refresh,
            enabled = !state.checking,
            modifier = Modifier.fillMaxWidth(),
            height = 48.dp,
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = "手动检查 GitHub Releases 最新正式版；直连失败时经国内公益节点转发同一只读请求。请求不携带 token、设备标识或媒体库信息。",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            fontFamily = KuraColors.Sans,
        )

        if (state.checking) {
            Spacer(Modifier.height(12.dp))
            Text(
                text = "正在检查更新…",
                color = KuraColors.Accent,
                fontSize = 13.sp,
                lineHeight = 20.sp,
                fontFamily = KuraColors.Sans,
            )
        }

        val error = state.error
        if (error != null) {
            Spacer(Modifier.height(12.dp))
            UpdateNoticeCard(
                tone = KuraColors.Warm,
                title = "无法检查更新",
                message = error.message,
            )
            Spacer(Modifier.height(12.dp))
            KuraButton(
                text = "打开 Releases 页面",
                onClick = {
                    onClearOpenError()
                    onOpenUrl(UpdateUrls.RELEASES_URL)
                },
                icon = KuraIconKind.External,
                primary = false,
                modifier = Modifier.fillMaxWidth(),
                height = 48.dp,
            )
        }

        when (val result = state.result) {
            is UpdateCheckResult.Available -> {
                Spacer(Modifier.height(16.dp))
                AvailableUpdateCard(
                    result = result,
                    currentVersionName = currentVersionName,
                    currentVersionCode = currentVersionCode,
                    selectedSource = selectedSource,
                    onSelectSource = { selectedSource = it },
                    onDownload = { asset ->
                        val url = UpdateUrls.buildDownloadUrl(asset.downloadUrl, selectedSource)
                        if (url == null) {
                            onOpenUrl("")
                        } else {
                            onClearOpenError()
                            onOpenUrl(url)
                        }
                    },
                    onOpenReleases = {
                        onClearOpenError()
                        onOpenUrl(result.releaseUrl)
                    },
                )
            }
            is UpdateCheckResult.UpToDate -> {
                Spacer(Modifier.height(16.dp))
                UpdateNoticeCard(
                    tone = KuraColors.Ok,
                    title = "当前已是最新正式版",
                    message = buildString {
                        append("当前 v${result.currentVersion}")
                        append(" · 最新 v${result.latestVersion}")
                        if (!result.releaseDate.isNullOrEmpty()) append(" · ${result.releaseDate} 发布")
                    },
                )
                Spacer(Modifier.height(12.dp))
                KuraButton(
                    text = "打开 Releases 页面",
                    onClick = {
                        onClearOpenError()
                        onOpenUrl(UpdateUrls.RELEASES_URL)
                    },
                    icon = KuraIconKind.External,
                    primary = false,
                    modifier = Modifier.fillMaxWidth(),
                    height = 48.dp,
                )
            }
            else -> Unit
        }

        if (openError != null) {
            Spacer(Modifier.height(12.dp))
            UpdateNoticeCard(
                tone = KuraColors.Danger,
                title = "无法打开下载链接",
                message = openError,
            )
        }

        Spacer(Modifier.height(16.dp))
        Text(
            text = "下载与安装由系统浏览器/下载器和系统安装器完成；Kura 不申请安装未知应用权限，不在应用内安装。更新检查不会修改服务器配置、媒体库或播放记录。",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            fontFamily = KuraColors.Sans,
        )
    }
}

@Composable
private fun AvailableUpdateCard(
    result: UpdateCheckResult.Available,
    currentVersionName: String,
    currentVersionCode: Int,
    selectedSource: UpdateDownloadSource,
    onSelectSource: (UpdateDownloadSource) -> Unit,
    onDownload: (UpdateAsset) -> Unit,
    onOpenReleases: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(KuraColors.Surface)
            .border(1.dp, KuraColors.Line, RoundedCornerShape(16.dp))
            .padding(16.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "发现新版本 v${result.latestVersion}",
                color = KuraColors.Ok,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = KuraColors.Sans,
            )
            Spacer(Modifier.width(8.dp))
            KuraPill(
                text = "正式版",
                textColor = KuraColors.Ok,
                border = KuraColors.Ok.copy(alpha = 0.4f),
                background = KuraColors.Ok.copy(alpha = 0.12f),
                fontSize = 11,
                minHeight = 24.dp,
            )
        }
        Spacer(Modifier.height(8.dp))
        Text(
            text = "当前 v$currentVersionName（$currentVersionCode） → 最新 v${result.latestVersion}" +
                (result.latestVersionCode?.let { "（$it）" } ?: ""),
            color = KuraColors.Muted,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            fontFamily = KuraColors.Sans,
        )
        if (result.releaseDate.isNotEmpty()) {
            Spacer(Modifier.height(4.dp))
            Text(
                text = "发布日期：${result.releaseDate}",
                color = KuraColors.Faint,
                fontSize = 12.sp,
                fontFamily = KuraColors.Sans,
            )
        }

        Spacer(Modifier.height(12.dp))
        Text(
            text = "更新说明",
            color = KuraColors.Text,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            fontFamily = KuraColors.Sans,
        )
        Spacer(Modifier.height(4.dp))
        Text(
            text = result.releaseNotes.ifBlank { "暂无更新说明，可打开 GitHub Releases 查看完整说明。" },
            color = KuraColors.Muted,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            fontFamily = KuraColors.Sans,
            maxLines = 12,
            overflow = TextOverflow.Ellipsis,
        )

        Spacer(Modifier.height(16.dp))
        val asset = result.asset
        if (asset == null) {
            UpdateNoticeCard(
                tone = KuraColors.Warm,
                title = "没有可下载的 Android 安装包",
                message = result.assetMissingMessage ?: "该 Release 未提供匹配本机架构的 Android APK，请前往 Releases 页面查看。",
            )
            Spacer(Modifier.height(12.dp))
            KuraButton(
                text = "打开 Releases 页面",
                onClick = onOpenReleases,
                icon = KuraIconKind.External,
                primary = false,
                modifier = Modifier.fillMaxWidth(),
                height = 48.dp,
            )
            return
        }

        Text(
            text = "选择下载方式",
            color = KuraColors.Text,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            fontFamily = KuraColors.Sans,
        )
        Spacer(Modifier.height(8.dp))
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            DownloadSourceRow(
                title = "GitHub 官方直链",
                subtitle = "从 GitHub Release 下载公开 APK",
                selected = selectedSource == UpdateDownloadSource.GITHUB_OFFICIAL,
                onClick = { onSelectSource(UpdateDownloadSource.GITHUB_OFFICIAL) },
            )
            DownloadSourceRow(
                title = "国内公益加速 · gh-proxy.com",
                subtitle = "第三方公益节点转发同一公开 APK",
                selected = selectedSource == UpdateDownloadSource.GH_PROXY,
                onClick = { onSelectSource(UpdateDownloadSource.GH_PROXY) },
            )
            DownloadSourceRow(
                title = "国内公益加速 · ghfast.top（备用）",
                subtitle = "备用第三方公益节点，可能限速或失效",
                selected = selectedSource == UpdateDownloadSource.GHFAST,
                onClick = { onSelectSource(UpdateDownloadSource.GHFAST) },
            )
        }
        Spacer(Modifier.height(8.dp))
        Text(
            text = "第三方公益节点只转发 GitHub 公开安装包，不接触媒体库、播放记录、服务器设置与 token；节点可能限速或失效，失败时请改用 GitHub 官方直链或打开 Releases 页面。安装包下载后由系统校验签名并安装。",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            fontFamily = KuraColors.Sans,
        )
        Spacer(Modifier.height(12.dp))
        KuraButton(
            text = "用浏览器下载 APK",
            onClick = { onDownload(asset) },
            icon = KuraIconKind.External,
            modifier = Modifier.fillMaxWidth(),
            height = 48.dp,
        )
        Spacer(Modifier.height(8.dp))
        KuraButton(
            text = "打开 Releases 页面",
            onClick = onOpenReleases,
            icon = KuraIconKind.External,
            primary = false,
            modifier = Modifier.fillMaxWidth(),
            height = 48.dp,
        )
    }
}

@Composable
private fun DownloadSourceRow(
    title: String,
    subtitle: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clip(shape)
            .background(if (selected) KuraColors.Accent.copy(alpha = 0.12f) else KuraColors.Surface2)
            .border(
                1.dp,
                if (selected) KuraColors.Accent.copy(alpha = 0.55f) else KuraColors.Line,
                shape,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(18.dp)
                .clip(CircleShape)
                .border(
                    1.5.dp,
                    if (selected) KuraColors.Accent else KuraColors.Faint,
                    CircleShape,
                ),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) {
                Box(
                    Modifier
                        .size(9.dp)
                        .clip(CircleShape)
                        .background(KuraColors.Accent),
                )
            }
        }
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(
                text = title,
                color = KuraColors.Text,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                fontFamily = KuraColors.Sans,
            )
            Spacer(Modifier.height(4.dp))
            Text(
                text = subtitle,
                color = KuraColors.Faint,
                fontSize = 12.sp,
                lineHeight = 16.sp,
                fontFamily = KuraColors.Sans,
            )
        }
    }
}

@Composable
private fun UpdateNoticeCard(
    tone: androidx.compose.ui.graphics.Color,
    title: String,
    message: String,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(tone.copy(alpha = 0.06f))
            .border(1.dp, tone.copy(alpha = 0.34f), RoundedCornerShape(12.dp))
            .padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        Text(
            text = title,
            color = tone,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
        )
        Spacer(Modifier.height(4.dp))
        Text(
            text = message,
            color = tone,
            fontSize = 13.sp,
            lineHeight = 20.sp,
            fontFamily = KuraColors.Sans,
        )
    }
}
