package com.kura.remote

import androidx.activity.ComponentActivity
import android.annotation.SuppressLint
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.kura.remote.logic.WebPlayerLogic
import com.kura.remote.logic.WebPlayerMode
import com.kura.remote.logic.authUrl
import com.kura.remote.player.KuraPerf
import com.kura.remote.player.PlayerController
import com.kura.remote.state.DetailState
import com.kura.remote.ui.KuraButton
import com.kura.remote.ui.KuraColors
import com.kura.remote.ui.KuraTheme
import com.kura.remote.ui.PlayerStage
import java.io.ByteArrayInputStream
import java.util.Locale

/**
 * 全屏 WebView 播放页 (ADR 0025)：加载电脑端现有网页播放器的 embed 模式
 * (MSE + /transcode fMP4, 与网页端同引擎)。旧版电脑端没有 embed 能力时回退现有普通网页 #item=key；
 * 页面加载失败/JS 桥超时/用户选择时降级到现有原生 ExoPlayer (PlayerStage/PlayerController)。
 *
 * 安全边界：
 * - 只加载当前配置的 baseUrl 同源页面，外链/异常跳转拦截并提示；
 * - 禁 file/content 访问、禁缩放、禁混合内容、禁窗口弹出；
 * - JS 桥 KuraAndroid 只暴露 exit/ready/setOrientation/event/error，参数全部白名单/数值校验；
 * - 不在 logcat/错误文案/Intent 额外字段中输出 token 或完整 URL。
 */
class WebPlayerActivity : ComponentActivity() {
    private enum class Phase { WEB, NATIVE }

    private val handler = Handler(Looper.getMainLooper())
    private var webView: WebView? = null

    private var itemKey: String = ""
    private var fileId: Int = 0
    private var startSec: Double = 0.0
    private var mode: WebPlayerMode = WebPlayerMode.LEGACY_PAGE
    private var phase by mutableStateOf(Phase.WEB)
    private var fallbackMessage by mutableStateOf<String?>(null)
    private var fallbackReason: String? = null
    private var embedReady = false
    private var leaving = false
    private var landscapeForced = false

    private val readyTimeoutRunnable = Runnable {
        if (mode == WebPlayerMode.EMBED && !embedReady && fallbackMessage == null && !leaving && phase == Phase.WEB) {
            KuraPerf.log("WEB_READY_TIMEOUT")
            showFallback("timeout", WebPlayerLogic.loadErrorMessage("timeout"))
        }
    }

    private val appState: AppState
        get() = (application as KuraApp).state

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
        )
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        hideSystemBars()
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                handleBack()
            }
        })

        itemKey = intent.getStringExtra(EXTRA_KEY)?.trim().orEmpty()
        fileId = intent.getIntExtra(EXTRA_FILE_ID, 0)
        startSec = intent.getDoubleExtra(EXTRA_START_SEC, 0.0).takeIf { it.isFinite() && it >= 0.0 } ?: 0.0
        mode = if (intent.getBooleanExtra(EXTRA_EMBED_CAPABLE, false)) {
            WebPlayerMode.EMBED
        } else {
            WebPlayerMode.LEGACY_PAGE
        }

        val cfg = appState.config
        if (cfg == null) {
            showFallback("config", "尚未配置服务器地址，请返回设置")
        } else if (itemKey.isEmpty()) {
            showFallback("params", "缺少条目参数，请返回详情重试")
        } else {
            try {
                webView = createWebView(cfg.baseUrl)
                loadPlaybackPage()
            } catch (_: Exception) {
                webView = null
                showFallback("webview", WebPlayerLogic.loadErrorMessage("webview"))
            }
        }

        setContent {
            KuraTheme {
                Box(Modifier.fillMaxSize().background(KuraColors.Bg)) {
                    if (phase == Phase.WEB) {
                        val wv = webView
                        if (wv != null) {
                            AndroidView(factory = { wv }, modifier = Modifier.fillMaxSize())
                        }
                        if (fallbackMessage == null && wv != null) {
                            LegacyOverlay(
                                showLegacyControls = mode == WebPlayerMode.LEGACY_PAGE,
                                onBack = { leaveAndFinish() },
                                onNative = { switchToNative() },
                            )
                        }
                        val msg = fallbackMessage
                        if (msg != null) {
                            FallbackPanel(
                                message = msg,
                                canOpenExternal = fileId > 0,
                                onRetry = { retryLoad() },
                                onNative = { switchToNative() },
                                onExternal = { openExternally() },
                                onBack = { leaveAndFinish() },
                            )
                        }
                    } else {
                        NativePlaybackHost(
                            app = appState,
                            key = itemKey,
                            targetFileId = fileId,
                            startSec = startSec,
                            onClose = { leaveAndFinish() },
                        )
                    }
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(allowedBaseUrl: String): WebView {
        val wv = WebView(this)
        wv.setBackgroundColor(AndroidColor.parseColor("#090B0F"))
        wv.layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        wv.isVerticalScrollBarEnabled = false
        wv.isHorizontalScrollBarEnabled = false
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            useWideViewPort = true
            loadWithOverviewMode = false
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = userAgentString + " KuraAndroidWebView"
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                // 不把页面 console 文本/URL/token 写入 logcat；性能事件只走白名单桥。
                return true
            }
        }
        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val target = request?.url?.toString() ?: return true
                if (WebPlayerLogic.isSameOrigin(target, allowedBaseUrl)) return false
                KuraPerf.log("WEB_NAV_BLOCKED")
                Toast.makeText(
                    this@WebPlayerActivity,
                    WebPlayerLogic.loadErrorMessage("blocked"),
                    Toast.LENGTH_SHORT,
                ).show()
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                KuraPerf.log("WEB_PAGE_START")
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                KuraPerf.log("WEB_PAGE_FINISH")
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?,
            ) {
                if (request?.isForMainFrame != true) return
                KuraPerf.log("WEB_LOAD_ERROR", "code=${error?.errorCode ?: 0}")
                showFallback("network", WebPlayerLogic.loadErrorMessage("network"))
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?,
            ) {
                if (request?.isForMainFrame != true) return
                val code = errorResponse?.statusCode ?: 0
                if (code < 400) return
                KuraPerf.log("WEB_HTTP_ERROR", "status=$code")
                showFallback("http", WebPlayerLogic.loadErrorMessageForHttp(code))
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse? {
                val target = request?.url?.toString() ?: return null
                if (target.startsWith("http://", true) || target.startsWith("https://", true)) {
                    if (!WebPlayerLogic.isSameOrigin(target, allowedBaseUrl)) {
                        KuraPerf.log("WEB_RESOURCE_BLOCKED")
                        return WebResourceResponse(
                            "text/plain",
                            "utf-8",
                            ByteArrayInputStream(ByteArray(0)),
                        )
                    }
                }
                return null
            }

            override fun onRenderProcessGone(view: WebView?, detail: android.webkit.RenderProcessGoneDetail?): Boolean {
                KuraPerf.log("WEB_RENDER_GONE")
                showFallback("render", WebPlayerLogic.loadErrorMessage("render"))
                return true
            }
        }
        wv.addJavascriptInterface(KuraBridge(wv, allowedBaseUrl), "KuraAndroid")
        return wv
    }

    private fun playbackUrl(): String? {
        val cfg = appState.config ?: return null
        return if (mode == WebPlayerMode.EMBED) {
            WebPlayerLogic.buildEmbedUrl(
                baseUrl = cfg.baseUrl,
                token = cfg.token,
                itemKey = itemKey,
                fileId = fileId.takeIf { it > 0 },
                startSec = startSec,
                autoplay = true,
            )
        } else {
            WebPlayerLogic.buildLegacyUrl(cfg.baseUrl, cfg.token, itemKey)
        }
    }

    private fun loadPlaybackPage() {
        val url = playbackUrl()
        if (url == null) {
            showFallback("params", "播放地址参数不合法，请返回详情重试")
            return
        }
        fallbackMessage = null
        fallbackReason = null
        embedReady = false
        handler.removeCallbacks(readyTimeoutRunnable)
        if (mode == WebPlayerMode.EMBED) {
            handler.postDelayed(readyTimeoutRunnable, WebPlayerLogic.EMBED_READY_TIMEOUT_MS)
        }
        KuraPerf.log("WEB_LOAD", "mode=${mode.name.lowercase(Locale.ROOT)}")
        webView?.loadUrl(url)
    }

    private fun retryLoad() {
        handler.removeCallbacks(readyTimeoutRunnable)
        fallbackMessage = null
        fallbackReason = null
        embedReady = false
        landscapeForced = false
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        KuraPerf.log("WEB_RETRY")
        loadPlaybackPage()
    }

    private fun showFallback(reason: String, message: String) {
        if (leaving) return
        handler.removeCallbacks(readyTimeoutRunnable)
        fallbackReason = reason
        fallbackMessage = message
        KuraPerf.log("WEB_FALLBACK", "reason=$reason")
    }

    private fun onEmbedReady() {
        if (leaving || mode != WebPlayerMode.EMBED) return
        handler.removeCallbacks(readyTimeoutRunnable)
        if (!embedReady) {
            embedReady = true
            KuraPerf.log("WEB_READY")
        }
        if (fallbackReason == "timeout") {
            fallbackReason = null
            fallbackMessage = null
        }
    }

    private fun onBridgeError(code: String) {
        if (leaving) return
        KuraPerf.log("WEB_PAGE_ERROR", "code=$code")
        showFallback(code, WebPlayerLogic.bridgeErrorMessage(code))
    }

    private fun applyOrientation(next: String) {
        if (next == "landscape") {
            landscapeForced = true
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
            landscapeForced = false
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        KuraPerf.log("WEB_ORIENTATION", "mode=$next")
    }

    private fun resetOrientationFromSystemBack(): Boolean {
        if (!landscapeForced) return false
        applyOrientation("portrait")
        webView?.evaluateJavascript(
            "(function(){try{if(window.__kuraEmbedOrientationChanged)window.__kuraEmbedOrientationChanged('portrait');}catch(e){}})();",
            null,
        )
        return true
    }

    private fun handleBack() {
        if (phase == Phase.NATIVE) {
            leaveAndFinish()
            return
        }
        if (fallbackMessage != null) {
            leaveAndFinish()
            return
        }
        if (resetOrientationFromSystemBack()) return
        if (mode == WebPlayerMode.LEGACY_PAGE) {
            val wv = webView
            if (wv != null && wv.canGoBack()) {
                wv.goBack()
                return
            }
        }
        leaveAndFinish()
    }

    private fun switchToNative() {
        if (phase == Phase.NATIVE) return
        handler.removeCallbacks(readyTimeoutRunnable)
        KuraPerf.log("WEB_SWITCH_NATIVE")
        webView?.let { wv ->
            wv.evaluateJavascript(JS_LEAVE_HOST, null)
            wv.onPause()
        }
        fallbackMessage = null
        fallbackReason = null
        phase = Phase.NATIVE
    }

    private fun openExternally() {
        val cfg = appState.config ?: return
        if (fileId <= 0) {
            Toast.makeText(this, "外部打开需要先选择文件", Toast.LENGTH_SHORT).show()
            return
        }
        val url = authUrl(cfg.baseUrl, cfg.token, "/video/$fileId")
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
            Toast.makeText(this, "没有可用的外部播放器", Toast.LENGTH_SHORT).show()
        }
    }

    private fun leaveAndFinish() {
        if (leaving) return
        leaving = true
        handler.removeCallbacks(readyTimeoutRunnable)
        if (phase == Phase.NATIVE) {
            finish()
            return
        }
        val wv = webView
        if (wv == null) {
            finish()
            return
        }
        val callback = ValueCallback<String> {
            handler.post {
                if (!isFinishing && !isDestroyed) finish()
            }
        }
        try {
            wv.evaluateJavascript(JS_LEAVE_HOST, callback)
        } catch (_: Exception) {
            finish()
            return
        }
        handler.postDelayed({
            if (!isFinishing && !isDestroyed) finish()
        }, 350L)
    }

    private fun hideSystemBars() {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    override fun onResume() {
        super.onResume()
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (phase == Phase.WEB) webView?.onResume()
    }

    override fun onPause() {
        super.onPause()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (phase == Phase.WEB) {
            webView?.let { wv ->
                wv.evaluateJavascript(JS_PAUSE_HOST, null)
                wv.onPause()
            }
        }
    }

    override fun onStop() {
        super.onStop()
        if (phase == Phase.WEB) {
            webView?.let { wv ->
                wv.evaluateJavascript(JS_PAUSE_HOST, null)
                wv.onPause()
            }
        }
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        webView?.let { wv ->
            try {
                wv.evaluateJavascript(JS_LEAVE_HOST, null)
                wv.removeJavascriptInterface("KuraAndroid")
                wv.stopLoading()
                wv.destroy()
            } catch (_: Exception) {
            }
        }
        webView = null
        super.onDestroy()
    }

    private inner class KuraBridge(
        private val view: WebView,
        private val allowedBaseUrl: String,
    ) {
        private fun onAllowed(action: () -> Unit) {
            handler.post {
                if (isFinishing || isDestroyed) return@post
                val current = view.url
                if (!WebPlayerLogic.isSameOrigin(current, allowedBaseUrl)) return@post
                action()
            }
        }

        @JavascriptInterface
        fun ready() {
            onAllowed { onEmbedReady() }
        }

        @JavascriptInterface
        fun exit() {
            onAllowed { leaveAndFinish() }
        }

        @JavascriptInterface
        fun setOrientation(mode: String?) {
            val safe = WebPlayerLogic.sanitizeBridgeOrientation(mode) ?: return
            onAllowed { applyOrientation(safe) }
        }

        @JavascriptInterface
        fun event(type: String?, value: Double) {
            val safe = WebPlayerLogic.sanitizeBridgeEvent(type, value) ?: return
            onAllowed {
                KuraPerf.log("WEB_${safe.type.uppercase(Locale.ROOT)}", "pos=${KuraPerf.sec(safe.value)}")
            }
        }

        @JavascriptInterface
        fun error(code: String?) {
            val safe = WebPlayerLogic.sanitizeBridgeError(code) ?: return
            onAllowed { onBridgeError(safe) }
        }
    }

    companion object {
        private const val EXTRA_KEY = "kura.web.key"
        private const val EXTRA_FILE_ID = "kura.web.fileId"
        private const val EXTRA_START_SEC = "kura.web.startSec"
        private const val EXTRA_EMBED_CAPABLE = "kura.web.embedCapable"

        private const val JS_PAUSE_HOST =
            "(function(){try{if(window.__kuraHostPause)window.__kuraHostPause();}catch(e){}})();"
        private const val JS_LEAVE_HOST =
            "(function(){try{if(window.__kuraHostLeave)window.__kuraHostLeave();}catch(e){}})();"

        fun createIntent(
            context: Context,
            key: String,
            fileId: Int,
            startSec: Double,
            embedCapable: Boolean,
        ): Intent = Intent(context, WebPlayerActivity::class.java).apply {
            putExtra(EXTRA_KEY, key)
            putExtra(EXTRA_FILE_ID, fileId)
            putExtra(EXTRA_START_SEC, if (startSec.isFinite() && startSec >= 0.0) startSec else 0.0)
            putExtra(EXTRA_EMBED_CAPABLE, embedCapable)
        }
    }
}

@Composable
private fun LegacyOverlay(
    showLegacyControls: Boolean,
    onBack: () -> Unit,
    onNative: () -> Unit,
) {
    if (!showLegacyControls) return
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .safeDrawingPadding()
            .padding(horizontal = 12.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        KuraButton(text = "返回详情", onClick = onBack, primary = false, height = 44.dp)
        KuraButton(text = "原生播放器", onClick = onNative, primary = false, height = 44.dp)
    }
}

@Composable
private fun FallbackPanel(
    message: String,
    canOpenExternal: Boolean,
    onRetry: () -> Unit,
    onNative: () -> Unit,
    onExternal: () -> Unit,
    onBack: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(KuraColors.Bg)
            .safeDrawingPadding()
            .padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            text = "网页播放器不可用",
            color = KuraColors.Text,
            fontSize = 18.sp,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(10.dp))
        Text(
            text = message,
            color = KuraColors.Muted,
            fontSize = 14.sp,
            lineHeight = 22.sp,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(20.dp))
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            KuraButton(
                text = "重试加载网页播放器",
                onClick = onRetry,
                primary = true,
                modifier = Modifier.fillMaxWidth(),
                height = 48.dp,
            )
            KuraButton(
                text = "改用原生播放器",
                onClick = onNative,
                primary = false,
                modifier = Modifier.fillMaxWidth(),
                height = 48.dp,
            )
            if (canOpenExternal) {
                KuraButton(
                    text = "外部播放器打开直链",
                    onClick = onExternal,
                    primary = false,
                    modifier = Modifier.fillMaxWidth(),
                    height = 48.dp,
                )
            }
            KuraButton(
                text = "返回详情",
                onClick = onBack,
                primary = false,
                modifier = Modifier.fillMaxWidth(),
                height = 48.dp,
            )
        }
        Spacer(Modifier.height(14.dp))
        Text(
            text = "网页播放器与网页端同引擎；旧版电脑端会在页面内退回普通网页手动播放，也可选择原生播放器。",
            color = KuraColors.Faint,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun NativePlaybackHost(
    app: AppState,
    key: String,
    targetFileId: Int,
    startSec: Double,
    onClose: () -> Unit,
) {
    val context = LocalContext.current
    val activity = remember(context) { context.findActivity() }
    val detail = remember(key) { DetailState(app, key).also { it.load() } }
    DisposableEffect(detail) {
        onDispose { detail.dispose() }
    }
    val item = detail.item
    val error = detail.error
    if (item == null) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(KuraColors.Bg)
                .safeDrawingPadding()
                .padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(
                text = if (error != null) "原生播放器加载条目失败" else "正在加载原生播放器…",
                color = KuraColors.Text,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )
            if (error != null) {
                Spacer(Modifier.height(8.dp))
                Text(
                    text = "$error。检查电脑端 Kura 是否还开着。",
                    color = KuraColors.Muted,
                    fontSize = 14.sp,
                    lineHeight = 22.sp,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(16.dp))
                KuraButton(
                    text = "重试",
                    onClick = { detail.load() },
                    primary = true,
                    modifier = Modifier.fillMaxWidth(),
                    height = 48.dp,
                )
            }
            Spacer(Modifier.height(12.dp))
            KuraButton(
                text = "返回详情",
                onClick = onClose,
                primary = false,
                modifier = Modifier.fillMaxWidth(),
                height = 48.dp,
            )
        }
        return
    }
    NativePlayerContent(
        app = app,
        detail = detail,
        activity = activity,
        targetFileId = targetFileId,
        startSec = startSec,
        onClose = onClose,
    )
}

@Composable
private fun NativePlayerContent(
    app: AppState,
    detail: DetailState,
    activity: android.app.Activity?,
    targetFileId: Int,
    startSec: Double,
    onClose: () -> Unit,
) {
    val context = LocalContext.current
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
    var started by remember { mutableStateOf(false) }
    LaunchedEffect(detail.item, detail.files) {
        val item = detail.item ?: return@LaunchedEffect
        if (started) return@LaunchedEffect
        val files = detail.files
        val resume = item.resume
        val target = files.firstOrNull { it.id == targetFileId }
            ?: resume?.let { r -> files.firstOrNull { it.id == r.fileId } }
            ?: files.firstOrNull()
        if (target != null) {
            started = true
            val start = if (targetFileId > 0) startSec else if (resume?.fileId == target.id) resume.positionSec else 0.0
            controller.playFile(target, start)
        }
    }
    BackHandler {
        if (controller.fullscreen) controller.exitFullscreen() else onClose()
    }
    val item = detail.item ?: return
    Box(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Color.Black)) {
        PlayerStage(
            controller = controller,
            item = item,
            modifier = Modifier.fillMaxSize(),
            fullscreen = controller.fullscreen,
            onExit = onClose,
        )
    }
}

private tailrec fun Context.findActivity(): android.app.Activity? = when (this) {
    is android.app.Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
