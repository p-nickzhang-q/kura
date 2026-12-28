package com.kura.remote.player

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.kura.remote.AppState
import com.kura.remote.data.KuraApi
import com.kura.remote.data.MediaFile
import com.kura.remote.data.PlaybackProgress
import com.kura.remote.data.ServerCapabilities
import com.kura.remote.data.ServerConfig
import com.kura.remote.data.ServerPlaybackInfo
import com.kura.remote.logic.DiagnosticsRow
import com.kura.remote.logic.FailureKind
import com.kura.remote.logic.HlsAvailability
import com.kura.remote.logic.HlsAvailabilityCache
import com.kura.remote.logic.PlaybackDiagnostics
import com.kura.remote.logic.PlaybackDiagnosticsInput
import com.kura.remote.logic.PlaybackFailure
import com.kura.remote.logic.PlaybackLogic
import com.kura.remote.logic.PlaybackPreference
import com.kura.remote.logic.PlaybackSourceLogic
import com.kura.remote.logic.QualityOption
import com.kura.remote.logic.SourceDecision
import com.kura.remote.logic.SourcePath
import com.kura.remote.logic.VlcCachePolicy
import com.kura.remote.logic.VlcPlaybackPolicy
import com.kura.remote.logic.authUrl
import com.kura.remote.player.cache.UpstreamSource
import com.kura.remote.player.cache.VlcCacheProxy
import com.kura.remote.state.DetailState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.videolan.libvlc.LibVLC
import org.videolan.libvlc.Media
import org.videolan.libvlc.MediaPlayer
import org.videolan.libvlc.util.VLCUtil
import org.videolan.libvlc.util.VLCVideoLayout
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

data class SeekHudState(
    val target: Double,
    val startAbs: Double,
    val duration: Double,
)

/**
 * 原生播放器控制器: 包装 libVLC (VLC / FFmpeg) 播放内核 (ADR 0026)。
 *
 * 播放源:
 * - 自动（默认）= 原画直连优先（`/video/:id` HTTP Range），libVLC 直接解复用/解码
 *   HEVC Main10 / MKV / RMVB 等（硬件解码 MediaCodec 优先，失败自动回退软件）；
 *   原画解码/解析/HTTP 失败时**有界回退**到兼容转码 HLS（若电脑端可用/旧端可尝试），每条路径每会话最多一次。
 * - 手动「原画直连」= 强制原画不自动切换；手动「兼容转码」= `/hls/:id/index.m3u8` 2 秒分段 H.264/AAC。
 * - 旧端/无 ffmpeg 时自动模式仍可播原文件；旧端 HLS 能力缺失沿用兼容假设 + 按需 HEAD 探测缓存。
 * - 切换源保留绝对进度、原播放/暂停意图、倍速、全屏；未 READY 的续播失败不回写虚假进度。
 *
 * libVLC 参数 (纯 Kotlin `VlcPlaybackPolicy` 锁定):
 * - 网络缓存 15s / 文件缓存 1.5s / 直播(HLS) 15s（有界 10–30s，不把整部片读进内存）；
 * - 快速/关键帧 seek：`setTime(ms, fast=true)` + `:input-fast-seek`，落点受 GOP / HLS 2s 分段限制，
 *   位置/进度一律以 libVLC 实际回报的 TimeChanged / setTime 返回值为准；
 * - 硬件解码：`setHWDecoderEnabled(true, false)`（MediaCodec 优先、软件回退）。
 *
 * 事件与渲染:
 * - `VLCVideoLayout` 由 PlayerStage 创建并通过 [attachVideoLayout]/[detachVideoLayout] 挂接；
 *   libVLC 事件在 Android 主线程回调，映射到 Compose 状态（Playing/Paused/Stopped/EndReached/
 *   EncounteredError/Buffering/TimeChanged/LengthChanged/SeekableChanged/Vout/ES*）。
 * - 进度语义与网页版/ADR 0014 同口径: 约每 5s、暂停、seek 去抖 400ms、播完、离开/onStop 都保存;
 *   已看 = finished=true 或 >=95%; 从头重播已看文件在可播放后立刻置 finished=false。
 * - 生命周期: onStop/销毁保存进度并释放 MediaPlayer/Media/LibVLC，onStart 在刚被停止释放过时按原位置重建。
 * - 音频焦点: 播放请求 AUDIOFOCUS_GAIN（USAGE_MEDIA / CONTENT_TYPE_MOVIE），暂停/释放时放弃；
 *   临时失去焦点自动暂停并在恢复时继续。
 * - 所有保存失败静默, 绝不打断播放; token 只出现在播放 URL, 不写日志/异常文案。
 */
class PlayerController(
    private val context: Context,
    private val activity: Activity?,
    private val app: AppState,
    private val detail: DetailState,
) {
    private val mainScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    var activeFile by mutableStateOf<MediaFile?>(null)
        private set
    var hasSource by mutableStateOf(false)
        private set
    var isPlaying by mutableStateOf(false)
        private set
    var isBuffering by mutableStateOf(false)
        private set
    var ended by mutableStateOf(false)
        private set
    var errorMessage by mutableStateOf<String?>(null)
        private set
    var durationSec by mutableStateOf(0.0)
        private set
    var positionSec by mutableStateOf(0.0)
        private set
    /** libVLC 不提供前方缓冲秒数: 保留字段恒 0, UI/诊断不伪造。 */
    var bufferedPositionSec by mutableStateOf(0.0)
        private set
    var rate by mutableStateOf(1f)
        private set
    var controlsHidden by mutableStateOf(false)
        private set
    var fullscreen by mutableStateOf(false)
        private set
    var scrubTarget by mutableStateOf<Double?>(null)
        private set
    var timelinePreview by mutableStateOf<Double?>(null)
        private set
    var seekHud by mutableStateOf<SeekHudState?>(null)
        private set
    var hudFading by mutableStateOf(false)
        private set
    /** 当前实际播放路径 (顶部胶囊显示实际路径; null = 尚未起播)。 */
    var activePath: SourcePath? = null
        private set
    /** 当前播放会话的服务端只读诊断 (旧端/未拉取时为 null)。 */
    var serverPlaybackInfo by mutableStateOf<ServerPlaybackInfo?>(null)
        private set
    /** libVLC 原生库版本 (LibVLC.version())；未初始化时为 null。 */
    var vlcVersion by mutableStateOf<String?>(null)
        private set
    /** libVLC 当前视频轨 (codec + 分辨率, 来自 getCurrentVideoTrack)；未解析到为 null。 */
    var clientVideoTrack by mutableStateOf<String?>(null)
        private set
    var droppedFrames by mutableStateOf(0L)
        private set
    var droppedKnown by mutableStateOf(false)
        private set
    var rebufferCount by mutableStateOf(0)
        private set

    val preference: PlaybackPreference
        get() = app.playbackPreference

    val qualityLabel: String
        get() = PlaybackSourceLogic.qualityPillLabel(preference, activePath)

    private var libVLC: LibVLC? = null
    private var mediaPlayer: MediaPlayer? = null
    private var videoLayout: VLCVideoLayout? = null
    private var attachedLayout: VLCVideoLayout? = null
    private var pendingStartPlay = false
    /** 起播/续播定位目标 (毫秒)；媒体可 seek 后应用一次。 */
    private var pendingStartMs: Long? = null
    private var pendingStartApplied = true
    private var mediaReady = false

    private var selectionJob: Job? = null
    /** 每次真正落到播放器的尝试自增; 旧源/旧回调 token 不匹配一律丢弃。 */
    private var playbackToken = 0
    /** 当前会话已尝试过的路径 (按尝试顺序) 与各路径最近失败原因。 */
    private val attemptedOrder = ArrayList<SourcePath>()
    private val failureReasons = HashMap<SourcePath, String>()
    /** 最近一次播放意图 (true = 想播放/缓冲中, false = 暂停)。 */
    private var playIntent = false
    private var attemptFailed = false

    private var tracking = false
    private var readyForProgress = false
    private var lastSavedPos: Double? = null
    private var lastSavedFinished: Boolean? = null
    private var lastSaveAt = 0L
    private var resetFinishedOnStart = false
    // 本次播放会话中手动标记的 finished 覆盖 (null = 无手动覆盖): 只保护手动已看 (true),
    // 避免被下一次定时/seek/暂停保存用旧 finished=false 覆盖; 手动未看不压制自动已看。
    private var manualFinishedOverride: Boolean? = null
    private var manualOverrideBeforeStop: Boolean? = null
    private var seekSaveJob: Job? = null
    private var autoHideJob: Job? = null
    private var hudFadeJob: Job? = null

    private var scrubStartAbs = 0.0
    private var scrubWasPlaying = false
    private val timelineDragState = PlaybackLogic.TimelineDragState()
    private val pendingSeekState = PlaybackLogic.PendingSeekState()
    private var pendingSeekJob: Job? = null
    private var pendingSeekPreview by mutableStateOf<Double?>(null)
    /** 本次播放尝试的随机诊断关联键 (旧端忽略 query; 不写日志)。 */
    private var currentSessionId: String? = null
    private var playbackInfoJob: Job? = null
    private var hasStartedPlayback = false
    private var attemptStartedElapsedMs = 0L
    private var firstTimeLogged = false
    private var firstVoutLogged = false
    private var lastStatsSampleAt = 0L

    private var releasedByStop = false
    private var resumePositionAfterStop = 0.0
    private var wasPlayingBeforeStop = false

    /** 直连本地回环缓存代理 (ADR 0027); 仅 DIRECT 尝试期间存活。 */
    private var cacheProxy: VlcCacheProxy? = null
    private var cacheDiagnostics by mutableStateOf<VlcCachePolicy.CacheDiagnostics?>(null)
    private var lastCachePositionPushAt = 0L
    private var seekTimingStartedAt = 0L
    private var seekTimingTargetSec: Double? = null
    private var seekTimingLogged = false
    /** 最近一次真正下发 seek 的时刻 (elapsedRealtime): 假结束防护的宽限期基准。 */
    private var lastSeekApplyAtMs = 0L
    /** 假结束防护: 每次用户手势 (时间轴拖动/画面横拖) 最多自动恢复一次, 防循环。 */
    private var falseEndRecoveryUsed = false
    /** 连续 seek 提交合并: 上一次提交后不足 SEEK_COMMIT_MERGE_MS 的提交并入最新目标, 窗口末提交一次。 */
    private var commitSeekJob: Job? = null
    private var commitSeekTarget: Double? = null
    private var commitSeekWasPlaying = false

    /* ---------- 音频焦点 (libVLC 不自带 Android 音频焦点处理) ---------- */

    private val audioManager: AudioManager? by lazy {
        context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    }
    private var focusRequest: AudioFocusRequest? = null
    private var hasAudioFocus = false
    private var resumeOnFocusGain = false
    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                resumeOnFocusGain = false
                pauseForFocusLoss()
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                resumeOnFocusGain = isPlayingNow
                pauseForFocusLoss()
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                if (resumeOnFocusGain) {
                    resumeOnFocusGain = false
                    val mp = mediaPlayer
                    if (mp != null && !mp.isReleased) {
                        requestAudioFocus()
                        playIntent = true
                        runCatching { mp.play() }
                    }
                }
            }
            else -> {}
        }
    }

    /** 网页口径的「正在播放」: 已起播且未暂停/未出错 (缓冲中意图仍为播放)。 */
    val isPlayingNow: Boolean
        get() = hasSource && !ended && errorMessage == null && (isPlaying || playIntent)

    fun currentDuration(): Double {
        val d = durationSec
        if (d.isFinite() && d > 0) return d
        val fallback = activeFile?.durationSec ?: 0.0
        return if (fallback.isFinite() && fallback > 0) fallback else 0.0
    }

    /** 画面上显示的绝对秒: 拖动/连续 ±10 预览优先于播放器当前位置。 */
    fun displayPosition(): Double = timelinePreview ?: scrubTarget ?: pendingSeekPreview ?: positionSec

    /** 当前实际播放位置 (绝对秒; libVLC 时间轴本身就是绝对秒)。 */
    fun currentAbsPosition(): Double {
        if (ended) return currentDuration()
        val dur = currentDuration()
        val raw = positionSec
        val finite = if (raw.isFinite()) raw else 0.0
        return if (dur > 0) finite.coerceIn(0.0, dur) else finite.coerceAtLeast(0.0)
    }

    private fun sinceAttemptMs(): Long =
        if (attemptStartedElapsedMs <= 0L) -1L else SystemClock.elapsedRealtime() - attemptStartedElapsedMs

    private fun hlsAvailabilityFor(file: MediaFile): HlsAvailability {
        val cfg = app.config
        val cached = cfg?.let { HlsAvailabilityCache.get(it.baseUrl, file) }
        return PlaybackSourceLogic.resolveHlsAvailability(file, detail.capabilities, cached)
    }

    init {
        mainScope.launch {
            while (isActive) {
                updateFromPlayer()
                maybePeriodicSave()
                maybeSampleStats()
                delay(150)
            }
        }
    }

    /* ---------- libVLC 初始化 / 渲染挂接 ---------- */

    private fun ensureLibVlc(): LibVLC? {
        val existing = libVLC
        if (existing != null && !existing.isReleased) return existing
        // libvlcjni 的 loadLibraries() 在缺少原生库时会直接 System.exit(1); 先检查本机 ABI 对应的
        // 已安装库文件 (APK 仅含 arm64-v8a / armeabi-v7a), 缺失时给可读错误而不是杀进程。
        val nativeDir = context.applicationInfo.nativeLibraryDir
        val missing = listOf("libc++_shared.so", "libvlc.so", "libvlcjni.so").filter { name ->
            nativeDir.isNullOrBlank() || !File(nativeDir, name).isFile
        }
        if (missing.isNotEmpty()) {
            KuraPerf.log("VLC_LIB_MISSING", "missing=${missing.joinToString(",")}")
            errorMessage = "当前设备缺少 libVLC 原生库（仅支持 arm64-v8a / armeabi-v7a）"
            return null
        }
        val compatible = runCatching { VLCUtil.hasCompatibleCPU(context) }.getOrElse { t ->
            KuraPerf.log("VLC_CPU_ERROR", KuraPerf.describeThrowable(t))
            true
        }
        KuraPerf.log(
            "VLC_CPU",
            "compatible=$compatible error=${KuraPerf.safeMessage(runCatching { VLCUtil.getErrorMsg() }.getOrNull())}",
        )
        if (!compatible) {
            errorMessage = "当前设备架构不支持 libVLC 原生库（APK 仅包含 arm64-v8a / armeabi-v7a）"
            return null
        }
        // 必须传可变列表: LibVLC 构造函数会向列表追加 --aout / --android-display-chroma RV16,
        // 传 Kotlin listOf(...) 的定长列表会抛 UnsupportedOperationException (真机报「无法加载 libVLC 原生库」)。
        val options = VlcPlaybackPolicy.libvlcOptions()
        KuraPerf.log(
            "VLC_INIT_TRY",
            "options=${options.size} hw=${VlcPlaybackPolicy.HW_DECODER_ENABLED} forceHw=${VlcPlaybackPolicy.HW_DECODER_FORCE}" +
                " fastSeek=${VlcPlaybackPolicy.USE_FAST_SEEK} netCacheMs=${VlcPlaybackPolicy.NETWORK_CACHING_MS}",
        )
        val vlc = try {
            LibVLC(context.applicationContext, options)
        } catch (t: Throwable) {
            // DEBUG 脱敏记录异常 class+message (不记 URL/token); release 不输出。
            KuraPerf.log("VLC_INIT_ERROR", "stage=libvlc ${KuraPerf.describeThrowable(t)}")
            errorMessage = "无法加载 libVLC 原生库"
            return null
        }
        libVLC = vlc
        vlcVersion = runCatching { LibVLC.version() }.getOrNull()?.replace(Regex("[\\r\\n\\t]"), " ")?.trim()?.take(40)
        KuraPerf.log(
            "VLC_INIT",
            "version=${vlcVersion ?: "unknown"} options=${options.size} hw=${VlcPlaybackPolicy.HW_DECODER_ENABLED}" +
                " forceHw=${VlcPlaybackPolicy.HW_DECODER_FORCE} fastSeek=${VlcPlaybackPolicy.USE_FAST_SEEK}" +
                " netCacheMs=${VlcPlaybackPolicy.NETWORK_CACHING_MS}",
        )
        return vlc
    }

    private fun ensureMediaPlayer(): MediaPlayer? {
        val existing = mediaPlayer
        if (existing != null && !existing.isReleased) return existing
        val vlc = ensureLibVlc() ?: return null
        val mp = try {
            MediaPlayer(vlc)
        } catch (t: Throwable) {
            KuraPerf.log("VLC_PLAYER_INIT_ERROR", KuraPerf.describeThrowable(t))
            // 失败时释放刚创建的 LibVLC, 不保留半成品/不泄漏原生实例。
            libVLC = null
            runCatching { vlc.release() }
            errorMessage = "无法初始化 libVLC 播放器"
            return null
        }
        mediaPlayer = mp
        attachLayoutIfNeeded()
        return mp
    }

    private fun attachLayoutIfNeeded() {
        val mp = mediaPlayer ?: return
        val layout = videoLayout ?: return
        if (mp.isReleased) return
        runCatching {
            if (mp.vlcVout.areViewsAttached() && attachedLayout === layout) return
            if (mp.vlcVout.areViewsAttached()) mp.detachViews()
            // 单 SurfaceView (textureView=false, subtitles=false), 避免双 surface/黑屏。
            mp.attachViews(layout, null, false, false)
            attachedLayout = layout
            mp.updateVideoSurfaces()
        }.onFailure { t ->
            attachedLayout = null
            KuraPerf.log("VLC_ATTACH_ERROR", KuraPerf.describeThrowable(t))
        }
    }

    /** PlayerStage 创建 VLCVideoLayout 后调用 (主线程); 视图重建时重新挂接。 */
    fun attachVideoLayout(layout: VLCVideoLayout) {
        videoLayout = layout
        attachLayoutIfNeeded()
        if (pendingStartPlay && activePath != null) {
            val mp = mediaPlayer
            if (mp != null && !mp.isReleased && attachedLayout === layout) {
                pendingStartPlay = false
                startPlayback(mp)
            }
        }
    }

    /** PlayerStage 销毁 AndroidView 时调用: 只解绑视图, 播放器本身由生命周期/切文件释放。 */
    fun detachVideoLayout(layout: VLCVideoLayout) {
        if (videoLayout !== layout) return
        val mp = mediaPlayer
        if (mp != null && !mp.isReleased) {
            runCatching { if (mp.vlcVout.areViewsAttached()) mp.detachViews() }
        }
        attachedLayout = null
        videoLayout = null
    }

    private fun releasePlayer() {
        stopCacheProxy()
        clearSeekTiming()
        val mp = mediaPlayer
        val vlc = libVLC
        mediaPlayer = null
        libVLC = null
        attachedLayout = null
        videoLayout = null
        pendingStartPlay = false
        pendingStartApplied = true
        mediaReady = false
        if (mp != null) {
            runCatching { mp.setEventListener(null) }
            runCatching { mp.stop() }
            runCatching { mp.release() }
        }
        if (vlc != null) {
            runCatching { vlc.release() }
        }
        abandonAudioFocus()
        isPlaying = false
        isBuffering = false
    }

    /* ---------- 直连本地缓存代理 (ADR 0027) ---------- */

    private fun startDirectCacheProxy(
        cfg: ServerConfig,
        file: MediaFile,
        startSec: Double,
        durationSec: Double,
    ): VlcCacheProxy? {
        val extension = VlcCachePolicy.extensionForFileName(file.name)
        val upstream = UpstreamSource(
            baseUrl = cfg.baseUrl,
            token = cfg.token,
            fileId = file.id,
            expectedSize = file.size,
            durationSec = durationSec,
            initialPositionSec = startSec,
            contentTypeHint = VlcCachePolicy.contentTypeForExtension(extension),
            extensionHint = extension,
        )
        return try {
            val proxy = VlcCacheProxy(
                config = VlcCachePolicy.defaultConfig,
                cacheRoot = File(context.applicationContext.cacheDir, VlcCachePolicy.CACHE_DIR_NAME),
                source = upstream,
                logger = { event, detail -> KuraPerf.log(event, detail) },
            )
            proxy.start()
            proxy
        } catch (t: Throwable) {
            KuraPerf.log("CACHE_PROXY_ERROR", "stage=start ${KuraPerf.describeThrowable(t)}")
            KuraPerf.log("CACHE_PROXY_FALLBACK", "fileId=${file.id} path=DIRECT reason=proxy-unavailable")
            null
        }
    }

    private fun stopCacheProxy() {
        val proxy = cacheProxy
        cacheProxy = null
        cacheDiagnostics = null
        if (proxy != null) {
            runCatching { proxy.close() }.onFailure { t ->
                KuraPerf.log("CACHE_PROXY_ERROR", "stage=stop ${KuraPerf.describeThrowable(t)}")
            }
        }
    }

    private fun pushCachePosition(sec: Double, dur: Double, reason: String, force: Boolean = false) {
        val proxy = cacheProxy ?: return
        val now = SystemClock.elapsedRealtime()
        if (!force && reason != "SEEK" && now - lastCachePositionPushAt < 500L) return
        lastCachePositionPushAt = now
        runCatching { proxy.updatePlaybackPosition(sec, dur, reason) }
    }

    private fun armSeekTiming(targetSec: Double) {
        seekTimingStartedAt = SystemClock.elapsedRealtime()
        seekTimingTargetSec = targetSec
        seekTimingLogged = false
    }

    private fun clearSeekTiming() {
        seekTimingStartedAt = 0L
        seekTimingTargetSec = null
        seekTimingLogged = false
    }

    /** seek 后首个 Playing/TimeChanged 回报计时 (脱敏; 仅 DEBUG KuraPerf 输出)。 */
    private fun maybeLogSeekFirstFrame(path: SourcePath, actualSec: Double?) {
        if (seekTimingStartedAt <= 0L || seekTimingLogged) return
        seekTimingLogged = true
        val elapsed = SystemClock.elapsedRealtime() - seekTimingStartedAt
        val snap = runCatching { cacheProxy?.snapshot() }.getOrNull()
        KuraPerf.log(
            "SEEK_FIRST_FRAME",
            "path=$path targetSec=${KuraPerf.sec(seekTimingTargetSec ?: 0.0)}" +
                " actualSec=${actualSec?.let { KuraPerf.sec(it) } ?: "unknown"} ms=$elapsed" +
                " cachedAheadBytes=${snap?.cachedAheadBytes ?: -1}" +
                " cachedAheadSec=${snap?.cachedAheadSec?.let { KuraPerf.sec(it) } ?: "unknown"}",
        )
        clearSeekTiming()
    }

    private fun updateCacheDiagnostics() {
        val proxy = cacheProxy
        cacheDiagnostics = if (proxy == null) null else runCatching { proxy.snapshot() }.getOrNull()
    }

    /* ---------- 音频焦点 ---------- */

    private fun requestAudioFocus(): Boolean {
        if (hasAudioFocus) return true
        val am = audioManager ?: return false
        val attrs = android.media.AudioAttributes.Builder()
            .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MOVIE)
            .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setOnAudioFocusChangeListener(focusListener)
            .build()
        focusRequest = req
        val granted = runCatching { am.requestAudioFocus(req) }
            .getOrDefault(AudioManager.AUDIOFOCUS_REQUEST_FAILED) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        hasAudioFocus = granted
        return granted
    }

    private fun abandonAudioFocus() {
        val am = audioManager
        val req = focusRequest
        if (am != null && req != null) {
            runCatching { am.abandonAudioFocusRequest(req) }
        }
        focusRequest = null
        hasAudioFocus = false
        resumeOnFocusGain = false
    }

    private fun pauseForFocusLoss() {
        playIntent = false
        val mp = mediaPlayer ?: return
        if (mp.isReleased) return
        if (mp.isPlaying) runCatching { mp.pause() }
    }

    private fun startPlayback(mp: MediaPlayer) {
        if (mp.isReleased) return
        // 暂停意图起播（autoPlay=false）只为打开/定位媒体, 不抢音频焦点; 真正播放时再申请。
        if (playIntent) requestAudioFocus()
        runCatching { mp.play() }
    }

    /* ---------- 播放会话 ---------- */

    /**
     * 详情页手动标记当前活动文件已看/未看后调用: 只同步节流基线, 不打断播放/不 seek;
     * 若标记的不是当前活动文件或当前未在跟踪进度则忽略。
     */
    fun syncManualMarkedProgress(fileId: Int, progress: PlaybackProgress) {
        val active = activeFile ?: return
        if (!tracking || active.id != fileId) return
        seekSaveJob?.cancel()
        seekSaveJob = null
        val baseline = PlaybackLogic.syncManualMarkBaseline(
            markedPositionSec = progress.positionSec,
            markedFinished = progress.finished,
            nowMs = System.currentTimeMillis(),
        )
        lastSavedPos = baseline.lastSavedPos
        lastSavedFinished = baseline.lastSavedFinished
        lastSaveAt = baseline.lastSaveAt
        resetFinishedOnStart = baseline.resetFinishedOnStart
        manualFinishedOverride = baseline.manualFinishedOverride
    }

    /** 从详情主按钮/文件行启动某个文件; 先保存上一个文件进度再切换。 */
    fun playFile(file: MediaFile, startSec: Double = 0.0) {
        beginNewPlayback(
            file = file,
            startSec = startSec,
            autoPlay = true,
            resetOverride = null,
            flushPrevious = true,
            keepAttempts = false,
        )
    }

    private fun markAttempt(path: SourcePath) {
        if (path !in attemptedOrder) attemptedOrder.add(path)
    }

    private fun resetDiagnosticsAttempt() {
        playbackInfoJob?.cancel()
        playbackInfoJob = null
        serverPlaybackInfo = null
        clientVideoTrack = null
        droppedFrames = 0L
        droppedKnown = false
        rebufferCount = 0
        hasStartedPlayback = false
        attemptStartedElapsedMs = 0L
        currentSessionId = null
        attemptFailed = false
        firstTimeLogged = false
        firstVoutLogged = false
        mediaReady = false
        lastStatsSampleAt = 0L
    }

    private fun newSessionId(): String =
        "a" + java.util.UUID.randomUUID().toString().replace("-", "").take(24)

    /** 播放信息面板打开时低频刷新 (只读端点; 旧端 404 静默为 null)。 */
    fun refreshPlaybackInfo() {
        sampleVlcStats()
        updateCacheDiagnostics()
        val cfg = app.config ?: return
        val file = activeFile ?: return
        val token = playbackToken
        val fileId = file.id
        val sessionId = currentSessionId
        playbackInfoJob?.cancel()
        playbackInfoJob = mainScope.launch {
            val info = withContext(Dispatchers.IO) {
                runCatching { KuraApi(cfg).fetchPlaybackInfo(fileId, sessionId) }.getOrNull()
            }
            if (token != playbackToken || activeFile?.id != fileId) return@launch
            serverPlaybackInfo = info
        }
    }

    /** 关闭面板/换片/释放时清掉当前会话的服务端诊断缓存。 */
    fun clearPlaybackInfo() {
        playbackInfoJob?.cancel()
        playbackInfoJob = null
        serverPlaybackInfo = null
    }

    fun diagnosticsRows(): List<DiagnosticsRow> = PlaybackDiagnostics.buildRows(
        PlaybackDiagnosticsInput(
            activePath = activePath,
            hasSource = hasSource,
            serverInfo = serverPlaybackInfo,
            fileMedia = activeFile?.media,
            clientVideoTrack = clientVideoTrack,
            vlcVersion = vlcVersion,
            networkCachingMs = VlcPlaybackPolicy.networkCachingMsFor(activePath),
            droppedFrames = droppedFrames,
            droppedKnown = droppedKnown,
            rebufferCount = rebufferCount,
            cacheDiagnostics = runCatching { cacheProxy?.snapshot() }.getOrNull() ?: cacheDiagnostics,
        ),
    )

    /** 新建一次播放会话: 选择源后起播。 */
    private fun beginNewPlayback(
        file: MediaFile,
        startSec: Double,
        autoPlay: Boolean,
        resetOverride: Boolean?,
        flushPrevious: Boolean,
        keepAttempts: Boolean,
        keepDurationSec: Double = 0.0,
    ) {
        app.config ?: return
        KuraPerf.log(
            "PLAY_FILE",
            "fileId=${file.id} preference=${app.playbackPreference} start=${KuraPerf.sec(startSec)}" +
                " autoPlay=$autoPlay hasDuration=${(file.durationSec ?: 0.0) > 0}",
        )
        cancelPendingSeek()
        timelineDragState.cancel()
        stopCacheProxy()
        clearSeekTiming()
        if (flushPrevious) flushProgress(force = true)
        selectionJob?.cancel()
        selectionJob = null
        val token = ++playbackToken
        mediaPlayer?.let { mp ->
            runCatching { mp.setEventListener(null) }
            runCatching { mp.stop() }
        }
        pendingStartPlay = false
        pendingStartApplied = true
        abandonAudioFocus()
        stopProgressTracking()
        resetDiagnosticsAttempt()
        clearHud(immediate = true)
        timelinePreview = null
        scrubTarget = null
        errorMessage = null
        ended = false
        isBuffering = true
        hasSource = true
        activeFile = file
        activePath = null
        KuraPerf.setActivePath("NONE")
        val start = if (startSec.isFinite() && startSec > 0) startSec else 0.0
        positionSec = start
        if (!keepAttempts) {
            attemptedOrder.clear()
            failureReasons.clear()
        }
        if (keepDurationSec > 0) {
            durationSec = keepDurationSec
        } else {
            durationSec = file.durationSec?.takeIf { it.isFinite() && it > 0 } ?: 0.0
        }
        bufferedPositionSec = 0.0
        playIntent = autoPlay
        controlsHidden = false
        showControls()

        selectionJob = mainScope.launch {
            val hls = hlsAvailabilityFor(file)
            val selected = PlaybackSourceLogic.chooseInitialPath(
                file = file,
                preference = app.playbackPreference,
                hls = hls,
            )
            if (token != playbackToken) return@launch
            when (selected) {
                is SourceDecision.Play -> {
                    markAttempt(selected.path)
                    startAttempt(
                        file = file,
                        path = selected.path,
                        startSec = start,
                        autoPlay = autoPlay,
                        resetOverride = resetOverride,
                        keepDurationSec = keepDurationSec,
                    )
                }
                is SourceDecision.Unavailable -> {
                    hasSource = false
                    isBuffering = false
                    isPlaying = false
                    errorMessage = PlaybackSourceLogic.hlsUnavailableMessage(selected.reasonCode, detail.capabilities)
                    stopProgressTracking()
                }
            }
        }
    }

    /** 真正把某条路径落到 libVLC; 每次尝试自增 token 隔离旧源回调。 */
    private fun startAttempt(
        file: MediaFile,
        path: SourcePath,
        startSec: Double,
        autoPlay: Boolean,
        resetOverride: Boolean?,
        keepDurationSec: Double = 0.0,
    ) {
        val cfg = app.config ?: return
        cancelPendingSeek()
        timelineDragState.cancel()
        timelinePreview = null
        stopCacheProxy()
        clearSeekTiming()
        val mp = ensureMediaPlayer()
        if (mp == null) {
            hasSource = false
            isBuffering = false
            isPlaying = false
            stopProgressTracking()
            clearAutoHide()
            controlsHidden = false
            return
        }
        playbackToken += 1
        val token = playbackToken
        runCatching { mp.setEventListener(null) }
        runCatching { mp.stop() }

        resetDiagnosticsAttempt()
        currentSessionId = newSessionId()
        attemptStartedElapsedMs = SystemClock.elapsedRealtime()
        activePath = path
        KuraPerf.setActivePath(path.name)
        hasSource = true
        errorMessage = null
        ended = false
        isBuffering = true
        isPlaying = false
        if (keepDurationSec > 0) {
            durationSec = keepDurationSec
        } else {
            durationSec = file.durationSec?.takeIf { it.isFinite() && it > 0 } ?: 0.0
        }
        val rawStart = if (startSec.isFinite() && startSec > 0) startSec else 0.0
        val start = if (durationSec > 0) PlaybackLogic.clampSeekTarget(rawStart, durationSec) else rawStart
        positionSec = start
        bufferedPositionSec = 0.0
        playIntent = autoPlay

        val mediaUrl = authUrl(
            cfg.baseUrl,
            cfg.token,
            PlaybackSourceLogic.playbackPath(file, path, start, currentSessionId),
        )
        var playbackUrl = mediaUrl
        var usingCacheProxy = false
        if (path == SourcePath.DIRECT) {
            val proxy = startDirectCacheProxy(cfg, file, start, currentDuration())
            if (proxy != null) {
                cacheProxy = proxy
                cacheDiagnostics = runCatching { proxy.snapshot() }.getOrNull()
                playbackUrl = proxy.localUrl
                usingCacheProxy = true
            }
        }
        KuraPerf.log(
            "ATTEMPT_START",
            "fileId=${file.id} path=$path start=${KuraPerf.sec(start)} duration=${KuraPerf.sec(currentDuration())}" +
                " autoPlay=$autoPlay rate=$rate hw=${VlcPlaybackPolicy.HW_DECODER_ENABLED}" +
                " fastSeek=${VlcPlaybackPolicy.USE_FAST_SEEK} netCacheMs=${VlcPlaybackPolicy.networkCachingMsFor(path)}" +
                " proxy=$usingCacheProxy session=$currentSessionId",
        )

        val vlc = libVLC
        if (vlc == null || vlc.isReleased) {
            stopCacheProxy()
            errorMessage = "libVLC 未初始化"
            isBuffering = false
            stopProgressTracking()
            return
        }
        var createdMedia: Media? = null
        try {
            val media = Media(vlc, Uri.parse(playbackUrl))
            createdMedia = media
            // 先加缓存选项再 setHWDecoderEnabled: 否则 libvlcjni 会补 1500ms 默认值。
            VlcPlaybackPolicy.mediaOptions(path).forEach { media.addOption(it) }
            media.setHWDecoderEnabled(VlcPlaybackPolicy.HW_DECODER_ENABLED, VlcPlaybackPolicy.HW_DECODER_FORCE)
            mp.setMedia(media)
            // setMedia 已 retain; 释放本地这份引用, 由 MediaPlayer 持有。
            media.release()
            createdMedia = null
        } catch (t: Throwable) {
            runCatching { createdMedia?.release() }
            stopCacheProxy()
            KuraPerf.log("VLC_MEDIA_ERROR", "path=$path ${KuraPerf.describeThrowable(t)}")
            errorMessage = "无法创建 libVLC 媒体"
            isBuffering = false
            isPlaying = false
            stopProgressTracking()
            clearAutoHide()
            controlsHidden = false
            return
        }
        runCatching { mp.setRate(rate) }

        pendingStartMs = if (start > 0.0) VlcPlaybackPolicy.seekTimeMs(start, currentDuration()) else null
        pendingStartApplied = start <= 0.0
        mediaReady = false
        readyForProgress = false
        tracking = true
        lastSavedPos = null
        lastSavedFinished = null
        lastSaveAt = System.currentTimeMillis()
        // 手动标记优先: 已手动标记时不让「从头重播清已看」在源切换/生命周期恢复时推翻它。
        resetFinishedOnStart = (resetOverride ?: (file.progress?.finished == true && start <= 0.0)) &&
            manualFinishedOverride == null
        controlsHidden = false
        showControls()

        mp.setEventListener(object : MediaPlayer.EventListener {
            override fun onEvent(event: MediaPlayer.Event) {
                handleVlcEvent(token, path, mp, event)
            }
        })
        attachLayoutIfNeeded()
        if (attachedLayout === videoLayout && videoLayout != null) {
            pendingStartPlay = false
            startPlayback(mp)
        } else {
            // 视图还没挂上: 等 attachVideoLayout 后再 play, 避免无 surface 起播黑屏。
            pendingStartPlay = true
        }
        updateFromPlayer()
    }

    /** 当前失败/切换时保留的绝对进度: 待提交目标优先, 未 READY 时保留请求起点, 不用播放器 0 覆盖。 */
    private fun captureSwitchPosition(): Double {
        val pending = pendingSeekState.target
        val duration = currentDuration()
        if (pending != null && duration > 0) return pending.coerceIn(0.0, duration)
        val mp = mediaPlayer
        val playerPos = if (readyForProgress && mp != null && !mp.isReleased) {
            val t = runCatching { mp.time }.getOrDefault(-1L)
            if (t > 0) t / 1000.0 else null
        } else {
            null
        }
        return PlaybackSourceLogic.switchPosition(
            readyForProgress = readyForProgress,
            playerPositionSec = playerPos,
            currentPositionSec = positionSec,
            durationSec = duration,
        )
    }

    /* ---------- libVLC 事件 ---------- */

    private fun handleVlcEvent(token: Int, path: SourcePath, mp: MediaPlayer, event: MediaPlayer.Event) {
        if (token != playbackToken || activePath != path || mp !== mediaPlayer || mp.isReleased) return
        when (event.type) {
            MediaPlayer.Event.Opening -> {
                isBuffering = true
                KuraPerf.log(
                    "STATE",
                    "state=OPENING path=$path absPos=${KuraPerf.sec(currentAbsPosition())} t=+${sinceAttemptMs()}ms",
                )
                showControls()
            }
            MediaPlayer.Event.Buffering -> {
                val pct = event.buffering
                val bufferingNow = pct < 100f
                if (bufferingNow) {
                    if (hasStartedPlayback && !isBuffering) rebufferCount += 1
                    isBuffering = true
                    showControls()
                } else {
                    isBuffering = false
                }
                KuraPerf.log(
                    "BUFFERING",
                    "path=$path pct=${KuraPerf.ms(pct.toDouble())} absPos=${KuraPerf.sec(currentAbsPosition())} t=+${sinceAttemptMs()}ms",
                )
            }
            MediaPlayer.Event.Playing -> {
                isBuffering = false
                isPlaying = true
                hasStartedPlayback = true
                readyForProgress = true
                KuraPerf.log(
                    "PLAYING",
                    "path=$path absPos=${KuraPerf.sec(currentAbsPosition())} t=+${sinceAttemptMs()}ms",
                )
                maybeApplyPendingSeek(mp, path)
                if (seekTimingStartedAt > 0L) {
                    val actual = runCatching { mp.time }.getOrDefault(-1L)
                        .takeIf { it >= 0L }?.div(1000.0)
                    maybeLogSeekFirstFrame(path, actual)
                }
                runCatching { mp.setRate(rate) }
                refreshVideoTrack(mp)
                maybeResetFinishedOnStart()
                if (!playIntent) {
                    // 暂停意图起播（续播定位后保持暂停 / 缓冲中用户点了暂停）: 立即暂停。
                    runCatching { mp.pause() }
                }
                showControls()
                updateFromPlayer()
            }
            MediaPlayer.Event.Paused -> {
                isPlaying = false
                isBuffering = false
                // 暂停时若还有合并中的 seek: 锁定暂停意图, 窗口末提交不会自动续播。
                if (commitSeekTarget != null) commitSeekWasPlaying = false
                KuraPerf.log(
                    "PAUSED",
                    "path=$path absPos=${KuraPerf.sec(currentAbsPosition())} t=+${sinceAttemptMs()}ms",
                )
                if (!ended && tracking) flushProgress(force = true)
                showControls()
                updateFromPlayer()
            }
            MediaPlayer.Event.Stopped -> {
                isPlaying = false
                isBuffering = false
                KuraPerf.log("STOPPED", "path=$path t=+${sinceAttemptMs()}ms")
            }
            MediaPlayer.Event.EndReached -> {
                isPlaying = false
                isBuffering = false
                val dur = currentDuration()
                val pos = currentAbsPosition()
                val sinceSeekMs =
                    if (lastSeekApplyAtMs > 0L) SystemClock.elapsedRealtime() - lastSeekApplyAtMs else Long.MAX_VALUE
                val guardFile = activeFile
                if (!falseEndRecoveryUsed && guardFile != null &&
                    PlaybackLogic.isFalseEnd(pos, dur, sinceSeekMs)
                ) {
                    // libVLC 快速连续 seek 后的假结束 (known-issues 10): seek 已落地、位置离片尾还远,
                    // 不记已看不跳片尾, 从当前位置恢复一次播放 (每次手势只恢复一次, 防循环)。
                    falseEndRecoveryUsed = true
                    KuraPerf.log(
                        "FALSE_END_GUARD",
                        "path=$path pos=${KuraPerf.sec(pos)} duration=${KuraPerf.sec(dur)}" +
                            " sinceSeekMs=$sinceSeekMs t=+${sinceAttemptMs()}ms",
                    )
                    ended = false
                    beginNewPlayback(
                        file = guardFile,
                        startSec = pos,
                        autoPlay = true,
                        resetOverride = null,
                        flushPrevious = false,
                        keepAttempts = true,
                        keepDurationSec = dur,
                    )
                    return
                }
                ended = true
                playIntent = false
                if (dur > 0) positionSec = dur
                KuraPerf.log("ENDED", "path=$path duration=${KuraPerf.sec(dur)} t=+${sinceAttemptMs()}ms")
                flushProgress(force = true, finished = true)
                stopProgressTracking()
                clearAutoHide()
                controlsHidden = false
                abandonAudioFocus()
                updateFromPlayer()
            }
            MediaPlayer.Event.EncounteredError -> {
                KuraPerf.log(
                    "ERROR",
                    "path=$path state=${mp.playerState} absPos=${KuraPerf.sec(currentAbsPosition())} t=+${sinceAttemptMs()}ms",
                )
                handleAttemptError(token, path)
            }
            MediaPlayer.Event.TimeChanged -> {
                val ms = event.timeChanged
                if (ms >= 0) {
                    if (!firstTimeLogged) {
                        firstTimeLogged = true
                        KuraPerf.log(
                            "FIRST_TIME",
                            "path=$path timeMs=$ms absPos=${KuraPerf.sec(currentAbsPosition())} t=+${sinceAttemptMs()}ms",
                        )
                    }
                    if (!pendingStartApplied) {
                        maybeApplyPendingSeek(mp, path)
                    } else {
                        if (!mediaReady) {
                            mediaReady = true
                            readyForProgress = true
                            refreshVideoTrack(mp)
                            maybeResetFinishedOnStart()
                        }
                        val dur = currentDuration()
                        val sec = ms / 1000.0
                        if (!ended && scrubTarget == null && timelinePreview == null && pendingSeekState.target == null) {
                            positionSec = if (dur > 0) sec.coerceIn(0.0, dur) else sec.coerceAtLeast(0.0)
                        }
                        val requiringSeek = seekTimingStartedAt > 0L
                        pushCachePosition(sec, dur, if (requiringSeek) "SEEK" else "PLAYBACK", force = requiringSeek)
                        if (requiringSeek) maybeLogSeekFirstFrame(path, sec)
                        if (isBuffering && mp.playerState == VlcPlaybackPolicy.PLAYER_STATE_PLAYING) {
                            isBuffering = false
                        }
                    }
                }
            }
            MediaPlayer.Event.LengthChanged -> {
                val len = event.lengthChanged
                if (len > 0) durationSec = len / 1000.0
                KuraPerf.log("LENGTH", "path=$path lengthMs=$len t=+${sinceAttemptMs()}ms")
                if (!pendingStartApplied) maybeApplyPendingSeek(mp, path)
            }
            MediaPlayer.Event.SeekableChanged -> {
                KuraPerf.log(
                    "SEEKABLE",
                    "path=$path seekable=${event.seekable} t=+${sinceAttemptMs()}ms",
                )
            }
            MediaPlayer.Event.Vout -> {
                val count = event.voutCount
                if (count > 0 && !firstVoutLogged) {
                    firstVoutLogged = true
                    KuraPerf.log("FIRST_VOUT", "path=$path count=$count t=+${sinceAttemptMs()}ms")
                }
            }
            MediaPlayer.Event.ESAdded,
            MediaPlayer.Event.ESDeleted,
            MediaPlayer.Event.ESSelected -> refreshVideoTrack(mp)
            else -> {}
        }
    }

    private fun maybeApplyPendingSeek(mp: MediaPlayer, path: SourcePath) {
        if (pendingStartApplied) return
        val ms = pendingStartMs ?: run {
            pendingStartApplied = true
            return
        }
        pendingStartApplied = true
        val actual = runCatching { mp.setTime(ms, VlcPlaybackPolicy.USE_FAST_SEEK) }.getOrDefault(-1L)
        if (actual >= 0) {
            val dur = currentDuration()
            val sec = actual / 1000.0
            positionSec = if (dur > 0) sec.coerceIn(0.0, dur) else sec.coerceAtLeast(0.0)
        }
        KuraPerf.log(
            "SEEK_APPLY",
            "path=$path reason=START targetMs=$ms actualMs=$actual fast=${VlcPlaybackPolicy.USE_FAST_SEEK} t=+${sinceAttemptMs()}ms",
        )
    }

    private fun refreshVideoTrack(mp: MediaPlayer) {
        val track = runCatching { mp.currentVideoTrack }.getOrNull() ?: return
        val codec = track.codec?.trim()?.uppercase(Locale.ROOT).orEmpty()
        if (codec.isEmpty()) return
        val res = if (track.width > 0 && track.height > 0) " ${track.width}×${track.height}" else ""
        clientVideoTrack = (codec + res).take(60)
    }

    private fun sampleVlcStats() {
        val mp = mediaPlayer ?: return
        if (mp.isReleased || activePath == null) return
        refreshVideoTrack(mp)
        val media = runCatching { mp.media }.getOrNull()
        if (media != null) {
            try {
                val stats = runCatching { media.stats }.getOrNull()
                if (stats != null) {
                    droppedFrames = stats.lostPictures.coerceAtLeast(0).toLong()
                    droppedKnown = true
                } else {
                    droppedKnown = false
                }
            } finally {
                runCatching { media.release() }
            }
        } else {
            droppedKnown = false
        }
    }

    private fun maybeSampleStats() {
        if (activePath == null || ended) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastStatsSampleAt < 1000L) return
        lastStatsSampleAt = now
        sampleVlcStats()
    }

    /* ---------- 选源 / 质量 / 失败回退 ---------- */

    fun qualityOptions(): List<QualityOption> {
        @Suppress("UNUSED_VARIABLE") val revision = app.hlsProbeRevision
        val file = activeFile ?: detail.files.firstOrNull()
        val hls = if (file != null) hlsAvailabilityFor(file) else HlsAvailability.Unavailable("hls-unavailable")
        return PlaybackSourceLogic.qualityOptions(
            current = preference,
            file = file,
            hls = hls,
            capabilities = detail.capabilities,
        )
    }

    /** 详情/文件行预览当前模式下的选源结果 (纯函数, 不触发播放)。 */
    fun previewDecision(file: MediaFile): SourceDecision {
        @Suppress("UNUSED_VARIABLE") val revision = app.hlsProbeRevision
        val hls = hlsAvailabilityFor(file)
        return PlaybackSourceLogic.chooseInitialPath(file, preference, hls)
    }

    fun previewHlsAvailability(file: MediaFile): HlsAvailability = hlsAvailabilityFor(file)

    fun detailCapabilities(): ServerCapabilities? = detail.capabilities

    /** 手动切换质量选项: 强制路径; 保留绝对进度/播放暂停意图/倍速/全屏; 不可用则拒绝。 */
    fun selectPreference(next: PlaybackPreference) {
        if (next == preference) return
        val file = activeFile ?: detail.files.firstOrNull()
        if (file != null) {
            val hls = hlsAvailabilityFor(file)
            val option = PlaybackSourceLogic.qualityOptions(preference, file, hls, detail.capabilities)
                .firstOrNull { it.preference == next }
            if (option != null && !option.enabled) return
        }
        app.playbackPreference = next
        val currentFile = activeFile ?: return
        if (!hasSource) return
        app.config ?: return
        val hls = hlsAvailabilityFor(currentFile)
        val selected = PlaybackSourceLogic.chooseInitialPath(currentFile, next, hls)
        val nextPath = (selected as? SourceDecision.Play)?.path ?: return
        val samePath = nextPath == activePath && errorMessage == null
        attemptedOrder.clear()
        failureReasons.clear()
        markAttempt(nextPath)
        if (samePath) return
        val pos = captureSwitchPosition()
        val auto = playIntent && !ended
        val keepDur = durationSec
        errorMessage = null
        startAttempt(
            file = currentFile,
            path = nextPath,
            startSec = pos,
            autoPlay = auto,
            resetOverride = false,
            keepDurationSec = keepDur,
        )
    }

    private fun handleAttemptError(token: Int, path: SourcePath) {
        if (token != playbackToken || activePath != path) return
        if (attemptFailed) return
        attemptFailed = true
        val file = activeFile ?: return
        val cfg = app.config ?: return
        val failurePos = captureSwitchPosition()
        positionSec = failurePos
        cancelPendingSeek()
        clearSeekTiming()
        // 失败后先停掉旧输入/连接, 再做有界 HTTP 状态探测分类 (libVLC 事件本身不带状态码)。
        val mp = mediaPlayer
        if (mp != null && !mp.isReleased) {
            runCatching { mp.setEventListener(null) }
            runCatching { mp.stop() }
        }
        stopCacheProxy()
        // 探测期间保持「缓冲中」提示, 避免用户误点播放; 探测结束后由回退/最终错误接管。
        isBuffering = true
        isPlaying = false
        abandonAudioFocus()
        mainScope.launch {
            val failure = withContext(Dispatchers.IO) { probeFailure(cfg, file, path) }
            if (token != playbackToken || activePath != path) return@launch
            onAttemptFailure(token, path, failure, failurePos)
        }
    }

    /** 有界 HTTP 探测 (HEAD, 405 时退回 GET Range 0-0); 只取状态码, 不读正文/不记录 URL/token。 */
    private fun probeFailure(cfg: ServerConfig, file: MediaFile, path: SourcePath): PlaybackFailure {
        val url = try {
            URL(authUrl(cfg.baseUrl, cfg.token, PlaybackSourceLogic.playbackPath(file, path, 0.0, null)))
        } catch (_: Exception) {
            return PlaybackFailure(FailureKind.OTHER)
        }
        fun probe(method: String, range: Boolean): Int? {
            val conn = try {
                url.openConnection() as HttpURLConnection
            } catch (_: Exception) {
                return null
            }
            return try {
                conn.requestMethod = method
                conn.connectTimeout = VlcPlaybackPolicy.HTTP_PROBE_TIMEOUT_MS
                conn.readTimeout = VlcPlaybackPolicy.HTTP_PROBE_TIMEOUT_MS
                conn.instanceFollowRedirects = true
                conn.setRequestProperty("User-Agent", "KuraAndroid")
                if (range) conn.setRequestProperty("Range", "bytes=0-0")
                conn.responseCode
            } catch (_: Exception) {
                null
            } finally {
                runCatching { conn.disconnect() }
            }
        }
        val head = probe("HEAD", range = false)
        val code = if (head == 405) probe("GET", range = true) else head
        return PlaybackSourceLogic.classifyProbeFailure(code)
    }

    private fun onAttemptFailure(token: Int, path: SourcePath, failure: PlaybackFailure, failurePos: Double) {
        if (token != playbackToken || activePath != path) return
        val file = activeFile ?: return
        val reason = PlaybackSourceLogic.describeFailure(path, failure)
        failureReasons[path] = reason
        val cfg = app.config
        if (path == SourcePath.HLS && file.hls == null && cfg != null &&
            failure.kind == FailureKind.HTTP &&
            (failure.statusCode == 404 || failure.statusCode == 503 || failure.statusCode == 400)
        ) {
            val code = when (failure.statusCode) {
                400 -> "legacy-hls-400"
                503 -> "legacy-hls-503"
                else -> "legacy-hls-404"
            }
            HlsAvailabilityCache.put(cfg.baseUrl, file, HlsAvailability.Unavailable(code))
            app.markHlsProbeUpdated()
        }
        val hls = hlsAvailabilityFor(file)
        val next = PlaybackSourceLogic.decideFallback(
            current = path,
            failure = failure,
            preference = preference,
            hls = hls,
            attempted = attemptedOrder.toSet(),
        )
        if (next != null) {
            KuraPerf.log(
                "FALLBACK",
                "from=$path to=$next kind=${failure.kind} status=${failure.statusCode} absPos=${KuraPerf.sec(failurePos)}",
            )
            markAttempt(next)
            val auto = playIntent
            val keepDur = durationSec
            errorMessage = null
            startAttempt(
                file = file,
                path = next,
                startSec = failurePos,
                autoPlay = auto,
                resetOverride = false,
                keepDurationSec = keepDur,
            )
            return
        }
        cancelPendingSeek()
        isBuffering = false
        isPlaying = false
        stopCacheProxy()
        errorMessage = if (attemptedOrder.size > 1) {
            PlaybackSourceLogic.combineFailureMessages(attemptedOrder.toList(), failureReasons)
        } else {
            reason
        }
        stopProgressTracking()
        clearAutoHide()
        controlsHidden = false
        abandonAudioFocus()
    }

    /* ---------- 播放控制 ---------- */

    fun togglePlay() {
        if (!hasSource) {
            // 尚未选文件时点中心播放: 与网页版一样播第一个文件 (从头开始)。
            detail.files.firstOrNull()?.let { playFile(it, 0.0) }
            return
        }
        if (errorMessage != null) {
            retry()
            return
        }
        if (activePath == null) return
        val mp = mediaPlayer ?: return
        if (mp.isReleased) return
        val state = runCatching { mp.playerState }.getOrDefault(VlcPlaybackPolicy.PLAYER_STATE_NOTHING_SPECIAL)
        if (ended || state == VlcPlaybackPolicy.PLAYER_STATE_ENDED) {
            restartFromZero()
            return
        }
        val wantsPlay = playIntent && (isPlaying ||
            state == VlcPlaybackPolicy.PLAYER_STATE_PLAYING ||
            state == VlcPlaybackPolicy.PLAYER_STATE_BUFFERING ||
            state == VlcPlaybackPolicy.PLAYER_STATE_OPENING)
        if (wantsPlay) {
            playIntent = false
            if (isPlaying) runCatching { mp.pause() }
            abandonAudioFocus()
        } else {
            playIntent = true
            requestAudioFocus()
            runCatching { mp.play() }
        }
        showControls()
        updateFromPlayer()
    }

    private fun restartFromZero() {
        val file = activeFile ?: return
        // 播放结束后重播: 服务端已记 finished=true, 这里必须立刻重新置回 false。
        val latest = detail.files.firstOrNull { it.id == file.id }
        val reset = ended || lastSavedFinished == true ||
            latest?.progress?.finished == true || file.progress?.finished == true
        beginNewPlayback(
            file = file,
            startSec = 0.0,
            autoPlay = true,
            resetOverride = reset,
            flushPrevious = false,
            keepAttempts = false,
        )
    }

    /** 播放出错后重试: 从最后已知位置 (通常就是出错点) 重新选择/起播 (新会话)。 */
    fun retry() {
        val file = activeFile ?: return
        val dur = currentDuration()
        val raw = if (positionSec.isFinite()) positionSec else 0.0
        val start = if (dur > 0) PlaybackLogic.clampSeekTarget(raw, dur) else raw.coerceAtLeast(0.0)
        beginNewPlayback(
            file = file,
            startSec = start,
            autoPlay = true,
            resetOverride = false,
            flushPrevious = false,
            keepAttempts = false,
            keepDurationSec = if (dur > 0) dur else 0.0,
        )
    }

    private fun cancelPendingSeek() {
        pendingSeekJob?.cancel()
        pendingSeekJob = null
        pendingSeekState.clear()
        pendingSeekPreview = null
        // 未下发的合并提交也是待提交意图: 重开播/失败/离开/退后台等复位点一并丢弃。
        commitSeekJob?.cancel()
        commitSeekJob = null
        commitSeekTarget = null
    }

    private fun schedulePendingSeek() {
        pendingSeekJob?.cancel()
        val token = playbackToken
        pendingSeekJob = mainScope.launch {
            delay(PlaybackLogic.SEEK_COALESCE_MS)
            pendingSeekJob = null
            if (token != playbackToken || !hasSource || activePath == null) {
                pendingSeekState.clear()
                pendingSeekPreview = null
                return@launch
            }
            val taken = pendingSeekState.take() ?: return@launch
            pendingSeekPreview = null
            if (currentDuration() > 0) seekTo(taken.first, wasPlaying = taken.second)
        }
    }

    /** 连续 ±10s: libVLC 不暴露前方缓冲区间, 一律 200ms 合并后只提交一次快速/关键帧 seek。 */
    fun seekBy(deltaSec: Double) {
        if (!hasSource || activePath == null) return
        val mp = mediaPlayer ?: return
        if (mp.isReleased) return
        val duration = currentDuration()
        if (!duration.isFinite() || duration <= 0) return
        if (scrubTarget != null || timelinePreview != null) return
        val current = currentAbsPosition()
        val playing = if (ended) true else playIntent
        val result = pendingSeekState.next(deltaSec, current, duration, buffered = false, playing = playing)
        if (result.immediate) {
            pendingSeekJob?.cancel()
            pendingSeekJob = null
            pendingSeekPreview = null
            seekTo(result.target, wasPlaying = result.wasPlaying)
            showControls()
            return
        }
        pendingSeekPreview = result.target
        schedulePendingSeek()
        showControls()
    }

    fun seekTo(target: Double, wasPlaying: Boolean? = null) {
        cancelPendingSeek()
        if (activePath == null) return
        val mp = mediaPlayer ?: return
        if (mp.isReleased) return
        val duration = currentDuration()
        if (duration <= 0) return
        // 画面横拖进行中不接受其它入口的 seek, 松手时 finishGestureScrub 已先清掉 scrubbing。
        if (scrubTarget != null) return
        val clamped = PlaybackLogic.clampSeekTarget(target, duration)
        val state = runCatching { mp.playerState }.getOrDefault(VlcPlaybackPolicy.PLAYER_STATE_NOTHING_SPECIAL)
        val wasEnded = ended || state == VlcPlaybackPolicy.PLAYER_STATE_ENDED
        val currentAbs = currentAbsPosition()
        KuraPerf.log(
            "SEEK_REQUEST",
            "path=$activePath target=${KuraPerf.sec(clamped)} current=${KuraPerf.sec(currentAbs)}" +
                " ended=$wasEnded fast=${VlcPlaybackPolicy.USE_FAST_SEEK}",
        )
        if (wasEnded) {
            val file = activeFile ?: return
            val reset = if (clamped <= 0.0) {
                lastSavedFinished == true || file.progress?.finished == true
            } else {
                null
            }
            beginNewPlayback(
                file = file,
                startSec = clamped,
                autoPlay = wasPlaying ?: true,
                resetOverride = reset,
                flushPrevious = false,
                keepAttempts = false,
            )
            return
        }
        val resume = wasPlaying ?: playIntent
        // 连续提交合并: 离上一次下发太近时不马上打内核, 并入最新目标等窗口末提交一次;
        // 窗口过后重入 seekTo 时间距已满足, 自然落到真实下发。
        val nowMs = SystemClock.elapsedRealtime()
        if (lastSeekApplyAtMs > 0L && nowMs - lastSeekApplyAtMs < PlaybackLogic.SEEK_COMMIT_MERGE_MS) {
            commitSeekTarget = clamped
            commitSeekWasPlaying = resume
            commitSeekJob?.cancel()
            commitSeekJob = mainScope.launch {
                delay(PlaybackLogic.SEEK_COMMIT_MERGE_MS)
                val pending = commitSeekTarget
                commitSeekTarget = null
                if (pending != null) seekTo(pending, commitSeekWasPlaying)
            }
            KuraPerf.log(
                "SEEK_MERGED",
                "path=$activePath target=${KuraPerf.sec(clamped)} gapMs=${nowMs - lastSeekApplyAtMs}",
            )
            timelinePreview = null
            showControls()
            return
        }
        val targetMs = VlcPlaybackPolicy.seekTimeMs(clamped, duration)
        lastSeekApplyAtMs = SystemClock.elapsedRealtime()
        armSeekTiming(clamped)
        pushCachePosition(clamped, duration, "SEEK", force = true)
        if (!mediaReady || !pendingStartApplied) {
            // 媒体还没就绪: 记下目标, 等 Playing/TimeChanged/LengthChanged 后应用。
            pendingStartMs = targetMs
            pendingStartApplied = false
            positionSec = clamped
            KuraPerf.log("SEEK_APPLY", "path=$activePath targetMs=$targetMs reason=QUEUED")
        } else {
            val actual = runCatching { mp.setTime(targetMs, VlcPlaybackPolicy.USE_FAST_SEEK) }.getOrDefault(-1L)
            if (actual >= 0) {
                val sec = actual / 1000.0
                positionSec = if (duration > 0) sec.coerceIn(0.0, duration) else sec.coerceAtLeast(0.0)
            } else {
                pendingStartMs = targetMs
                pendingStartApplied = false
                positionSec = clamped
            }
            KuraPerf.log(
                "SEEK_APPLY",
                "path=$activePath targetMs=$targetMs actualMs=$actual fast=${VlcPlaybackPolicy.USE_FAST_SEEK}",
            )
        }
        timelinePreview = null
        if (resume) {
            playIntent = true
            if (!mp.isPlaying) {
                requestAudioFocus()
                runCatching { mp.play() }
            }
        } else {
            playIntent = false
            if (mp.isPlaying) runCatching { mp.pause() }
            abandonAudioFocus()
        }
        updateFromPlayer()
        scheduleSeekSave()
        showControls()
    }

    fun cycleSpeed() {
        val rates = listOf(1f, 1.25f, 1.5f, 2f)
        val idx = rates.indexOf(rate)
        rate = rates[(idx + 1) % rates.size]
        val mp = mediaPlayer
        if (mp != null && !mp.isReleased) {
            runCatching { mp.setRate(rate) }
        }
    }

    /* ---------- 画面手势 ---------- */

    fun onTap() {
        if (controlsHidden) {
            showControls()
        } else if (canHideControls()) {
            hideControlsNow()
        } else {
            showControls()
        }
    }

    fun onDoubleTap() {
        togglePlay()
        showControls()
    }

    fun beginScrub(startAbs: Double, wasPlaying: Boolean) {
        falseEndRecoveryUsed = false
        cancelPendingSeek()
        scrubStartAbs = startAbs
        scrubWasPlaying = wasPlaying
        scrubTarget = startAbs
        timelinePreview = null
        hudFadeJob?.cancel()
        hudFadeJob = null
        hudFading = false
        seekHud = SeekHudState(startAbs, startAbs, currentDuration())
        clearAutoHide()
        controlsHidden = false
    }

    fun updateScrub(target: Double) {
        scrubTarget = target
        seekHud = SeekHudState(target, scrubStartAbs, currentDuration())
        hudFading = false
    }

    fun endScrub(commit: Boolean) {
        val target = scrubTarget
        val wasPlaying = scrubWasPlaying
        scrubTarget = null
        scrubWasPlaying = false
        if (!commit) {
            clearHud(immediate = true)
            showControls()
            return
        }
        if (target != null && currentDuration() > 0) {
            // 松手后 HUD 短暂保留 ~250ms 淡出
            hudFading = true
            hudFadeJob?.cancel()
            hudFadeJob = mainScope.launch {
                delay(PlaybackLogic.HUD_FADE_MS)
                seekHud = null
                hudFading = false
            }
            seekTo(target, wasPlaying = wasPlaying)
        } else {
            clearHud(immediate = true)
            showControls()
        }
    }

    private fun clearHud(immediate: Boolean) {
        hudFadeJob?.cancel()
        hudFadeJob = null
        if (immediate) {
            seekHud = null
            hudFading = false
        }
    }

    /* ---------- 时间轴拖动 ---------- */

    fun beginTimelineDrag() {
        val duration = currentDuration()
        if (duration <= 0) return
        falseEndRecoveryUsed = false
        cancelPendingSeek()
        val wasPlaying = playIntent && !ended && errorMessage == null
        // 按下/移动只更新预览, 不实际 seek; 松手时真实定位一次, 取消零次。
        timelineDragState.begin(currentAbsPosition(), wasPlaying)
        timelinePreview = timelineDragState.preview
        clearAutoHide()
        controlsHidden = false
    }

    fun updateTimelineDrag(ratio: Double) {
        val duration = currentDuration()
        if (duration <= 0) return
        val preview = timelineDragState.update(ratio, duration) ?: return
        timelinePreview = preview
    }

    fun endTimelineDrag() {
        val duration = currentDuration()
        val commit = timelineDragState.commit(duration)
        timelinePreview = null
        if (commit == null) {
            showControls()
            return
        }
        seekTo(commit.target, wasPlaying = commit.wasPlaying)
    }

    fun cancelTimelineDrag() {
        timelineDragState.cancel()
        timelinePreview = null
        showControls()
    }

    /* ---------- 控制层显隐 ---------- */

    fun canHideControls(): Boolean =
        isPlayingNow && errorMessage == null && !isBuffering &&
            scrubTarget == null && timelinePreview == null

    fun clearAutoHide() {
        autoHideJob?.cancel()
        autoHideJob = null
    }

    /** 显示控制层并按需重新计时 3s; 暂停/缓冲/错误/拖动时只显示不隐藏。 */
    fun showControls() {
        controlsHidden = false
        clearAutoHide()
        if (!canHideControls()) return
        autoHideJob = mainScope.launch {
            delay(PlaybackLogic.CONTROLS_AUTOHIDE_MS)
            autoHideJob = null
            if (canHideControls()) controlsHidden = true
        }
    }

    private fun hideControlsNow() {
        if (!canHideControls()) return
        clearAutoHide()
        controlsHidden = true
    }

    /* ---------- 全屏 / 横屏 ---------- */

    fun toggleFullscreen() {
        if (fullscreen) exitFullscreen() else enterFullscreen()
    }

    fun enterFullscreen() {
        if (fullscreen) return
        fullscreen = true
        val act = activity ?: return
        act.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        val window = act.window
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
        showControls()
    }

    fun exitFullscreen() {
        if (!fullscreen) return
        fullscreen = false
        val act = activity ?: return
        act.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        val window = act.window
        WindowCompat.getInsetsController(window, window.decorView)
            .show(WindowInsetsCompat.Type.systemBars())
        showControls()
    }

    /* ---------- 外部播放器 ---------- */

    fun openExternally(): Boolean {
        val file = activeFile ?: detail.files.firstOrNull() ?: return false
        val cfg = app.config ?: return false
        val url = authUrl(cfg.baseUrl, cfg.token, "/video/${file.id}")
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    /* ---------- 进度保存 ---------- */

    private fun maybePeriodicSave() {
        if (!tracking || !readyForProgress) return
        if (scrubTarget != null || timelinePreview != null || pendingSeekState.target != null) return
        if (!isPlaying || ended) return
        if (System.currentTimeMillis() - lastSaveAt < PlaybackLogic.SAVE_INTERVAL_MS) return
        saveCurrentProgress(force = false)
    }

    private fun saveCurrentProgress(force: Boolean = false, finished: Boolean? = null): Boolean {
        val file = activeFile ?: return false
        if (!tracking || !readyForProgress) return false
        val duration = currentDuration()
        if (!duration.isFinite() || duration <= 0) return false
        val mp = mediaPlayer
        val stateEnded = ended ||
            (mp != null && !mp.isReleased && runCatching { mp.playerState }.getOrDefault(-1) == VlcPlaybackPolicy.PLAYER_STATE_ENDED)
        val mpTime = if (mp != null && !mp.isReleased) runCatching { mp.time }.getOrDefault(-1L) else -1L
        var pos = when {
            ended || stateEnded -> duration
            // READY 后信播放器实际时间; 时间还没回报 (>0) 时保留请求起点/seek 目标, 不写 0。
            readyForProgress && mpTime > 0 -> mpTime / 1000.0
            else -> positionSec
        }
        if (!pos.isFinite() || pos < 0) pos = 0.0
        pos = pos.coerceIn(0.0, duration)
        val finishedFlag = PlaybackLogic.resolveFinished(pos, duration, finished)
        if (PlaybackLogic.shouldSuppressSaveForManualMark(manualFinishedOverride, finishedFlag)) {
            lastSaveAt = System.currentTimeMillis()
            return false
        }
        if (!PlaybackLogic.shouldSaveProgress(lastSavedPos, lastSavedFinished, pos, finishedFlag, force)) {
            return false
        }
        lastSavedPos = pos
        lastSavedFinished = finishedFlag
        lastSaveAt = System.currentTimeMillis()
        detail.postProgress(file.id, pos, duration, finishedFlag)
        // 自动 finished=true 保存通过后清除手动覆盖, 避免影响后续重播/生命周期恢复。
        if (finishedFlag) manualFinishedOverride = null
        return true
    }

    private fun flushProgress(force: Boolean = true, finished: Boolean? = null): Boolean {
        if (!tracking || activeFile == null) return false
        if (!readyForProgress) return false
        seekSaveJob?.cancel()
        seekSaveJob = null
        val mp = mediaPlayer
        val endedNow = ended || (mp != null && !mp.isReleased &&
            runCatching { mp.playerState }.getOrDefault(-1) == VlcPlaybackPolicy.PLAYER_STATE_ENDED)
        return saveCurrentProgress(
            force = force,
            finished = if (endedNow) true else finished,
        )
    }

    private fun stopProgressTracking() {
        seekSaveJob?.cancel()
        seekSaveJob = null
        tracking = false
        readyForProgress = false
        lastSavedPos = null
        lastSavedFinished = null
        resetFinishedOnStart = false
        manualFinishedOverride = null
    }

    /** 从头重播已看文件: 源可播放后立刻保存 position=0, finished=false, 清掉「已看」。 */
    private fun maybeResetFinishedOnStart() {
        if (!tracking || !resetFinishedOnStart || !readyForProgress) return
        val file = activeFile ?: return
        val duration = currentDuration()
        if (!duration.isFinite() || duration <= 0) return
        resetFinishedOnStart = false
        lastSavedPos = 0.0
        lastSavedFinished = false
        lastSaveAt = System.currentTimeMillis()
        detail.postProgress(file.id, 0.0, duration, false)
    }

    private fun scheduleSeekSave() {
        if (!tracking || !readyForProgress) return
        seekSaveJob?.cancel()
        seekSaveJob = mainScope.launch {
            delay(PlaybackLogic.SEEK_SAVE_DELAY_MS)
            seekSaveJob = null
            if (!tracking || !readyForProgress) return@launch
            if (scrubTarget != null || timelinePreview != null || pendingSeekState.target != null) return@launch
            saveCurrentProgress(force = true)
        }
    }

    private fun updateFromPlayer() {
        if (activePath == null) return
        val mp = mediaPlayer ?: return
        if (mp.isReleased) return
        if (!ended && errorMessage == null) {
            val playing = runCatching { mp.isPlaying }.getOrDefault(false)
            if (playing != isPlaying) isPlaying = playing
        }
    }

    /* ---------- Activity 生命周期 ---------- */

    /** 离开详情前调用: 保存最后位置后停止跟踪, 避免 dispose 时重复 POST。 */
    fun flushBeforeLeave() {
        cancelPendingSeek()
        timelineDragState.cancel()
        timelinePreview = null
        flushProgress(force = true)
        stopProgressTracking()
        clearAutoHide()
        clearHud(immediate = true)
    }

    fun onHostStop() {
        if (releasedByStop) return
        cancelPendingSeek()
        timelineDragState.cancel()
        timelinePreview = null
        flushProgress(force = true)
        resumePositionAfterStop = captureSwitchPosition()
        wasPlayingBeforeStop = !ended && playIntent && errorMessage == null
        manualOverrideBeforeStop = manualFinishedOverride
        stopProgressTracking()
        clearPlaybackInfo()
        clearAutoHide()
        clearHud(immediate = true)
        scrubTarget = null
        selectionJob?.cancel()
        selectionJob = null
        // 释放播放器前让所有旧 attempt 回调失效
        playbackToken += 1
        releasedByStop = true
        releasePlayer()
        hasSource = false
    }

    fun onHostStart() {
        if (!releasedByStop) return
        releasedByStop = false
        cancelPendingSeek()
        manualFinishedOverride = manualOverrideBeforeStop
        manualOverrideBeforeStop = null
        val file = activeFile ?: return
        if (detail.item == null) return
        val keepDur = durationSec
        val path = activePath
        if (path != null) {
            // 同一会话恢复: 沿用已选路径与尝试记录, 避免跨生命周期重置回退计数/来回切。
            startAttempt(
                file = file,
                path = path,
                startSec = resumePositionAfterStop,
                autoPlay = wasPlayingBeforeStop,
                resetOverride = false,
                keepDurationSec = keepDur,
            )
        } else {
            beginNewPlayback(
                file = file,
                startSec = resumePositionAfterStop,
                autoPlay = wasPlayingBeforeStop,
                resetOverride = false,
                flushPrevious = false,
                keepAttempts = true,
                keepDurationSec = keepDur,
            )
        }
    }

    fun onHostDispose() {
        selectionJob?.cancel()
        selectionJob = null
        cancelPendingSeek()
        timelineDragState.cancel()
        timelinePreview = null
        playbackToken += 1
        flushProgress(force = true)
        stopProgressTracking()
        clearPlaybackInfo()
        clearAutoHide()
        clearHud(immediate = true)
        if (fullscreen) exitFullscreen()
        releasePlayer()
        mainScope.cancel()
    }
}
