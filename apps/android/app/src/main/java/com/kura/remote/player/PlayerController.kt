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
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MediaSource
import com.kura.remote.AppState
import com.kura.remote.data.MediaFile
import com.kura.remote.logic.PlaybackLogic
import com.kura.remote.logic.authUrl
import com.kura.remote.state.DetailState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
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
 * 播放源 (ADR 0016):
 * - `!directPlay && transcode` 的文件走服务端 HLS 按需转码 `/hls/:id/index.m3u8` (H.264 High 4.2 + AAC,
 *   短 GOP 4s 分段, 段间输出时间戳连续), 由 HlsMediaSource 拉取; 手机上不再赌 HEVC Main10 弱硬解/长 GOP。
 * - 直连文件 (`directPlay=true`) 与转码不可用的文件仍走 `/video/:id` 原文件 Range 流 (设备解码)。
 * - ExoPlayer 缓冲调大: min 30s / max 120s / 起播 4s / 重缓冲 8s (与网页端 MSE 120s 预读接近)。
 *   HLS 一段正好 4s: 起播等满一整段 (再攒一点) 才开声, 重缓冲后等 2 段再继续, 宁可多缓一下也不要
 *   播 4s 就卡一下; 直连 H264 多等 2s 起播也可以接受。
 *   LoadControl 是播放器级的, HlsMediaSource 与直连源都走同一套。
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
    /** 当前播放源是否走服务端 HLS 按需转码 (顶部胶囊显示「自动转码」/「原文件直连」)。 */
    var activeUsesHls by mutableStateOf(false)
        private set

    val qualityLabel: String
        get() = PlaybackLogic.qualityLabel(activeUsesHls)

    private var hlsSourceFactory: HlsMediaSource.Factory? = null
    private var defaultSourceFactory: DefaultMediaSourceFactory? = null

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
    private var timelineDragWasPlaying = false
    private var lastTimelineSeekAt = 0L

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

    /** 画面上显示的绝对秒: 拖动预览/中间态优先于播放器当前位置。 */
    fun displayPosition(): Double = timelinePreview ?: scrubTarget ?: positionSec

    /** 当前实际播放位置 (scrub 起点)。 */
    fun currentAbsPosition(): Double {
        if (ended) return currentDuration()
        val p = player
        val raw = if (p != null && playbackState != Player.STATE_IDLE) p.currentPosition / 1000.0 else positionSec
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
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
            playbackState = state
            when (state) {
                Player.STATE_BUFFERING -> {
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
            isPlaying = playing
            val p = player
            if (playing) {
                showControls()
            } else {
                // 只有真正暂停 (playWhenReady=false) 才落盘; 缓冲中不算暂停。
                if (!ended && p != null && !p.playWhenReady && playbackState == Player.STATE_READY) {
                    flushProgress(force = true)
                }
                showControls()
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            isBuffering = false
            isPlaying = false
            errorMessage = mapPlayerError(error)
            // 失败源不记录虚构进度: 停掉跟踪/节流。
            stopProgressTracking()
            clearAutoHide()
            controlsHidden = false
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
        val loadControl = DefaultLoadControl.Builder()
            // 与网页端 MSE 120s 预读对齐: min 30s / max 120s / 起播 4s / 重缓冲 8s。
            // HLS 一段 4s: 起播至少缓满一段再开播, 重缓冲后缓 2 段 (8s) 再继续, 避免每 4s 卡一下。
            .setBufferDurationsMs(30_000, 120_000, 4_000, 8_000)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
        val exo = ExoPlayer.Builder(context.applicationContext)
            .setMediaSourceFactory(mediaSourceFactory)
            .setLoadControl(loadControl)
            .build()
        exo.addListener(playerListener)
        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
            .build()
        exo.setAudioAttributes(audioAttributes, true)
        exo.setPlaybackSpeed(rate)
        player = exo
        return exo
    }

    private fun releasePlayer() {
        val p = player
        player = null
        hlsSourceFactory = null
        defaultSourceFactory = null
        if (p != null) {
            try {
                p.removeListener(playerListener)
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
        startPlaybackInternal(
            file = file,
            startSec = startSec,
            autoPlay = true,
            resetOverride = null,
            flushPrevious = true,
        )
    }

    private fun startPlaybackInternal(
        file: MediaFile,
        startSec: Double,
        autoPlay: Boolean,
        resetOverride: Boolean?,
        flushPrevious: Boolean,
    ) {
        val cfg = app.config ?: return
        if (flushPrevious) flushProgress(force = true)
        stopProgressTracking()
        clearHud(immediate = true)
        timelinePreview = null
        scrubTarget = null
        errorMessage = null
        ended = false
        isBuffering = true
        hasSource = true
        activeFile = file
        val start = if (startSec.isFinite() && startSec > 0) startSec else 0.0
        positionSec = start
        durationSec = file.durationSec?.takeIf { it.isFinite() && it > 0 } ?: 0.0
        bufferedPositionSec = 0.0

        val p = ensurePlayer()
        try {
            p.stop()
        } catch (_: Exception) {
        }
        p.clearMediaItems()
        // 非直连文件走服务端 HLS 按需转码 (ADR 0016); 直连/转码不可用仍走原文件。
        val usesHls = PlaybackLogic.preferHls(file)
        activeUsesHls = usesHls
        val url = authUrl(cfg.baseUrl, cfg.token, PlaybackLogic.playbackPath(file))
        val mediaItem = MediaItem.fromUri(url)
        val source: MediaSource? = if (usesHls) {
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
        val p = player ?: return
        if (ended || p.playbackState == Player.STATE_ENDED) {
            restartFromZero()
            return
        }
        if (p.playWhenReady) p.pause() else p.play()
    }

    private fun restartFromZero() {
        val file = activeFile ?: return
        // 播放结束后重播: 服务端已记 finished=true, 这里必须立刻重新置回 false。
        val latest = detail.files.firstOrNull { it.id == file.id }
        val reset = ended || lastSavedFinished == true ||
            latest?.progress?.finished == true || file.progress?.finished == true
        startPlaybackInternal(
            file = file,
            startSec = 0.0,
            autoPlay = true,
            resetOverride = reset,
            flushPrevious = false,
        )
    }

    /** 播放出错后重试: 从最后已知位置 (通常就是出错点) 重新 prepare。 */
    fun retry() {
        val file = activeFile ?: return
        val dur = currentDuration()
        val start = if (dur > 0) PlaybackLogic.clampSeekTarget(positionSec, dur) else positionSec.coerceAtLeast(0.0)
        startPlaybackInternal(
            file = file,
            startSec = start,
            autoPlay = true,
            resetOverride = false,
            flushPrevious = false,
        )
    }

    fun seekBy(deltaSec: Double) {
        if (!hasSource) return
        seekTo(currentAbsPosition() + deltaSec)
    }

    fun seekTo(target: Double, wasPlaying: Boolean? = null) {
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
            startPlaybackInternal(
                file = file,
                startSec = clamped,
                autoPlay = wasPlaying ?: true,
                resetOverride = reset,
                flushPrevious = false,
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
        if (currentDuration() <= 0) return
        val p = player
        timelineDragWasPlaying = p != null && p.playWhenReady && !ended
        timelinePreview = positionSec
        clearAutoHide()
        controlsHidden = false
    }

    fun updateTimelineDrag(ratio: Double) {
        val duration = currentDuration()
        if (duration <= 0) return
        val target = ratio.coerceIn(0.0, 1.0) * duration
        timelinePreview = target
        val p = player ?: return
        // 直连流上边拖边 seek, 80ms 节流; 松手时再做最终定位。
        val now = System.currentTimeMillis()
        if (now - lastTimelineSeekAt > 80) {
            lastTimelineSeekAt = now
            p.seekTo((PlaybackLogic.clampSeekTarget(target, duration) * 1000).toLong())
        }
    }

    fun endTimelineDrag() {
        val target = timelinePreview
        timelinePreview = null
        val duration = currentDuration()
        if (target == null || duration <= 0) {
            showControls()
            return
        }
        seekTo(target, wasPlaying = timelineDragWasPlaying)
    }

    fun cancelTimelineDrag() {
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
        if (scrubTarget != null || timelinePreview != null) return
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
            if (scrubTarget != null || timelinePreview != null) return@launch
            saveCurrentProgress(force = true)
        }
    }

    private fun updateFromPlayer() {
        val p = player ?: return
        val d = p.duration
        if (d != C.TIME_UNSET && d > 0) {
            durationSec = d / 1000.0
        }
        val dur = currentDuration()
        val pos = if (p.playbackState == Player.STATE_ENDED) dur else p.currentPosition / 1000.0
        if (pos.isFinite()) {
            positionSec = if (dur > 0) pos.coerceIn(0.0, dur) else pos.coerceAtLeast(0.0)
        }
        val buffered = p.bufferedPosition / 1000.0
        bufferedPositionSec = if (buffered.isFinite() && buffered >= 0) {
            if (dur > 0) buffered.coerceIn(0.0, dur) else buffered
        } else {
            0.0
        }
    }

    private fun mapPlayerError(error: PlaybackException): String {
        return when (error.errorCode) {
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            -> "网络连接中断，无法继续播放。请检查 Wi-Fi 后重试。"

            PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS ->
                if (activeUsesHls) {
                    "无法读取转码流：服务器返回错误（电脑端可能缺少 ffmpeg，或文件已被移动）。可重试，或复制直链用 VLC / MX 打开。"
                } else {
                    "无法读取视频流：服务器返回错误（文件可能已移动，或 token 已更换）。"
                }
            PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND ->
                if (activeUsesHls) {
                    "服务器上找不到转码流或原文件（404），可能文件被移动、硬盘未连接或电脑端缺少 ffmpeg。"
                } else {
                    "服务器上找不到这个文件（404），可能文件被移动或硬盘未连接。"
                }
            PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED -> "系统禁止明文 HTTP 播放，请检查应用网络设置。"
            PlaybackException.ERROR_CODE_DECODING_FAILED,
            PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
            PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
            PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
            -> "无法播放这个文件：文件可能损坏，或设备解码器不支持该格式（如 RMVB / AVI）。可复制直链用 VLC / MX 打开。"

            PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
            PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
            PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED,
            PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED,
            -> "无法解析这个视频文件，可能文件损坏或格式不受支持。可复制直链用其他播放器打开。"

            else -> "无法播放这个文件，可能文件损坏或设备解码器不支持该格式。可重试，或复制直链用 VLC / MX 打开。"
        }
    }

    /* ---------- Activity 生命周期 ---------- */

    /** 离开详情前调用: 保存最后位置后停止跟踪, 避免 dispose 时重复 POST。 */
    fun flushBeforeLeave() {
        flushProgress(force = true)
        stopProgressTracking()
        clearAutoHide()
        clearHud(immediate = true)
    }

    fun onHostStop() {
        if (releasedByStop) return
        flushProgress(force = true)
        resumePositionAfterStop = currentAbsPosition()
        wasPlayingBeforeStop = isPlaying || (player?.playWhenReady == true && !ended)
        stopProgressTracking()
        clearAutoHide()
        clearHud(immediate = true)
        timelinePreview = null
        scrubTarget = null
        releasedByStop = true
        releasePlayer()
        hasSource = false
    }

    fun onHostStart() {
        if (!releasedByStop) return
        releasedByStop = false
        val file = activeFile ?: return
        if (detail.item == null) return
        startPlaybackInternal(
            file = file,
            startSec = resumePositionAfterStop,
            autoPlay = wasPlayingBeforeStop,
            resetOverride = false,
            flushPrevious = false,
        )
    }

    fun onHostDispose() {
        flushProgress(force = true)
        stopProgressTracking()
        clearAutoHide()
        clearHud(immediate = true)
        if (fullscreen) exitFullscreen()
        releasePlayer()
        mainScope.cancel()
    }
}
