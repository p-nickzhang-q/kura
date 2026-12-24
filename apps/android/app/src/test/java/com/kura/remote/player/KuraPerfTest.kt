package com.kura.remote.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KuraPerfTest {

    @Test
    fun safeMessageRedactsUrlAndTokenAndFlattensWhitespace() {
        val raw = "failed token=secret123&x=1 http://192.168.1.2:48620/video/7?x=1\nline2\tend"
        val cleaned = KuraPerf.safeMessage(raw)
        assertFalse(cleaned.contains("http://"))
        assertFalse(cleaned.contains("secret123"))
        assertFalse(cleaned.contains("\n"))
        assertFalse(cleaned.contains("\t"))
        assertTrue(cleaned.contains("<url>"))
        assertTrue(cleaned.contains("token=<redacted>"))
        assertEquals("", KuraPerf.safeMessage(null))
        assertEquals("", KuraPerf.safeMessage("   "))
    }

    @Test
    fun describeThrowableKeepsClassMessageAndCauseWithoutSecrets() {
        val cause = IllegalStateException("token=abc999 https://example.invalid/hls/1")
        val error = UnsupportedOperationException("options.add failed at http://host/x?token=t0p", cause)
        val text = KuraPerf.describeThrowable(error)
        assertTrue(text.contains("java.lang.UnsupportedOperationException"))
        assertTrue(text.contains("options.add failed"))
        assertTrue(text.contains("cause=java.lang.IllegalStateException"))
        assertFalse(text.contains("http://"))
        assertFalse(text.contains("https://"))
        assertFalse(text.contains("token=t0p"))
        assertFalse(text.contains("abc999"))
        assertTrue(text.length <= 320)
    }

    @Test
    fun describeThrowableTruncatesLongMessages() {
        val text = KuraPerf.describeThrowable(RuntimeException("x".repeat(1000)))
        assertTrue(text.length <= 320)
        assertTrue(text.startsWith("java.lang.RuntimeException"))
    }
}
