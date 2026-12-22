package com.kura.remote.ui

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.core.net.toUri
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kura.remote.AppState
import com.kura.remote.BuildConfig
import com.kura.remote.data.KuraApi
import com.kura.remote.logic.ConfigParseResult
import com.kura.remote.logic.CurrentVersion
import com.kura.remote.logic.ServerConfigParser
import com.kura.remote.logic.UpdateUrls
import com.kura.remote.logic.hostOf
import com.kura.remote.state.UpdateState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 服务器设置: 首次启动无配置时全屏显示; 之后可从媒体库顶栏打开修改。
 * 校验请求走 /api/facets?limit=1; 成功才保存到 SharedPreferences 并重建媒体库。
 * 错误消息只包含「连接失败 / token 错误 404 / 非 Kura 响应」等分类, 不包含 token。
 */
@Composable
fun SettingsScreen(app: AppState, onDone: () -> Unit) {
    val initial = app.config
    var fullLink by remember { mutableStateOf("") }
    var baseInput by remember { mutableStateOf(initial?.baseUrl ?: "") }
    var tokenInput by remember { mutableStateOf(initial?.token ?: "") }
    var showToken by remember { mutableStateOf(false) }
    var connecting by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var openUpdateError by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val updateState = remember {
        UpdateState(
            service = com.kura.remote.data.UpdateChecker(),
            current = CurrentVersion(
                versionName = BuildConfig.VERSION_NAME,
                versionCode = BuildConfig.VERSION_CODE,
                abis = Build.SUPPORTED_ABIS.toList(),
            ),
            scope = scope,
        )
    }

    // 离开设置页 / Activity 销毁时取消更新检查, 不留下悬挂请求。
    DisposableEffect(updateState) {
        onDispose { updateState.dispose() }
    }

    fun openExternalUpdateUrl(url: String) {
        if (url.isEmpty() || !UpdateUrls.isAllowedExternalUrl(url)) {
            openUpdateError = "链接未通过安全校验，已取消打开；请前往 GitHub Releases 页面手动下载。"
            return
        }
        try {
            val intent = Intent(Intent.ACTION_VIEW, url.toUri()).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            context.startActivity(intent)
            openUpdateError = null
        } catch (_: ActivityNotFoundException) {
            openUpdateError = "未找到可用的浏览器，请前往 GitHub Releases 页面手动下载。"
        } catch (_: Exception) {
            openUpdateError = "无法打开浏览器，请前往 GitHub Releases 页面手动下载。"
        }
    }

    fun leaveSettings() {
        updateState.dispose()
        onDone()
    }

    BackHandler(enabled = initial != null) {
        if (!connecting) leaveSettings()
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(KuraColors.Bg)
            .statusBarsPadding()
            .imePadding()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp),
    ) {
        if (initial != null) {
            Spacer(Modifier.height(4.dp))
            Row(
                modifier = Modifier.fillMaxWidth().height(52.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                KuraIconButton(
                    icon = KuraIconKind.Back,
                    onClick = { if (!connecting) leaveSettings() },
                    label = "返回",
                )
                Spacer(Modifier.width(12.dp))
                Text(
                    text = "服务器设置",
                    color = KuraColors.Text,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = KuraColors.Sans,
                )
            }
        } else {
            Spacer(Modifier.height(28.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                BrandMark(48.dp)
                Spacer(Modifier.width(14.dp))
                Column {
                    Text(
                        text = "Kura",
                        color = KuraColors.Text,
                        fontSize = 30.sp,
                        lineHeight = 34.sp,
                        fontWeight = FontWeight.Bold,
                        fontFamily = KuraColors.Sans,
                    )
                    Text(
                        text = "远程播放 · 连接电脑端",
                        color = KuraColors.Muted,
                        fontSize = 14.sp,
                        fontFamily = KuraColors.Sans,
                    )
                }
            }
            Spacer(Modifier.height(24.dp))
            Text(
                text = "在电脑端 Kura 设置里打开「手机播放（局域网）」，复制完整播放地址粘贴到下面。手机与电脑需在同一 Wi-Fi。",
                color = KuraColors.Muted,
                fontSize = 14.sp,
                lineHeight = 22.sp,
                fontFamily = KuraColors.Sans,
            )
        }

        Spacer(Modifier.height(20.dp))

        if (initial != null) {
            CurrentServerCard(app)
            Spacer(Modifier.height(20.dp))
        }

        FieldLabel(
            text = "粘贴完整播放地址",
            hint = "如 http://192.168.31.243:48620/?token=xxx",
        )
        Spacer(Modifier.height(8.dp))
        KuraTextField(
            value = fullLink,
            onValueChange = {
                fullLink = it
                error = null
            },
            placeholder = "http://192.168.31.243:48620/?token=xxx",
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
        )

        Spacer(Modifier.height(20.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.weight(1f).height(1.dp).background(KuraColors.Line))
            Text(
                text = "或分开填写",
                color = KuraColors.Faint,
                fontSize = 12.sp,
                fontFamily = KuraColors.Sans,
                modifier = Modifier.padding(horizontal = 10.dp),
            )
            Box(Modifier.weight(1f).height(1.dp).background(KuraColors.Line))
        }
        Spacer(Modifier.height(20.dp))

        FieldLabel(text = "服务器地址")
        Spacer(Modifier.height(8.dp))
        KuraTextField(
            value = baseInput,
            onValueChange = {
                baseInput = it
                error = null
            },
            placeholder = "http://192.168.31.243:48620",
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
        )

        Spacer(Modifier.height(16.dp))
        FieldLabel(text = "token")
        Spacer(Modifier.height(8.dp))
        KuraTextField(
            value = tokenInput,
            onValueChange = {
                tokenInput = it
                error = null
            },
            placeholder = "token",
            visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
            trailing = {
                Box(
                    modifier = Modifier
                        .height(44.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { showToken = !showToken }
                        .padding(horizontal = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = if (showToken) "隐藏" else "显示",
                        color = KuraColors.Accent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        fontFamily = KuraColors.Sans,
                    )
                }
            },
        )

        val preview = ServerConfigParser.resolve(fullLink, baseInput, tokenInput)
        Spacer(Modifier.height(14.dp))
        if (preview is ConfigParseResult.Success) {
            Text(
                text = "将连接：${hostOf(preview.config.baseUrl)}",
                color = KuraColors.Faint,
                fontSize = 12.sp,
                fontFamily = KuraColors.Sans,
            )
            Spacer(Modifier.height(8.dp))
        }

        val errorText = error
        if (errorText != null) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(KuraColors.Warm.copy(alpha = 0.06f))
                    .border(1.dp, KuraColors.Warm.copy(alpha = 0.34f), RoundedCornerShape(12.dp))
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                Text(
                    text = errorText,
                    color = KuraColors.Warm,
                    fontSize = 13.sp,
                    lineHeight = 20.sp,
                    fontFamily = KuraColors.Sans,
                )
            }
            Spacer(Modifier.height(16.dp))
        }

        KuraButton(
            text = if (connecting) "连接中…" else "连接",
            onClick = {
                if (connecting) return@KuraButton
                when (val resolved = ServerConfigParser.resolve(fullLink, baseInput, tokenInput)) {
                    is ConfigParseResult.Failure -> {
                        error = resolved.message
                    }
                    is ConfigParseResult.Success -> {
                        val cfg = resolved.config
                        error = null
                        connecting = true
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { KuraApi(cfg).validate() }
                                app.applyConfig(cfg)
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                error = e.message ?: "连接失败"
                            } finally {
                                connecting = false
                            }
                        }
                    }
                }
            },
            enabled = !connecting,
            modifier = Modifier.fillMaxWidth(),
            height = 48.dp,
        )
        Spacer(Modifier.height(12.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            KuraButton(
                text = "清空重填",
                onClick = {
                    fullLink = ""
                    baseInput = ""
                    tokenInput = ""
                    error = null
                },
                primary = false,
                enabled = !connecting,
                modifier = Modifier.weight(1f),
            )
        }
        Spacer(Modifier.height(16.dp))
        Text(
            text = "token 只保存在本机应用私有存储，不会写入日志；连接和播放只访问你填写的局域网地址。",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            fontFamily = KuraColors.Sans,
        )
        Spacer(Modifier.height(24.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(KuraColors.Line))
        Spacer(Modifier.height(20.dp))
        UpdateSection(
            controller = updateState,
            currentVersionName = BuildConfig.VERSION_NAME,
            currentVersionCode = BuildConfig.VERSION_CODE,
            onOpenUrl = { url -> openExternalUpdateUrl(url) },
            openError = openUpdateError,
            onClearOpenError = { openUpdateError = null },
        )
        Spacer(Modifier.height(32.dp))
    }
}

@Composable
private fun CurrentServerCard(app: AppState) {
    val config = app.config ?: return
    val connected = app.library?.connected
    val statusText = when (connected) {
        false -> "连接断开"
        true -> "局域网已连接"
        null -> "连接中…"
    }
    val statusColor = when (connected) {
        false -> KuraColors.Danger
        true -> KuraColors.Ok
        null -> KuraColors.Faint
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(KuraColors.Surface)
            .border(1.dp, KuraColors.Line, RoundedCornerShape(16.dp))
            .padding(16.dp),
    ) {
        Text(
            text = "当前服务器",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            fontFamily = KuraColors.Sans,
        )
        Spacer(Modifier.height(4.dp))
        Text(
            text = hostOf(config.baseUrl),
            color = KuraColors.Text,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            fontFamily = KuraColors.Sans,
        )
        Spacer(Modifier.height(8.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            ConnectionDot(statusColor)
            Spacer(Modifier.width(6.dp))
            Text(
                text = statusText,
                color = KuraColors.Muted,
                fontSize = 12.sp,
                fontFamily = KuraColors.Sans,
            )
        }
    }
}

@Composable
private fun FieldLabel(text: String, hint: String? = null) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            text = text,
            color = KuraColors.Muted,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            fontFamily = KuraColors.Sans,
        )
        if (hint != null) {
            Spacer(Modifier.width(8.dp))
            Text(
                text = hint,
                color = KuraColors.Faint,
                fontSize = 12.sp,
                fontFamily = KuraColors.Sans,
                maxLines = 1,
            )
        }
    }
}
