package com.kura.remote.player

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.annotation.OptIn
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MediaSource
import com.kura.remote.AppState
import com.kura.remote.data.KuraApi
import com.kura.remote.data.MediaFile
import com.kura.remote.data.ServerPlaybackInfo
import com.kura.remote.logic.DeviceDecodeProfile
import com.kura.remote.logic.DiagnosticsRow
import com.kura.remote.logic.FailureKind
import com.kura.remote.logic.HlsAvailability
import com.kura.remote.logic.HlsAvailabilityCache
import com.kura.remote.logic.PlaybackBufferPolicy
import com.kura.remote.logic.PlaybackDiagnostics
import com.kura.remote.logic.PlaybackDiagnosticsInput
import com.kura.remote.logic.PlaybackFailure
import com.kura.remote.logic.PlaybackLogic
import com.kura.remote.logic.PlaybackPreference
import com.kura.remote.logic.PlaybackSourceLogic
import com.kura.remote.logic.QualityOption
import com.kura.remote.logic.SourceDecision
import com.kura.remote.logic.SourcePath
import com.kura.remote.logic.authUrl
import com.kura.remote.state.DetailState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

data class SeekHudState(
    val target: Double,
    val startAbs: Double,
    val duration: Double,
)

/**
 * 原生播放器控制器: 包装 Media3 ExoPlayer。
 *
 * 播放源 (ADR 0016 + 播放优化阶段 1):
 * - 默认自动模式按本机 MediaCodec 真实解码能力 + 容器/音频/媒体信息选源, 兼容原画优先;
 *   设备解不了且 HLS 可用 (或旧端可尝试) 才走 `/hls/:id/index.m3u8` (H.264 High 4.2 + AAC, 2s 分段)。
 * - 自动模式下: 原画解码/解析失败且 HLS 可用 → 切兼容转码; HLS 失败 (含 404/503) → 回原画;
 *   单次会话每条路径最多尝试一次, 网络错误不来回切; 旧回调由 attempt token 隔离。
 * - 手动质量选择 (自动(推荐)/原画直连/兼容转码) 强制所选路径, 不自动切换; 不可用会给出原因。
 * - 切换源保留绝对进度、原播放/暂停意图、倍速、全屏; 未 READY 的续播失败不回写虚假进度。
 * - ExoPlayer 缓冲: min 30s / max 120s / 起播 2s / 重缓冲 4s / 30s 回看缓冲 (ADR 0023,
 *   参数在 PlaybackBufferPolicy 纯 Kotlin 常量并单测锁定)。HLS 2s 一段: 首段转完即可达标起播,
 *   重缓冲后攒 2 段 (4s) 再继续; 旧电脑端 4s 一段也能用同一门槛 (首段 4s 过 2s, 重缓冲一段过 4s)。
 *   LoadControl 是播放器级的, HlsMediaSource 与直连源都走同一套; 回看缓冲只用已读入样本,
 *   从关键帧保留 30s, 小幅后退不重新请求/不额外转码。
 * - UA 设为 KuraAndroid; 明文 HTTP 依赖 Manifest 的 usesCleartextTraffic。
 * - 进度语义与网页版/ADR 0014 同口径: 约每 5s、暂停、seek 去抖 400ms、播完、离开/onStop 都保存;
 *   已看 = finished=true 或 >=95%; 从头重播已看文件在 READY 后立刻置 finished=false。
 * - 生命周期: onStop/销毁保存进度并 release ExoPlayer, onStart 在刚被停止释放过时按原位置重建,
 *   避免后台占用解码器/网络。
 * - 所有保存失败静默, 绝不打断播放; token 只出现在播放 URL, 不写日志/异常文案。
 */
@OptIn(UnstableApi::class)
class PlayerController(
    private val context: Context,
    private val activity: Activity?,
    private val app: AppState,
    private val detail: DetailState,
) {
    private val mainScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    var player by mutableStateOf<ExoPlayer?>(null)
        private set
    var activeFile by mutableStateOf<MediaFile?>(null)
        private set
    var hasSource by mutableStateOf(false)
        private set
    var playbackState by mutableStateOf(Player.STATE_IDLE)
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
    /** 保留字段兼容 UI/旧逻辑: 实际是否 HLS。 */
    var activeUsesHls by mutableStateOf(false)
        private set
    /** 本机解码能力快照; 控制器创建后即在后台加载, 不阻塞主线程。 */
    var deviceProfile by mutableStateOf<DeviceDecodeProfile?>(null)
        private set
    /** 当前播放会话的服务端只读诊断 (旧端/未拉取时为 null)。 */
    var serverPlaybackInfo by mutableStateOf<ServerPlaybackInfo?>(null)
        private set
    /** ExoPlayer 实际初始化的视频解码器名 (系统提供; 未起播为 null)。 */
    var clientDecoderName by mutableStateOf<String?>(null)
        private set
    var droppedFrames by mutableStateOf(0L)
        private set
    var rebufferCount by mutableStateOf(0)
        private set
    var bandwidthEstimateBps by mutableStateOf(0L)
        private set

    val preference: PlaybackPreference
        get() = app.playbackPreference

    val qualityLabel: String
        get() = PlaybackSourceLogic.qualityPillLabel(preference, activePath)

    private var hlsSourceFactory: HlsMediaSource.Factory? = null
    private var defaultSourceFactory: DefaultMediaSourceFactory? = null
    private var activeListener: Player.Listener? = null
    private var selectionJob: Job? = null
    /** 每次真正落到播放器的尝试自增; 旧源/旧回调 token 不匹配一律丢弃。 */
    private var playbackToken = 0
    /** 当前会话已尝试过的路径 (按尝试顺序) 与各路径最近失败原因。 */
    private val attemptedOrder = ArrayList<SourcePath>()
    private val failureReasons = HashMap<SourcePath, String>()
    /** 最近一次播放意图 (缓冲中/出错前 playWhenReady), 切换源时保留播放/暂停态。 */
    private var playIntent = false

    private var tracking = false
    private var readyForProgress = false
    private var lastSavedPos: Double? = null
    private var lastSavedFinished: Boolean? = null
    private var lastSaveAt = 0L
    private var resetFinishedOnStart = false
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

    private var releasedByStop = false
    private var resumePositionAfterStop = 0.0
    private var wasPlayingBeforeStop = false

    /** 网页口径的「正在播放」: 已起播且未暂停 (缓冲中 playWhenReady 仍为 true)。 */
    val isPlayingNow: Boolean
        get() = hasSource && !ended && (isPlaying || player?.playWhenReady == true)

    fun currentDuration(): Double {
        val d = durationSec
        if (d.isFinite() && d > 0) return d
        val fallback = activeFile?.durationSec ?: 0.0
        return if (fallback.isFinite() && fallback > 0) fallback else 0.0
    }

    /** 画面上显示的绝对秒: 拖动/连续 ±10 预览优先于播放器当前位置。 */
    fun displayPosition(): Double = timelinePreview ?: scrubTarget ?: pendingSeekPreview ?: positionSec

    /** 当前实际播放位置 (scrub 起点)。 */
    fun currentAbsPosition(): Double {
        if (ended) return currentDuration()
        val p = player
        val raw = if (readyForProgress && p != null && playbackState != Player.STATE_IDLE && p.currentPosition > 0L) {
            p.currentPosition / 1000.0
        } else {
            positionSec
        }
        val dur = currentDuration()
        val finite = if (raw.isFinite()) raw else positionSec
        return if (dur > 0) finite.coerceIn(0.0, dur) else finite.coerceAtLeast(0.0)
    }

    init {
        mainScope.launch {
            while (isActive) {
                updateFromPlayer()
                maybePeriodicSave()
                delay(150)
            }
        }
        // 预热本机解码能力 (后台线程, 单次缓存): 详情文案与首次起播不用等主线程。
        mainScope.launch {
            val loaded = AndroidDecodeCapabilities.load(context)
            if (deviceProfile == null) deviceProfile = loaded
        }
    }

    private fun isCurrentAttempt(token: Int, path: SourcePath): Boolean =
        token == playbackToken && activePath == path

    private fun createAttemptListener(token: Int, path: SourcePath): Player.Listener =
        object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (!isCurrentAttempt(token, path)) return
                playbackState = state
                when (state) {
                    Player.STATE_BUFFERING -> {
                        if (hasStartedPlayback) rebufferCount += 1
                        isBuffering = true
                        showControls()
                    }
                    Player.STATE_READY -> {
                        isBuffering = false
                        updateFromPlayer()
                        if (tracking) readyForProgress = true
                        maybeResetFinishedOnStart()
                        showControls()
                    }
                    Player.STATE_ENDED -> {
                        isBuffering = false
                        isPlaying = false
                        ended = true
                        playIntent = false
                        // 播放结束: 记 finished=true (即使当前绝对时间略低于 duration)。
                        flushProgress(force = true, finished = true)
                        stopProgressTracking()
                        clearAutoHide()
                        controlsHidden = false
                    }
                    Player.STATE_IDLE -> {
                        isBuffering = false
                        isPlaying = false
                    }
                }
                updateFromPlayer()
            }

            override fun onIsPlayingChanged(playing: Boolean) {
                if (!isCurrentAttempt(token, path)) return
                isPlaying = playing
                val p = player
                if (playing) {
                    hasStartedPlayback = true
                    playIntent = true
                    showControls()
                } else {
                    if (p != null && !p.playWhenReady) playIntent = false
                    // 只有真正暂停 (playWhenReady=false) 才落盘; 缓冲中不算暂停。
                    if (!ended && p != null && !p.playWhenReady && playbackState == Player.STATE_READY) {
                        if (pendingSeekState.target != null) {
                            // 暂停前先落定待提交的 ±10 目标 (保持暂停), 不把旧位置写进进度。
                            flushPendingSeek(wasPlayingOverride = false)
                            scheduleSeekSave()
                        } else {
                            flushProgress(force = true)
                        }
                    }
                    showControls()
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (!isCurrentAttempt(token, path)) return
                handleAttemptError(token, path, error)
            }
        }

    private fun ensurePlayer(): ExoPlayer {
        val existing = player
        if (existing != null) return existing
        val httpFactory = DefaultHttpDataSource.Factory()
            .setUserAgent("KuraAndroid")
            .setConnectTimeoutMs(8000)
            // HLS 分片服务端会预取, 缓存命中是毫秒级; 首段要等 ffmpeg 现转 ~1~2s, 读超时给宽一点
            .setReadTimeoutMs(20000)
            .setAllowCrossProtocolRedirects(true)
        val mediaSourceFactory = DefaultMediaSourceFactory(httpFactory)
        defaultSourceFactory = mediaSourceFactory
        // 显式 HlsMediaSource: 不依赖 DefaultMediaSourceFactory 对 .m3u8 的后缀推断
        hlsSourceFactory = HlsMediaSource.Factory(httpFactory)
        val buffer = PlaybackBufferPolicy.loadControlConfig
        val loadControl = DefaultLoadControl.Builder()
            // min 30s / max 120s / 起播 2s / 重缓冲 4s / 回看 30s (见 PlaybackBufferPolicy 口径说明)。
            .setBufferDurationsMs(
                buffer.minBufferMs,
                buffer.maxBufferMs,
                buffer.bufferForPlaybackMs,
                buffer.bufferForPlaybackAfterRebufferMs,
            )
            .setBackBuffer(buffer.backBufferMs, buffer.retainBackBufferFromKeyframe)
            .setPrioritizeTimeOverSizeThresholds(buffer.prioritizeTimeOverSizeThresholds)
            .build()
        val exo = ExoPlayer.Builder(context.applicationContext)
            .setMediaSourceFactory(mediaSourceFactory)
            .setLoadControl(loadControl)
            .build()
        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
            .build()
        exo.setAudioAttributes(audioAttributes, true)
        exo.setPlaybackSpeed(rate)
        exo.addAnalyticsListener(object : AnalyticsListener {
            override fun onVideoDecoderInitialized(
                eventTime: AnalyticsListener.EventTime,
                decoderName: String,
                initializedTimestampMs: Long,
                initializationDurationMs: Long,
            ) {
                if (!hasSource || activePath == null) return
                clientDecoderName = decoderName.replace(Regex("[\\r\\n\\t]"), " ").trim().take(80)
            }

            override fun onDroppedVideoFrames(eventTime: AnalyticsListener.EventTime, droppedFrames: Int, elapsedMs: Long) {
                if (!hasSource || activePath == null) return
                if (droppedFrames > 0) {
                    this@PlayerController.droppedFrames += droppedFrames.toLong()
                }
            }

            override fun onBandwidthEstimate(
                eventTime: AnalyticsListener.EventTime,
                totalLoadTimeMs: Int,
                totalBytesLoaded: Long,
                bitrateEstimate: Long,
            ) {
                if (!hasSource || activePath == null) return
                if (bitrateEstimate > 0) bandwidthEstimateBps = bitrateEstimate
            }
        })
        player = exo
        return exo
    }

    private fun releasePlayer() {
        val p = player
        val listener = activeListener
        activeListener = null
        player = null
        hlsSourceFactory = null
        defaultSourceFactory = null
        if (p != null) {
            try {
                if (listener != null) p.removeListener(listener)
                p.stop()
                p.clearMediaItems()
                p.release()
            } catch (_: Exception) {
                // release 失败不影响退出
            }
        }
        isPlaying = false
        isBuffering = false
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

    private fun hlsAvailabilityFor(file: MediaFile): HlsAvailability {
        val cfg = app.config
        val cached = cfg?.let { HlsAvailabilityCache.get(it.baseUrl, file) }
        return PlaybackSourceLogic.resolveHlsAvailability(file, detail.capabilities, cached)
    }

    private fun detachCurrentListener(p: ExoPlayer): Player.Listener? {
        val listener = activeListener
        activeListener = null
        if (listener != null) p.removeListener(listener)
        return listener
    }

    private fun markAttempt(path: SourcePath) {
        if (path !in attemptedOrder) attemptedOrder.add(path)
    }

    private fun resetDiagnosticsAttempt() {
        playbackInfoJob?.cancel()
        playbackInfoJob = null
        serverPlaybackInfo = null
        clientDecoderName = null
        droppedFrames = 0L
        rebufferCount = 0
        bandwidthEstimateBps = 0L
        hasStartedPlayback = false
        currentSessionId = null
    }

    private fun newSessionId(): String =
        "a" + java.util.UUID.randomUUID().toString().replace("-", "").take(24)

    /** 播放信息面板打开时低频刷新 (只读端点; 旧端 404 静默为 null)。 */
    fun refreshPlaybackInfo() {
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

    fun diagnosticsRows(): List<DiagnosticsRow> {
        val bufferedAhead = if (hasSource && activePath != null) {
            (bufferedPositionSec - currentAbsPosition()).coerceAtLeast(0.0)
        } else {
            0.0
        }
        return PlaybackDiagnostics.buildRows(
            PlaybackDiagnosticsInput(
                activePath = activePath,
                hasSource = hasSource,
                serverInfo = serverPlaybackInfo,
                fileMedia = activeFile?.media,
                clientDecoderName = clientDecoderName,
                bufferedSec = bufferedAhead,
                droppedFrames = droppedFrames,
                droppedKnown = true,
                rebufferCount = rebufferCount,
                bandwidthEstimateBps = bandwidthEstimateBps,
            ),
        )
    }

    /** 新建一次播放会话: 选择源 (可能异步等一次设备能力探测) 后起播。 */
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
        cancelPendingSeek()
        timelineDragState.cancel()
        if (flushPrevious) flushProgress(force = true)
        selectionJob?.cancel()
        selectionJob = null
        val token = ++playbackToken
        player?.let { detachCurrentListener(it) }
        try {
            player?.stop()
        } catch (_: Exception) {
        }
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
        activeUsesHls = false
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
            val dev = deviceProfile ?: AndroidDecodeCapabilities.load(context).also { deviceProfile = it }
            if (token != playbackToken) return@launch
            val selected = PlaybackSourceLogic.chooseInitialPath(
                file = file,
                preference = app.playbackPreference,
                device = dev,
                hls = hlsAvailabilityFor(file),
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
                    // 强制模式目标不可用 (UI 已禁用, 这里兜底不启动播放器)。
                    hasSource = false
                    isBuffering = false
                    isPlaying = false
                    errorMessage = PlaybackSourceLogic.hlsUnavailableMessage(selected.reasonCode, detail.capabilities)
                    stopProgressTracking()
                }
            }
        }
    }

    /** 真正把某条路径落到 ExoPlayer; 每次尝试自增 token 隔离旧源回调。 */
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
        val p = ensurePlayer()
        playbackToken += 1
        val token = playbackToken
        detachCurrentListener(p)
        try {
            p.stop()
        } catch (_: Exception) {
        }
        p.clearMediaItems()

        resetDiagnosticsAttempt()
        currentSessionId = newSessionId()
        activePath = path
        activeUsesHls = path == SourcePath.HLS
        hasSource = true
        errorMessage = null
        ended = false
        isBuffering = true
        isPlaying = false
        val start = if (startSec.isFinite() && startSec > 0) startSec else 0.0
        positionSec = start
        if (keepDurationSec > 0) {
            durationSec = keepDurationSec
        } else {
            durationSec = file.durationSec?.takeIf { it.isFinite() && it > 0 } ?: 0.0
        }
        bufferedPositionSec = 0.0
        playIntent = autoPlay

        val url = authUrl(
            cfg.baseUrl,
            cfg.token,
            PlaybackSourceLogic.playbackPath(file, path, start, currentSessionId),
        )
        val mediaItem = MediaItem.fromUri(url)
        val source: MediaSource? = if (path == SourcePath.HLS) {
            hlsSourceFactory?.createMediaSource(mediaItem)
        } else {
            defaultSourceFactory?.createMediaSource(mediaItem)
        }
        if (source != null) {
            p.setMediaSource(source, (start * 1000).toLong())
        } else {
            p.setMediaItem(mediaItem, (start * 1000).toLong())
        }
        p.setPlaybackSpeed(rate)
        p.playWhenReady = autoPlay
        val listener = createAttemptListener(token, path)
        activeListener = listener
        p.addListener(listener)
        p.prepare()
        // stop() 可能同步触发 IDLE 回调把缓冲提示清掉, prepare 之后重新置位。
        isBuffering = true

        tracking = true
        readyForProgress = false
        lastSavedPos = null
        lastSavedFinished = null
        lastSaveAt = System.currentTimeMillis()
        resetFinishedOnStart = resetOverride ?: (file.progress?.finished == true && start <= 0.0)
        controlsHidden = false
        showControls()
        updateFromPlayer()
    }

    /** 当前失败/切换时保留的绝对进度: 待提交目标优先, 未 READY 时保留请求起点, 不用播放器 0 覆盖。 */
    private fun captureSwitchPosition(): Double {
        val pending = pendingSeekState.target
        val duration = currentDuration()
        if (pending != null && duration > 0) return pending.coerceIn(0.0, duration)
        val p = player
        val playerPos = if (p != null && p.playbackState != Player.STATE_IDLE) p.currentPosition / 1000.0 else null
        return PlaybackSourceLogic.switchPosition(
            readyForProgress = readyForProgress,
            playerPositionSec = playerPos,
            currentPositionSec = positionSec,
            durationSec = duration,
        )
    }

    fun qualityOptions(): List<QualityOption> {
        // 读取状态让旧端 HEAD 探测结果/能力更新能触发重组
        @Suppress("UNUSED_VARIABLE") val revision = app.hlsProbeRevision
        val file = activeFile ?: detail.files.firstOrNull()
        val dev = deviceProfile ?: DeviceDecodeProfile.UNKNOWN
        val hls = if (file != null) hlsAvailabilityFor(file) else HlsAvailability.Unavailable("hls-unavailable")
        return PlaybackSourceLogic.qualityOptions(preference, file, dev, hls, detail.capabilities)
    }

    /** 详情/文件行预览当前模式下的选源结果 (纯函数, 不触发播放)。 */
    fun previewDecision(file: MediaFile): SourceDecision {
        @Suppress("UNUSED_VARIABLE") val revision = app.hlsProbeRevision
        val dev = deviceProfile ?: DeviceDecodeProfile.UNKNOWN
        return PlaybackSourceLogic.chooseInitialPath(file, preference, dev, hlsAvailabilityFor(file))
    }

    fun previewHlsAvailability(file: MediaFile): HlsAvailability = hlsAvailabilityFor(file)

    fun previewDirectIncompatibility(file: MediaFile): String? =
        (PlaybackSourceLogic.evaluateDirectCompatibility(
            file.media,
            file.name,
            deviceProfile ?: DeviceDecodeProfile.UNKNOWN,
        ) as? com.kura.remote.logic.DirectCompatibility.Incompatible)?.reason

    fun detailCapabilities(): com.kura.remote.data.ServerCapabilities? = detail.capabilities

    /** 手动切换质量选项: 强制路径; 保留绝对进度/播放暂停意图/倍速/全屏; 不可用则拒绝。 */
    fun selectPreference(next: PlaybackPreference) {
        if (next == preference) return
        val file = activeFile ?: detail.files.firstOrNull()
        val dev = deviceProfile ?: DeviceDecodeProfile.UNKNOWN
        if (file != null) {
            val hls = hlsAvailabilityFor(file)
            val option = PlaybackSourceLogic.qualityOptions(preference, file, dev, hls, detail.capabilities)
                .firstOrNull { it.preference == next }
            if (option != null && !option.enabled) return
        }
        app.playbackPreference = next
        val currentFile = activeFile ?: return
        if (!hasSource) return
        app.config ?: return
        val devNow = deviceProfile ?: DeviceDecodeProfile.UNKNOWN
        val hls = hlsAvailabilityFor(currentFile)
        val selected = PlaybackSourceLogic.chooseInitialPath(currentFile, next, devNow, hls)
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

    private fun extractHttpStatus(error: Throwable): Int? {
        var t: Throwable? = error
        var depth = 0
        while (t != null && depth < 8) {
            if (t is HttpDataSource.InvalidResponseCodeException) return t.responseCode
            t = t.cause
            depth += 1
        }
        return null
    }

    private fun classifyFailure(error: PlaybackException): PlaybackFailure {
        val status = extractHttpStatus(error)
        return when (error.errorCode) {
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            -> PlaybackFailure(FailureKind.NETWORK)

            PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS -> PlaybackFailure(FailureKind.HTTP, status)
            PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND -> PlaybackFailure(FailureKind.HTTP, 404)

            PlaybackException.ERROR_CODE_DECODING_FAILED,
            PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
            PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
            PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
            -> PlaybackFailure(FailureKind.DECODE)

            PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
            PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
            PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED,
            PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED,
            -> PlaybackFailure(FailureKind.PARSE)

            else -> if (status != null && status >= 400) {
                PlaybackFailure(FailureKind.HTTP, status)
            } else {
                PlaybackFailure(FailureKind.OTHER)
            }
        }
    }

    private fun handleAttemptError(token: Int, path: SourcePath, error: PlaybackException) {
        if (token != playbackToken || activePath != path) return
        val file = activeFile ?: return
        val failure = classifyFailure(error)
        val reason = PlaybackSourceLogic.describeFailure(path, failure)
        failureReasons[path] = reason
        // 失败点也保留（待提交目标优先；READY 后用播放器当前位置；未 READY 保留请求起点），供重试/回退使用。
        val failurePos = captureSwitchPosition()
        positionSec = failurePos
        cancelPendingSeek()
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
            markAttempt(next)
            val pos = failurePos
            val auto = playIntent
            val keepDur = durationSec
            errorMessage = null
            startAttempt(
                file = file,
                path = next,
                startSec = pos,
                autoPlay = auto,
                resetOverride = false,
                keepDurationSec = keepDur,
            )
            return
        }
        cancelPendingSeek()
        isBuffering = false
        isPlaying = false
        errorMessage = if (attemptedOrder.size > 1) {
            PlaybackSourceLogic.combineFailureMessages(attemptedOrder.toList(), failureReasons)
        } else {
            reason
        }
        // 失败源不记录虚构进度: 停掉跟踪/节流。
        stopProgressTracking()
        clearAutoHide()
        controlsHidden = false
    }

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
        val p = player ?: return
        if (ended || p.playbackState == Player.STATE_ENDED) {
            restartFromZero()
            return
        }
        if (p.playWhenReady) p.pause() else p.play()
        playIntent = p.playWhenReady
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
    }

    private fun isTargetBufferedNow(target: Double, current: Double): Boolean {
        val p = player ?: return false
        if (activePath == null) return false
        val raw = p.bufferedPosition / 1000.0
        val buffered = when {
            raw.isFinite() && bufferedPositionSec > 0.0 -> maxOf(bufferedPositionSec, raw)
            raw.isFinite() -> raw
            else -> bufferedPositionSec
        }
        return PlaybackLogic.isForwardTargetBuffered(current, buffered, target)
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

    private fun flushPendingSeek(wasPlayingOverride: Boolean? = null): Boolean {
        val taken = pendingSeekState.take()
        pendingSeekJob?.cancel()
        pendingSeekJob = null
        pendingSeekPreview = null
        if (taken == null) return false
        if (activePath != null && currentDuration() > 0) {
            val was = wasPlayingOverride ?: taken.second
            seekTo(taken.first, wasPlaying = was)
            return true
        }
        return false
    }

    /** 连续 ±10s: 缓冲内立即跳; 缓冲外把意图累加到预览目标, 短暂合并后只提交一次真实 seek。 */
    fun seekBy(deltaSec: Double) {
        if (!hasSource || activePath == null) return
        val p = player ?: return
        val duration = currentDuration()
        if (!duration.isFinite() || duration <= 0) return
        if (scrubTarget != null || timelinePreview != null) return
        val current = currentAbsPosition()
        val playing = if (ended || p.playbackState == Player.STATE_ENDED) true else p.playWhenReady
        val previewTarget = PlaybackLogic.accumulateSeekTarget(pendingSeekState.target, current, deltaSec, duration)
        val buffered = isTargetBufferedNow(previewTarget, current)
        val result = pendingSeekState.next(deltaSec, current, duration, buffered, playing)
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
        val p = player ?: return
        val duration = currentDuration()
        if (duration <= 0) return
        // 画面横拖进行中不接受其它入口的 seek, 松手时 finishGestureScrub 已先清掉 scrubbing。
        if (scrubTarget != null) return
        if (ended || p.playbackState == Player.STATE_ENDED) {
            val file = activeFile ?: return
            val clamped = PlaybackLogic.clampSeekTarget(target, duration)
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
        val clamped = PlaybackLogic.clampSeekTarget(target, duration)
        // 未显式指定时: 正在播放或刚要播 (playWhenReady) 都视为继续播。
        val resume = wasPlaying ?: p.playWhenReady
        p.seekTo((clamped * 1000).toLong())
        positionSec = clamped
        timelinePreview = null
        if (resume) {
            if (!p.playWhenReady) p.play()
        } else {
            if (p.isPlaying || p.playWhenReady) p.pause()
        }
        updateFromPlayer()
        scheduleSeekSave()
        showControls()
    }

    fun cycleSpeed() {
        val rates = listOf(1f, 1.25f, 1.5f, 2f)
        val idx = rates.indexOf(rate)
        rate = rates[(idx + 1) % rates.size]
        player?.setPlaybackSpeed(rate)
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
        cancelPendingSeek()
        val p = player
        val wasPlaying = p != null && p.playWhenReady && !ended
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
        val p = player ?: return
        if (!p.isPlaying || ended) return
        if (System.currentTimeMillis() - lastSaveAt < PlaybackLogic.SAVE_INTERVAL_MS) return
        saveCurrentProgress(force = false)
    }

    private fun saveCurrentProgress(force: Boolean = false, finished: Boolean? = null): Boolean {
        val file = activeFile ?: return false
        if (!tracking || !readyForProgress) return false
        val duration = currentDuration()
        if (!duration.isFinite() || duration <= 0) return false
        val p = player
        var pos = when {
            ended || p?.playbackState == Player.STATE_ENDED -> duration
            p != null -> p.currentPosition / 1000.0
            else -> positionSec
        }
        if (!pos.isFinite() || pos < 0) pos = 0.0
        pos = pos.coerceIn(0.0, duration)
        val finishedFlag = PlaybackLogic.resolveFinished(pos, duration, finished)
        if (!PlaybackLogic.shouldSaveProgress(lastSavedPos, lastSavedFinished, pos, finishedFlag, force)) {
            return false
        }
        lastSavedPos = pos
        lastSavedFinished = finishedFlag
        lastSaveAt = System.currentTimeMillis()
        detail.postProgress(file.id, pos, duration, finishedFlag)
        return true
    }

    private fun flushProgress(force: Boolean = true, finished: Boolean? = null): Boolean {
        if (!tracking || !readyForProgress || activeFile == null) return false
        seekSaveJob?.cancel()
        seekSaveJob = null
        val endedNow = ended || player?.playbackState == Player.STATE_ENDED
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
        val p = player ?: return
        val d = p.duration
        if (d != C.TIME_UNSET && d > 0) {
            durationSec = d / 1000.0
        }
        val dur = currentDuration()
        val state = p.playbackState
        val rawPos = p.currentPosition / 1000.0
        val pos = if (state == Player.STATE_ENDED) dur else rawPos
        // READY 之前保留请求起点 (续播/失败切换不能把位置冲成 0)。
        val keepInitial = !readyForProgress && state != Player.STATE_READY && state != Player.STATE_ENDED &&
            rawPos <= 0.0 && positionSec > 0.0
        if (!keepInitial && pos.isFinite()) {
            positionSec = if (dur > 0) pos.coerceIn(0.0, dur) else pos.coerceAtLeast(0.0)
        }
        val buffered = p.bufferedPosition / 1000.0
        bufferedPositionSec = if (buffered.isFinite() && buffered >= 0) {
            if (dur > 0) buffered.coerceIn(0.0, dur) else buffered
        } else {
            0.0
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
        wasPlayingBeforeStop = !ended && playIntent
        stopProgressTracking()
        clearPlaybackInfo()
        clearAutoHide()
        clearHud(immediate = true)
        scrubTarget = null
        selectionJob?.cancel()
        selectionJob = null
        // 销毁播放器前让所有旧 attempt 回调失效
        playbackToken += 1
        releasedByStop = true
        releasePlayer()
        hasSource = false
    }

    fun onHostStart() {
        if (!releasedByStop) return
        releasedByStop = false
        cancelPendingSeek()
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
