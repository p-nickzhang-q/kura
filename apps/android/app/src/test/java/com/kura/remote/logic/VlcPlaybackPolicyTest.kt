package com.kura.remote.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VlcPlaybackPolicyTest {

    @Test
    fun cacheDefaultsAreBoundedAndValid() {
        val config = VlcPlaybackPolicy.cacheConfig
        assertEquals(15_000, config.networkCachingMs)
        assertEquals(1_500, config.fileCachingMs)
        assertEquals(15_000, config.liveCachingMs)
        assertTrue(VlcPlaybackPolicy.isValidCache(config))
        assertTrue(config.networkCachingMs in VlcPlaybackPolicy.MIN_CACHING_MS..VlcPlaybackPolicy.MAX_CACHING_MS)
        assertTrue(config.liveCachingMs in VlcPlaybackPolicy.MIN_CACHING_MS..VlcPlaybackPolicy.MAX_CACHING_MS)
        assertTrue(config.fileCachingMs > 0)
    }

    @Test
    fun invalidCacheConfigsAreRejected() {
        val base = VlcPlaybackPolicy.cacheConfig
        assertFalse(VlcPlaybackPolicy.isValidCache(base.copy(networkCachingMs = 9_999)))
        assertFalse(VlcPlaybackPolicy.isValidCache(base.copy(networkCachingMs = 30_001)))
        assertFalse(VlcPlaybackPolicy.isValidCache(base.copy(liveCachingMs = 0)))
        assertFalse(VlcPlaybackPolicy.isValidCache(base.copy(liveCachingMs = 60_000)))
        assertFalse(VlcPlaybackPolicy.isValidCache(base.copy(fileCachingMs = 0)))
        assertFalse(VlcPlaybackPolicy.isValidCache(base.copy(fileCachingMs = 20_000)))
    }

    @Test
    fun libvlcArgsAndMediaOptionsCarryCacheAndFastSeekWithoutSecrets() {
        val args = VlcPlaybackPolicy.libvlcArgs()
        assertTrue(args.contains("--no-video-title-show"))
        assertTrue(args.contains("--network-caching=15000"))
        assertTrue(args.contains("--file-caching=1500"))
        assertTrue(args.contains("--live-caching=15000"))

        val mediaOptions = VlcPlaybackPolicy.mediaOptions()
        // 缓存选项必须显式存在, 避免 libvlcjni 的 setHWDecoderEnabled 补 1500ms 默认值
        assertTrue(mediaOptions.contains(":network-caching=15000"))
        assertTrue(mediaOptions.contains(":file-caching=1500"))
        assertTrue(mediaOptions.contains(":live-caching=15000"))
        assertTrue(mediaOptions.contains(":input-fast-seek"))
        // 选项里不出现 URL/token/路径
        val joined = (args + mediaOptions).joinToString(" ")
        assertFalse(joined.contains("http"))
        assertFalse(joined.contains("token"))
        assertFalse(joined.contains("/video/"))
        assertFalse(joined.contains("/hls/"))
    }

    @Test
    fun libvlcOptionsIsMutableBecauseLibvlcConstructorAppendsAoutAndChroma() {
        // 回归: LibVLC(Context, List) 会向传入列表 append --aout / --android-display-chroma RV16;
        // Kotlin listOf(...) 的定长列表会抛 UnsupportedOperationException, 真机表现为「无法加载 libVLC 原生库」。
        val args = VlcPlaybackPolicy.libvlcArgs()
        @Suppress("UNCHECKED_CAST")
        assertTrue(runCatching { (args as MutableList<String>).add("--probe") }.isFailure)
        assertEquals(4, args.size)

        val options = VlcPlaybackPolicy.libvlcOptions()
        options.add("--aout=android_audiotrack")
        options.add("--android-display-chroma")
        options.add("RV16")
        assertTrue(options.contains("--aout=android_audiotrack"))
        assertTrue(options.contains("--android-display-chroma"))
        assertTrue(options.contains("RV16"))
        assertEquals(4, VlcPlaybackPolicy.libvlcArgs().size)
        assertTrue(options.containsAll(VlcPlaybackPolicy.libvlcArgs()))
    }

    @Test
    fun hwDecodeAndFastSeekFlagsMatchAdrDecision() {
        assertTrue(VlcPlaybackPolicy.HW_DECODER_ENABLED)
        assertFalse(VlcPlaybackPolicy.HW_DECODER_FORCE)
        assertTrue(VlcPlaybackPolicy.USE_FAST_SEEK)
        assertTrue(VlcPlaybackPolicy.decoderPolicyLabel().contains("MediaCodec 硬件优先"))
        assertTrue(VlcPlaybackPolicy.decoderPolicyLabel().contains("实际解码器 libVLC 不公开"))
        assertTrue(VlcPlaybackPolicy.seekPolicyLabel().contains("快速/关键帧 seek"))
        assertEquals(2_500, VlcPlaybackPolicy.HTTP_PROBE_TIMEOUT_MS)
    }

    @Test
    fun seekTimeMsClampsToDurationAndHandlesInvalidInput() {
        assertEquals(0L, VlcPlaybackPolicy.seekTimeMs(-5.0, 600.0))
        assertEquals(0L, VlcPlaybackPolicy.seekTimeMs(Double.NaN, 600.0))
        assertEquals(0L, VlcPlaybackPolicy.seekTimeMs(Double.POSITIVE_INFINITY, 600.0))
        assertEquals(12_346L, VlcPlaybackPolicy.seekTimeMs(12.3456, 600.0))
        // 与 PlaybackLogic.clampSeekTarget 同口径: 最多到 duration - 0.1
        assertEquals(599_900L, VlcPlaybackPolicy.seekTimeMs(700.0, 600.0))
        assertEquals(0L, VlcPlaybackPolicy.seekTimeMs(1.0, 0.05))
        // 时长未知: 只保证非负, 不把目标钳成 0
        assertEquals(75_125L, VlcPlaybackPolicy.seekTimeMs(75.1254, 0.0))
        assertEquals(0L, VlcPlaybackPolicy.seekTimeMs(0.0, 0.0))
    }

    @Test
    fun labelsAreReadableAndDoNotExposeSensitiveData() {
        assertEquals("15 秒（network-caching）", VlcPlaybackPolicy.networkCachingLabel())
        assertEquals("12 秒（network-caching）", VlcPlaybackPolicy.networkCachingLabel(12_000))
        assertEquals("500 毫秒（network-caching）", VlcPlaybackPolicy.networkCachingLabel(500))
        assertEquals("15 秒（network-caching）", VlcPlaybackPolicy.networkCachingLabel(-1))
        // libvlc 播放器状态常量与 libvlc_state_t 对齐 (用于结束/暂停判断)
        assertEquals(0, VlcPlaybackPolicy.PLAYER_STATE_NOTHING_SPECIAL)
        assertEquals(3, VlcPlaybackPolicy.PLAYER_STATE_PLAYING)
        assertEquals(4, VlcPlaybackPolicy.PLAYER_STATE_PAUSED)
        assertEquals(6, VlcPlaybackPolicy.PLAYER_STATE_ENDED)
        assertEquals(7, VlcPlaybackPolicy.PLAYER_STATE_ERROR)
    }
}
