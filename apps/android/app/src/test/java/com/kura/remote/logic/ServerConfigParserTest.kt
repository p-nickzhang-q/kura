package com.kura.remote.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerConfigParserTest {

    @Test
    fun parsesFullLinkWithToken() {
        val result = ServerConfigParser.resolve(
            fullLink = "http://192.168.31.243:48620/?token=abc123",
            baseUrl = "",
            token = "",
        )
        assertTrue(result is ConfigParseResult.Success)
        val config = (result as ConfigParseResult.Success).config
        assertEquals("http://192.168.31.243:48620", config.baseUrl)
        assertEquals("abc123", config.token)
    }

    @Test
    fun stripsPathAndTrailingSlashAndKeepsHost() {
        assertEquals("http://192.168.31.243:48620", ServerConfigParser.normalizeBaseUrl("http://192.168.31.243:48620/"))
        assertEquals("http://192.168.31.243:48620", ServerConfigParser.normalizeBaseUrl(" 192.168.31.243:48620/foo?x=1 "))
        assertEquals("https://example.local", ServerConfigParser.normalizeBaseUrl("https://example.local/"))
        assertNull(ServerConfigParser.normalizeBaseUrl(""))
        assertNull(ServerConfigParser.normalizeBaseUrl("ftp://host"))
        assertNull(ServerConfigParser.normalizeBaseUrl("http://"))
    }

    @Test
    fun separateFieldsCombine() {
        val result = ServerConfigParser.resolve("", "http://10.0.0.5:48620/", "tok_xyz")
        assertTrue(result is ConfigParseResult.Success)
        val config = (result as ConfigParseResult.Success).config
        assertEquals("http://10.0.0.5:48620", config.baseUrl)
        assertEquals("tok_xyz", config.token)
    }

    @Test
    fun linkTokenWinsButEmptyLinkTokenFallsBackToField() {
        val fromLink = ServerConfigParser.resolve("http://h:1/?token=linktok", "http://other:2", "fieldtok")
        assertEquals("linktok", (fromLink as ConfigParseResult.Success).config.token)
        assertEquals("http://h:1", fromLink.config.baseUrl)

        val fallback = ServerConfigParser.resolve("http://h:1/", "http://other:2", "fieldtok")
        assertEquals("fieldtok", (fallback as ConfigParseResult.Success).config.token)
        assertEquals("http://h:1", fallback.config.baseUrl)
    }

    @Test
    fun baseFieldMayCarryTokenQuery() {
        val result = ServerConfigParser.resolve("", "http://192.168.1.2:48620/?token=abc", "")
        assertEquals("abc", (result as ConfigParseResult.Success).config.token)
        assertEquals("http://192.168.1.2:48620", result.config.baseUrl)
    }

    @Test
    fun reportsMissingTokenAndBadAddress() {
        val missingToken = ServerConfigParser.resolve("", "http://192.168.1.2:48620", "")
        assertTrue(missingToken is ConfigParseResult.Failure)
        assertTrue((missingToken as ConfigParseResult.Failure).message.contains("token"))

        val badAddress = ServerConfigParser.resolve("not a url", "", "")
        assertTrue(badAddress is ConfigParseResult.Failure)

        val empty = ServerConfigParser.resolve("", "", "")
        assertTrue(empty is ConfigParseResult.Failure)
    }

    @Test
    fun authUrlAppendsTokenWithCorrectSeparator() {
        assertEquals("http://h:1/video/3?token=t", authUrl("http://h:1", "t", "/video/3"))
        assertEquals("http://h:1/image?key=a&kind=cover&token=t", authUrl("http://h:1", "t", "/image?key=a&kind=cover"))
        assertEquals("http://h:1/api/items?limit=1&token=t", authUrl("http://h:1", "t", "/api/items?limit=1"))
    }

    @Test
    fun hostOfNeverIncludesToken() {
        assertEquals("http://192.168.31.243:48620", hostOf("http://192.168.31.243:48620"))
        assertEquals("https://example.local", hostOf("https://example.local"))
    }
}
