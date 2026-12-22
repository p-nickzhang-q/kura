package com.kura.remote.logic

import com.kura.remote.data.ServerCapabilities
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebPlayerLogicTest {

    @Test
    fun oldServerWithoutEmbedFieldFallsBackToLegacyPage() {
        assertEquals(
            WebPlayerMode.EMBED,
            WebPlayerLogic.chooseMode(ServerCapabilities(embedPlayer = true)),
        )
        // 旧版电脑端没有 embedPlayer 字段 (null) 或明确 false 时回退普通网页 #item= 路径
        assertEquals(
            WebPlayerMode.LEGACY_PAGE,
            WebPlayerLogic.chooseMode(ServerCapabilities(embedPlayer = null)),
        )
        assertEquals(
            WebPlayerMode.LEGACY_PAGE,
            WebPlayerLogic.chooseMode(ServerCapabilities(embedPlayer = false)),
        )
        assertEquals(WebPlayerMode.LEGACY_PAGE, WebPlayerLogic.chooseMode(null))
    }

    @Test
    fun embedUrlEncodesItemAndTokenAndCarriesFileStartAutoplay() {
        val url = WebPlayerLogic.buildEmbedUrl(
            baseUrl = "http://192.168.1.2:48620",
            token = "tok+/= &",
            itemKey = "ABC-123 中文/&",
            fileId = 42,
            startSec = 123.4567,
            autoplay = true,
        )!!
        assertTrue(url.startsWith("http://192.168.1.2:48620/?embed=1&item="))
        assertTrue(url.contains("item=ABC-123%20%E4%B8%AD%E6%96%87%2F%26"))
        assertTrue(url.contains("&file=42"))
        assertTrue(url.contains("&start=123.457"))
        assertTrue(url.contains("&autoplay=1"))
        assertTrue(url.endsWith("&token=tok%2B%2F%3D+%26"))
        // token 只在 query 一次，不进入 fragment/标题/参数值
        assertEquals(1, Regex("token=").findAll(url).count())
        assertFalse(url.contains("#"))
        // 同源校验：自己构造的 URL 必须与 baseUrl 同源
        assertTrue(WebPlayerLogic.isSameOrigin(url, "http://192.168.1.2:48620"))
    }

    @Test
    fun embedUrlClampsInvalidStartAndOmitsInvalidFileId() {
        val url = WebPlayerLogic.buildEmbedUrl(
            baseUrl = "http://h:48620",
            token = "t",
            itemKey = "K-1",
            fileId = 0,
            startSec = Double.NaN,
            autoplay = false,
        )!!
        assertFalse(url.contains("file="))
        assertTrue(url.contains("start=0.000"))
        assertTrue(url.contains("autoplay=0"))
        assertNull(WebPlayerLogic.buildEmbedUrl("http://h", "t", ""))
        assertNull(WebPlayerLogic.buildEmbedUrl("http://h", "t", "x".repeat(300)))
        assertNull(WebPlayerLogic.buildEmbedUrl("", "t", "K-1"))
        assertNull(WebPlayerLogic.buildEmbedUrl("http://h", "", "K-1"))
    }

    @Test
    fun legacyUrlPointsToExistingNormalPageFragment() {
        val url = WebPlayerLogic.buildLegacyUrl("http://h:48620", "t+/", "ABC 123")!!
        assertEquals("http://h:48620/?token=t%2B%2F#item=ABC%20123", url)
        assertNull(WebPlayerLogic.buildLegacyUrl("http://h", "t", "   "))
    }

    @Test
    fun sameOriginAllowsOnlyConfiguredHttpHostAndPort() {
        val base = "http://192.168.1.2:48620"
        assertTrue(WebPlayerLogic.isSameOrigin("http://192.168.1.2:48620/?token=x", base))
        assertTrue(WebPlayerLogic.isSameOrigin("http://192.168.1.2:48620/api/capabilities", base))
        assertTrue(WebPlayerLogic.isSameOrigin("https://H:443/x", "https://h"))
        assertTrue(WebPlayerLogic.isSameOrigin("http://h:80/x", "http://h"))
        assertFalse(WebPlayerLogic.isSameOrigin("http://192.168.1.2:48621/", base))
        assertFalse(WebPlayerLogic.isSameOrigin("http://192.168.1.3:48620/", base))
        assertFalse(WebPlayerLogic.isSameOrigin("https://192.168.1.2:48620/", base))
        assertFalse(WebPlayerLogic.isSameOrigin("javascript:alert(1)", base))
        assertFalse(WebPlayerLogic.isSameOrigin("file:///etc/passwd", base))
        assertFalse(WebPlayerLogic.isSameOrigin("intent://scan/#Intent;scheme=zxing;end", base))
        assertFalse(WebPlayerLogic.isSameOrigin("http://user:pass@192.168.1.2:48620/", base))
        assertFalse(WebPlayerLogic.isSameOrigin(null, base))
        assertFalse(WebPlayerLogic.isSameOrigin("http://h", "not-a-url"))
    }

    @Test
    fun bridgeAcceptsOnlyWhitelistedOrientationsEventsAndErrors() {
        assertEquals("landscape", WebPlayerLogic.sanitizeBridgeOrientation("landscape"))
        assertEquals("landscape", WebPlayerLogic.sanitizeBridgeOrientation(" Landscape "))
        assertEquals("portrait", WebPlayerLogic.sanitizeBridgeOrientation("portrait"))
        assertEquals("portrait", WebPlayerLogic.sanitizeBridgeOrientation("unlock"))
        assertNull(WebPlayerLogic.sanitizeBridgeOrientation("landscape; intent:evil"))
        assertNull(WebPlayerLogic.sanitizeBridgeOrientation(null))
        assertNull(WebPlayerLogic.sanitizeBridgeOrientation(""))

        assertEquals(
            SafeBridgeEvent("seek", 12.5),
            WebPlayerLogic.sanitizeBridgeEvent("seek", 12.5),
        )
        assertEquals(
            SafeBridgeEvent("first_frame", 0.0),
            WebPlayerLogic.sanitizeBridgeEvent("first_frame", 0.0),
        )
        assertNull(WebPlayerLogic.sanitizeBridgeEvent("exit", 0.0))
        assertNull(WebPlayerLogic.sanitizeBridgeEvent("javascript:alert(1)", 0.0))
        assertNull(WebPlayerLogic.sanitizeBridgeEvent("seek", Double.NaN))
        assertNull(WebPlayerLogic.sanitizeBridgeEvent("seek", Double.POSITIVE_INFINITY))
        assertNull(WebPlayerLogic.sanitizeBridgeEvent("seek", -1.0))
        assertNull(WebPlayerLogic.sanitizeBridgeEvent(null, 0.0))

        assertEquals("media", WebPlayerLogic.sanitizeBridgeError("media"))
        assertEquals("item", WebPlayerLogic.sanitizeBridgeError(" ITEM "))
        assertNull(WebPlayerLogic.sanitizeBridgeError("arbitrary"))
        assertNull(WebPlayerLogic.sanitizeBridgeError(null))
    }

    @Test
    fun errorMessagesAreReadableAndNeverContainUrlOrToken() {
        val codes = listOf("params", "item", "network", "media", "file", "unknown")
        val secrets = listOf("tok+/= &", "192.168.1.2:48620", "abc123token", "secret")
        for (code in codes) {
            val message = WebPlayerLogic.bridgeErrorMessage(code)
            assertTrue(message.isNotBlank())
            assertFalse(message.contains("http://"))
            assertFalse(message.contains("https://"))
            for (secret in secrets) assertFalse(message.contains(secret))
        }
        val reasons = listOf("timeout", "network", "http", "render", "blocked", "webview", "other")
        for (reason in reasons) {
            val message = WebPlayerLogic.loadErrorMessage(reason)
            assertTrue(message.isNotBlank())
            assertFalse(message.contains("http://"))
            assertFalse(message.contains("https://"))
            for (secret in secrets) assertFalse(message.contains(secret))
        }
        assertEquals(
            "网页加载失败（HTTP 404）：地址或 token 不正确，或电脑端版本过旧",
            WebPlayerLogic.loadErrorMessageForHttp(404),
        )
        assertNotNull(WebPlayerLogic.loadErrorMessageForHttp(500))
        assertTrue(WebPlayerLogic.EMBED_READY_TIMEOUT_MS in 5_000L..30_000L)
    }
}
