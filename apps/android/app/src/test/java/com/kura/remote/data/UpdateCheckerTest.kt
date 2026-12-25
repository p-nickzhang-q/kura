package com.kura.remote.data

import com.kura.remote.logic.CurrentVersion
import com.kura.remote.logic.UpdateCheckResult
import com.kura.remote.logic.UpdateCheckerConfig
import com.kura.remote.logic.UpdateFailureKind
import com.kura.remote.logic.UpdateHttpClient
import com.kura.remote.logic.UpdateHttpErrorKind
import com.kura.remote.logic.UpdateHttpResponse
import com.kura.remote.logic.UpdateUrls
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateCheckerTest {

    private class FakeClient(
        private val handler: (String) -> UpdateHttpResponse,
    ) : UpdateHttpClient {
        val urls = mutableListOf<String>()
        override suspend fun get(url: String): UpdateHttpResponse {
            urls += url
            return handler(url)
        }
    }

    private val current = CurrentVersion(
        versionName = "0.6.76",
        versionCode = 676,
        abis = listOf("arm64-v8a", "armeabi-v7a"),
    )

    private fun releaseJson(
        tag: String = "v0.6.77",
        draft: Boolean = false,
        prerelease: Boolean = false,
        htmlUrl: String = "https://github.com/p-nickzhang-q/kura/releases/tag/v0.6.77",
        body: String = "修复若干问题",
        publishedAt: String = "2026-12-22T10:30:00Z",
        assets: List<Triple<String, String, Long>> = listOf(
            Triple(
                "Kura-0.6.77-android-arm64-v8a.apk",
                "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android-arm64-v8a.apk",
                12_345_678L,
            ),
            Triple(
                "Kura-0.6.77-android.apk",
                "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
                20_000_000L,
            ),
        ),
        versionCode: Int? = null,
    ): String {
        val assetJson = assets.joinToString(",") { (name, url, size) ->
            """{"name":"$name","browser_download_url":"$url","size":$size}"""
        }
        val codePart = if (versionCode != null) ""","versionCode":$versionCode""" else ""
        return """{"tag_name":"$tag","draft":$draft,"prerelease":$prerelease,"html_url":"$htmlUrl","published_at":"$publishedAt","body":"$body","assets":[$assetJson]$codePart}"""
    }

    @Test
    fun directSuccessParsesReleaseAndPicksMatchingApk() = runBlocking {
        val client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson()) }
        val result = UpdateChecker(client = client).check(current)

        assertTrue(result is UpdateCheckResult.Available)
        val available = result as UpdateCheckResult.Available
        assertEquals("0.6.77", available.latestVersion)
        assertEquals("0.6.76", available.currentVersion)
        assertEquals("2026-12-22", available.releaseDate)
        assertEquals("修复若干问题", available.releaseNotes)
        assertEquals("Kura-0.6.77-android-arm64-v8a.apk", available.asset?.name)
        assertNull(available.assetMissingMessage)
        assertEquals("https://github.com/p-nickzhang-q/kura/releases/tag/v0.6.77", available.releaseUrl)
        assertEquals(listOf(UpdateUrls.API_URL), client.urls)
        // 更新请求不携带任何局域网 token / 本地地址
        assertTrue(client.urls.none { it.contains("token") || it.contains("192.168.") })
    }

    @Test
    fun githubEncodedPlusAssetUrlStillPicksDownloadableApk() = runBlocking {
        val encoded = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%2B686/Kura-0.6.84-android.apk"
        val json = releaseJson(
            tag = "v0.6.84+686",
            htmlUrl = "https://github.com/p-nickzhang-q/kura/releases/tag/v0.6.84%2B686",
            assets = listOf(Triple("Kura-0.6.84-android.apk", encoded, 51_000_000L)),
        )
        val result = UpdateChecker(client = FakeClient { UpdateHttpResponse.Ok(200, json) })
            .check(current.copy(versionName = "0.6.84", versionCode = 685))
        assertTrue(result is UpdateCheckResult.Available)
        val available = result as UpdateCheckResult.Available
        assertEquals("0.6.84", available.latestVersion)
        assertEquals(686, available.latestVersionCode)
        assertEquals(encoded, available.asset?.downloadUrl)
        assertNull(available.assetMissingMessage)
        assertEquals("https://github.com/p-nickzhang-q/kura/releases/tag/v0.6.84%2B686", available.releaseUrl)
    }

    @Test
    fun sameVersionIsUpToDateAndUsesVersionCodeAsTieBreak() = runBlocking {
        val same = UpdateChecker(client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(tag = "v0.6.76")) })
            .check(current)
        assertTrue(same is UpdateCheckResult.UpToDate)
        val upToDate = same as UpdateCheckResult.UpToDate
        assertEquals("0.6.76", upToDate.latestVersion)
        assertEquals("0.6.76", upToDate.currentVersion)

        val newerCode = UpdateChecker(
            client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(tag = "v0.6.76", versionCode = 677)) },
        ).check(current)
        assertTrue(newerCode is UpdateCheckResult.Available)
        assertEquals(677, (newerCode as UpdateCheckResult.Available).latestVersionCode)

        val sameCode = UpdateChecker(
            client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(tag = "v0.6.76", versionCode = 676)) },
        ).check(current)
        assertTrue(sameCode is UpdateCheckResult.UpToDate)
    }

    @Test
    fun directFailureFallsBackToSameReadOnlyRequestViaMirror() = runBlocking {
        val client = FakeClient { url ->
            if (url == UpdateUrls.API_URL) {
                UpdateHttpResponse.Error(UpdateHttpErrorKind.NETWORK)
            } else {
                UpdateHttpResponse.Ok(200, releaseJson())
            }
        }
        val result = UpdateChecker(client = client).check(current)
        assertTrue(result is UpdateCheckResult.Available)
        assertEquals(
            listOf(UpdateUrls.API_URL, UpdateUrls.GH_PROXY_PREFIX + UpdateUrls.API_URL),
            client.urls,
        )
    }

    @Test
    fun directTimeoutFallsBackToMirrorConfiguredPrefix() = runBlocking {
        val client = FakeClient { url ->
            if (url == UpdateUrls.API_URL) {
                UpdateHttpResponse.Error(UpdateHttpErrorKind.TIMEOUT)
            } else {
                UpdateHttpResponse.Ok(200, releaseJson())
            }
        }
        val config = UpdateCheckerConfig(apiFallbackPrefixes = listOf(UpdateUrls.GHFAST_PREFIX))
        val result = UpdateChecker(config = config, client = client).check(current)
        assertTrue(result is UpdateCheckResult.Available)
        assertEquals(
            listOf(UpdateUrls.API_URL, UpdateUrls.GHFAST_PREFIX + UpdateUrls.API_URL),
            client.urls,
        )
    }

    @Test
    fun invalidConfiguredMirrorPrefixIsNeverRequested() = runBlocking {
        val client = FakeClient { UpdateHttpResponse.Error(UpdateHttpErrorKind.NETWORK) }
        val config = UpdateCheckerConfig(
            apiFallbackPrefixes = listOf("https://evil.example/", "http://gh-proxy.com/"),
        )
        val result = UpdateChecker(config = config, client = client).check(current)
        assertTrue(result is UpdateCheckResult.Failed)
        assertEquals(listOf(UpdateUrls.API_URL), client.urls)
    }

    @Test
    fun rateLimitedDirectAndMirrorExplainsWithoutFakeUpdate() = runBlocking {
        val rateBody = """{"message":"API rate limit exceeded for 1.2.3.4."}"""
        val client = FakeClient { UpdateHttpResponse.Ok(403, rateBody, mapOf("x-ratelimit-remaining" to "0")) }
        val result = UpdateChecker(client = client).check(current)
        assertTrue(result is UpdateCheckResult.Failed)
        val failure = (result as UpdateCheckResult.Failed).failure
        assertEquals(UpdateFailureKind.RATE_LIMITED, failure.kind)
        assertTrue(failure.message.contains("限流"))
        assertEquals(2, client.urls.size)

        val mirroredOk = FakeClient { url ->
            if (url == UpdateUrls.API_URL) UpdateHttpResponse.Ok(429, "") else UpdateHttpResponse.Ok(200, releaseJson())
        }
        assertTrue(UpdateChecker(client = mirroredOk).check(current) is UpdateCheckResult.Available)
    }

    @Test
    fun noNetworkAndTimeoutBothFailWithReadableError() = runBlocking {
        val offline = FakeClient { UpdateHttpResponse.Error(UpdateHttpErrorKind.NETWORK) }
        val offlineResult = UpdateChecker(client = offline).check(current)
        assertTrue(offlineResult is UpdateCheckResult.Failed)
        val offlineFailure = (offlineResult as UpdateCheckResult.Failed).failure
        assertEquals(UpdateFailureKind.NETWORK, offlineFailure.kind)
        assertTrue(offlineFailure.message.contains("网络") || offlineFailure.message.contains("连接"))
        assertFalse(offlineFailure.message.contains("http"))

        val timeout = FakeClient { UpdateHttpResponse.Error(UpdateHttpErrorKind.TIMEOUT) }
        val timeoutResult = UpdateChecker(client = timeout).check(current)
        assertEquals(UpdateFailureKind.TIMEOUT, (timeoutResult as UpdateCheckResult.Failed).failure.kind)
        assertTrue(timeoutResult.failure.message.contains("超时"))
    }

    @Test
    fun htmlErrorPageAndMalformedJsonAreRejected() = runBlocking {
        val html = FakeClient { UpdateHttpResponse.Ok(200, "<html><body>502 Bad Gateway</body></html>") }
        val htmlResult = UpdateChecker(client = html).check(current)
        assertTrue(htmlResult is UpdateCheckResult.Failed)
        val failure = (htmlResult as UpdateCheckResult.Failed).failure
        assertEquals(UpdateFailureKind.INVALID_RESPONSE, failure.kind)
        assertFalse(failure.message.contains("<html"))
        assertEquals(2, html.urls.size)

        val notObject = FakeClient { UpdateHttpResponse.Ok(200, "[]") }
        assertTrue(UpdateChecker(client = notObject).check(current) is UpdateCheckResult.Failed)
    }

    @Test
    fun redirectResponseIsNotFollowedAndCanFallBack() = runBlocking {
        val client = FakeClient { url ->
            if (url == UpdateUrls.API_URL) UpdateHttpResponse.Ok(302, "")
            else UpdateHttpResponse.Ok(200, releaseJson())
        }
        val result = UpdateChecker(client = client).check(current)
        assertTrue(result is UpdateCheckResult.Available)
        assertEquals(
            listOf(UpdateUrls.API_URL, UpdateUrls.GH_PROXY_PREFIX + UpdateUrls.API_URL),
            client.urls,
        )
    }

    @Test
    fun draftPrereleaseAndAbnormalTagAreIgnored() = runBlocking {
        val draft = UpdateChecker(client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(draft = true)) })
            .check(current)
        assertEquals(UpdateFailureKind.NO_OFFICIAL_RELEASE, (draft as UpdateCheckResult.Failed).failure.kind)

        val prerelease = UpdateChecker(client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(prerelease = true)) })
            .check(current)
        assertEquals(UpdateFailureKind.NO_OFFICIAL_RELEASE, (prerelease as UpdateCheckResult.Failed).failure.kind)

        val badTag = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(tag = "v0.6.77-beta.1")) }
        val badResult = UpdateChecker(client = badTag).check(current)
        assertEquals(UpdateFailureKind.INVALID_TAG, (badResult as UpdateCheckResult.Failed).failure.kind)
        // 已拿到 GitHub 正常 JSON，标签异常不触发兜底、也不假装有新版本
        assertEquals(listOf(UpdateUrls.API_URL), badTag.urls)
    }

    @Test
    fun missingApkExplainsReasonInsteadOfFakingDownload() = runBlocking {
        val noApk = FakeClient {
            UpdateHttpResponse.Ok(200, releaseJson(assets = listOf(Triple("notes.txt", "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/notes.txt", 10))))
        }
        val noApkResult = UpdateChecker(client = noApk).check(current) as UpdateCheckResult.Available
        assertNull(noApkResult.asset)
        assertTrue(noApkResult.assetMissingMessage!!.contains("APK"))

        val onlyArm64 = listOf(
            Triple(
                "Kura-0.6.77-android-arm64-v8a.apk",
                "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android-arm64-v8a.apk",
                12_345_678L,
            ),
        )
        val wrongAbi = UpdateChecker(client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(assets = onlyArm64)) })
            .check(current.copy(abis = listOf("x86_64")))
        val wrongAbiResult = wrongAbi as UpdateCheckResult.Available
        assertNull(wrongAbiResult.asset)
        assertTrue(wrongAbiResult.assetMissingMessage!!.contains("架构"))
    }

    @Test
    fun maliciousAssetAndHtmlUrlsAreNotPassedThrough() = runBlocking {
        val json = releaseJson(
            htmlUrl = "javascript:alert(1)",
            assets = listOf(
                Triple(
                    "Kura-0.6.77-android.apk",
                    "https://evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
                    100,
                ),
            ),
        )
        val result = UpdateChecker(client = FakeClient { UpdateHttpResponse.Ok(200, json) }).check(current)
        val available = result as UpdateCheckResult.Available
        assertNull(available.asset)
        assertEquals(UpdateUrls.RELEASES_URL, available.releaseUrl)
        assertNotNull(available.assetMissingMessage)
    }

    @Test
    fun releaseNotesHtmlIsSanitizedInResult() = runBlocking {
        val json = releaseJson(body = "<h3>更新</h3><script>alert(1)</script><p>修复问题</p>")
        val result = UpdateChecker(client = FakeClient { UpdateHttpResponse.Ok(200, json) }).check(current)
        val notes = (result as UpdateCheckResult.Available).releaseNotes
        assertFalse(notes.contains("<"))
        assertFalse(notes.contains("alert(1)"))
        assertTrue(notes.contains("更新"))
        assertTrue(notes.contains("修复问题"))
    }

    @Test
    fun invalidCurrentVersionDoesNotRequestNetwork() = runBlocking {
        val client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson()) }
        val result = UpdateChecker(client = client).check(current.copy(versionName = "dev"))
        assertEquals(UpdateFailureKind.CURRENT_VERSION_INVALID, (result as UpdateCheckResult.Failed).failure.kind)
        assertTrue(client.urls.isEmpty())
    }

    @Test
    fun tagBuildMetadataVersionCodeBreaksTie() = runBlocking {
        val result = UpdateChecker(
            client = FakeClient { UpdateHttpResponse.Ok(200, releaseJson(tag = "v0.6.76+677")) },
        ).check(current)
        val available = result as UpdateCheckResult.Available
        assertEquals("0.6.76", available.latestVersion)
        assertEquals(677, available.latestVersionCode)
    }

    @Test
    fun missingTagJsonIsInvalidResponseNotFakeUpdate() = runBlocking {
        val result = UpdateChecker(
            client = FakeClient { UpdateHttpResponse.Ok(200, """{"message":"Bad gateway"}""") },
        ).check(current)
        val failure = (result as UpdateCheckResult.Failed).failure
        assertEquals(UpdateFailureKind.INVALID_RESPONSE, failure.kind)

        val emptyObject = UpdateChecker(
            client = FakeClient { UpdateHttpResponse.Ok(200, "{}") },
        ).check(current)
        assertEquals(
            UpdateFailureKind.INVALID_RESPONSE,
            (emptyObject as UpdateCheckResult.Failed).failure.kind,
        )
    }

    @Test
    fun realHttpClientRejectsNonWhitelistedUrlsBeforeNetwork() = runBlocking {
        val client = HttpUrlUpdateClient(UpdateCheckerConfig())
        val bad = client.get("http://127.0.0.1:8080/Kura-0.6.77-android.apk")
        assertTrue(bad is UpdateHttpResponse.Error)
        assertEquals(UpdateHttpErrorKind.INVALID_URL, (bad as UpdateHttpResponse.Error).kind)

        val badHost = client.get("https://evil.example/releases/latest")
        assertTrue(badHost is UpdateHttpResponse.Error)
        assertEquals(UpdateHttpErrorKind.INVALID_URL, (badHost as UpdateHttpResponse.Error).kind)
    }
}

