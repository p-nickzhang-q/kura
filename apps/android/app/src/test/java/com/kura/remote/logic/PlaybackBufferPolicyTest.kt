package com.kura.remote.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackBufferPolicyTest {

    @Test
    fun loadControlLocksStartupRebufferAndBounds() {
        val config = PlaybackBufferPolicy.loadControlConfig
        // 起播 2s / 重缓冲 4s (ADR 0023), min/max 保留 30s/120s
        assertEquals(30_000, config.minBufferMs)
        assertEquals(120_000, config.maxBufferMs)
        assertEquals(2_000, config.bufferForPlaybackMs)
        assertEquals(4_000, config.bufferForPlaybackAfterRebufferMs)
        assertTrue(config.prioritizeTimeOverSizeThresholds)
        assertTrue(PlaybackBufferPolicy.isValid(config))
    }

    @Test
    fun backBufferIs30sAndRetainsFromKeyframe() {
        val config = PlaybackBufferPolicy.loadControlConfig
        assertEquals(30_000, config.backBufferMs)
        assertTrue(config.retainBackBufferFromKeyframe)
        assertTrue(PlaybackBufferPolicy.isWithinBackBuffer(1.0))
        assertTrue(PlaybackBufferPolicy.isWithinBackBuffer(30.0))
        assertFalse(PlaybackBufferPolicy.isWithinBackBuffer(30.1))
        assertFalse(PlaybackBufferPolicy.isWithinBackBuffer(0.0))
        assertFalse(PlaybackBufferPolicy.isWithinBackBuffer(-5.0))
        assertFalse(PlaybackBufferPolicy.isWithinBackBuffer(Double.NaN))
    }

    @Test
    fun legacyFourSecondSegmentsStillMeetLowerThresholds() {
        val config = PlaybackBufferPolicy.loadControlConfig
        // 旧服务端 4s/段: 一段完整分片即可同时满足起播 2s 与重缓冲 4s 门槛
        assertEquals(4_000, config.bufferForPlaybackAfterRebufferMs)
        assertTrue(PlaybackBufferPolicy.meetsStartupThreshold(4_000, afterRebuffer = false))
        assertTrue(PlaybackBufferPolicy.meetsStartupThreshold(4_000, afterRebuffer = true))
        // 新服务端 2s/段: 首段可起播, 但重缓冲后仍需再攒到 4s (两段)
        assertTrue(PlaybackBufferPolicy.meetsStartupThreshold(2_000, afterRebuffer = false))
        assertFalse(PlaybackBufferPolicy.meetsStartupThreshold(2_000, afterRebuffer = true))
        assertFalse(PlaybackBufferPolicy.meetsStartupThreshold(0, afterRebuffer = false))
    }

    @Test
    fun invalidConfigsAreRejected() {
        val base = PlaybackBufferPolicy.loadControlConfig
        assertFalse(PlaybackBufferPolicy.isValid(base.copy(minBufferMs = 0)))
        assertFalse(PlaybackBufferPolicy.isValid(base.copy(maxBufferMs = 29_999)))
        assertFalse(PlaybackBufferPolicy.isValid(base.copy(bufferForPlaybackMs = 30_001)))
        assertFalse(PlaybackBufferPolicy.isValid(base.copy(bufferForPlaybackAfterRebufferMs = 0)))
        assertFalse(PlaybackBufferPolicy.isValid(base.copy(backBufferMs = -1)))
    }
}
