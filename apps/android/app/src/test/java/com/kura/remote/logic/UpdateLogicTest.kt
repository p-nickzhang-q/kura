package com.kura.remote.logic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateLogicTest {

    @Test
    fun semverCompareOrdersNumericComponents() {
        assertEquals(0, SemVer(0, 6, 76).compareTo(SemVer(0, 6, 76)))
        assertTrue(SemVer(0, 6, 77) > SemVer(0, 6, 76))
        assertTrue(SemVer(0, 7, 0) > SemVer(0, 6, 99))
        assertTrue(SemVer(1, 0, 0) > SemVer(0, 99, 99))
        // 字符串比较会误判 "0.10.0" < "0.4.9"
        assertTrue(SemVer(0, 10, 0) > SemVer(0, 4, 9))
        assertFalse(SemVer(0, 4, 9) > SemVer(0, 10, 0))
        assertEquals("0.6.77", SemVer(0, 6, 77).text())
    }

    @Test
    fun parseTagAcceptsOnlyOfficialSemver() {
        assertEquals(SemVer(0, 6, 77), SemVer.parseTag("v0.6.77"))
        assertEquals(SemVer(0, 6, 77), SemVer.parseTag("V0.6.77"))
        assertEquals(SemVer(0, 6, 77), SemVer.parseTag(" 0.6.77 "))
        assertEquals(SemVer(1, 2, 3), SemVer.parseTag("v1.2.3"))

        assertNull(SemVer.parseTag(""))
        assertNull(SemVer.parseTag("latest"))
        assertNull(SemVer.parseTag("v0.6"))
        assertNull(SemVer.parseTag("v0.6.77.1"))
        assertNull(SemVer.parseTag("v0.6.77-beta.1"))
        assertNull(SemVer.parseTag("v0.6.77+build.9"))
        assertNull(SemVer.parseTag("v01.2.3"))
        assertNull(SemVer.parseTag("v1.2.-3"))
        assertNull(SemVer.parseTag("v999999999999.0.0"))
        assertNull(SemVer.parseTag("vabc.1.2"))
        assertNull(SemVer.parseTag("v1.2.3\n<script>"))
    }

    @Test
    fun parseOfficialTagCanCarryOptionalVersionCode() {
        assertEquals(OfficialTag(SemVer(0, 6, 77), 677), parseOfficialTag("v0.6.77+677"))
        assertEquals(OfficialTag(SemVer(0, 6, 77), null), parseOfficialTag("v0.6.77"))
        assertEquals(OfficialTag(SemVer(0, 6, 77), 677), parseOfficialTag("0.6.77+677"))

        // 预发布 / 非数字元数据 / 异常 tag 一律忽略
        assertNull(parseOfficialTag("v0.6.77-beta.1"))
        assertNull(parseOfficialTag("v0.6.77+build"))
        assertNull(parseOfficialTag("v0.6.77+677+1"))
        assertNull(parseOfficialTag("v0.6.77+"))
        assertNull(parseOfficialTag("release-0.6.77"))
    }

    @Test
    fun androidOnlyPatchTagParsesAndTieBreaksSameVersionName() {
        val tag = parseOfficialTag("v0.6.84+685")
        assertEquals(OfficialTag(SemVer(0, 6, 84), 685), tag)
        assertNotNull(tag)
        assertTrue(isUpdateAvailable(tag!!.version, tag.versionCode, SemVer(0, 6, 84), 684))
        assertFalse(isUpdateAvailable(tag.version, tag.versionCode, SemVer(0, 6, 84), 685))
        val asset = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84+685/Kura-0.6.84-android.apk"
        assertTrue(UpdateUrls.isValidReleaseAssetUrl(asset, "Kura-0.6.84-android.apk"))
        assertTrue(UpdateUrls.isAllowedExternalUrl(asset))
        assertEquals(
            asset,
            pickApkAsset(
                listOf(UpdateAsset("Kura-0.6.84-android.apk", asset, 51_000_000)),
                listOf("arm64-v8a"),
            )?.downloadUrl,
        )
    }

    @Test
    fun githubEncodedPlusInReleaseDownloadUrlIsAcceptedStrictly() {
        val encoded = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%2B686/Kura-0.6.84-android.apk"
        val lower = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%2b686/Kura-0.6.84-android.apk"
        val literal = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84+686/Kura-0.6.84-android.apk"
        assertTrue(UpdateUrls.isValidReleaseAssetUrl(encoded, "Kura-0.6.84-android.apk"))
        assertTrue(UpdateUrls.isValidReleaseAssetUrl(lower, "Kura-0.6.84-android.apk"))
        assertTrue(UpdateUrls.isValidReleaseAssetUrl(literal, "Kura-0.6.84-android.apk"))
        assertTrue(UpdateUrls.isAllowedExternalUrl(encoded))
        assertEquals(encoded, UpdateUrls.buildDownloadUrl(encoded, UpdateDownloadSource.GITHUB_OFFICIAL))
        val proxy = UpdateUrls.buildDownloadUrl(encoded, UpdateDownloadSource.GH_PROXY)
        assertNotNull(proxy)
        assertEquals("https://gh-proxy.com/$encoded", proxy)
        assertTrue(UpdateUrls.isAllowedExternalUrl(proxy!!))
        val fast = UpdateUrls.buildDownloadUrl(encoded, UpdateDownloadSource.GHFAST)
        assertNotNull(fast)
        assertTrue(UpdateUrls.isAllowedExternalUrl(fast!!))
        assertTrue(UpdateUrls.isAllowedExternalUrl("https://github.com/p-nickzhang-q/kura/releases/tag/v0.6.84%2B686"))
        // encoded 资产能被 pickApkAsset 选中, expectedName 仍严格匹配
        val asset = UpdateAsset("Kura-0.6.84-android.apk", encoded, 51_000_000)
        assertEquals(
            asset,
            pickApkAsset(listOf(UpdateAsset("other.txt", "$literal.x", 1), asset), listOf("arm64-v8a")),
        )
        assertFalse(UpdateUrls.isValidReleaseAssetUrl(encoded, "Kura-0.6.84-android-arm64-v8a.apk"))
        // 归一化只认 %2B/%2b, 其它百分号编码一律拒绝
        assertEquals("https://x/v0.6.84+686/a.apk", decodeGitHubPlus("https://x/v0.6.84%2B686/a.apk"))
        assertEquals("https://x/v0.6.84+686/a.apk", decodeGitHubPlus("https://x/v0.6.84%2b686/a.apk"))
        val badEncoded = listOf(
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%2f686/Kura-0.6.84-android.apk",
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%252B686/Kura-0.6.84-android.apk",
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%2B686/Kura-0.6.84-android.apk?token=1",
            "https://github.com/p-nickzhang-q/kura/releases/download/..%2f/../Kura-0.6.84-android.apk",
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%2B%2F686/Kura-0.6.84-android.apk",
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.84%2B686/Kura-0.6.84-android.apk%00",
            "https://evil.example/p-nickzhang-q/kura/releases/download/v0.6.84%2B686/Kura-0.6.84-android.apk",
        )
        for (url in badEncoded) {
            assertFalse("应拒绝: $url", UpdateUrls.isValidReleaseAssetUrl(url))
            assertFalse("应拒绝: $url", UpdateUrls.isAllowedExternalUrl(url))
            assertNull("应拒绝: $url", UpdateUrls.buildDownloadUrl(url, UpdateDownloadSource.GITHUB_OFFICIAL))
        }
        assertNull(decodeGitHubPlus("https://x/%2f"))
        assertNull(decodeGitHubPlus("https://x/%"))
        assertNull(decodeGitHubPlus("https://x/%2"))
    }

    @Test
    fun versionComparisonUsesVersionCodeOnlyAsTieBreak() {
        assertTrue(isUpdateAvailable(SemVer(0, 6, 77), null, SemVer(0, 6, 76), 676))
        assertTrue(isUpdateAvailable(SemVer(0, 6, 77), 660, SemVer(0, 6, 76), 676))
        assertFalse(isUpdateAvailable(SemVer(0, 6, 76), null, SemVer(0, 6, 76), 676))
        assertTrue(isUpdateAvailable(SemVer(0, 6, 76), 677, SemVer(0, 6, 76), 676))
        assertFalse(isUpdateAvailable(SemVer(0, 6, 76), 676, SemVer(0, 6, 76), 676))
        assertFalse(isUpdateAvailable(SemVer(0, 6, 76), 675, SemVer(0, 6, 76), 676))
        assertFalse(isUpdateAvailable(SemVer(0, 6, 75), 999, SemVer(0, 6, 76), 676))
    }

    @Test
    fun pickApkAssetMatchesKuraAndroidNamingAndAbi() {
        val assetUrl = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/"
        val assets = listOf(
            UpdateAsset("Kura-0.6.77-windows.zip", "${assetUrl}Kura-0.6.77-windows.zip", 10),
            UpdateAsset("Kura-0.6.77-android.apk.sha256", "${assetUrl}Kura-0.6.77-android.apk.sha256", 1),
            UpdateAsset("other-0.6.77-android.apk", "${assetUrl}other-0.6.77-android.apk", 100),
            UpdateAsset("Kura-0.6.77-android-arm64-v8a.apk", "${assetUrl}Kura-0.6.77-android-arm64-v8a.apk", 300),
            UpdateAsset("Kura-0.6.77-android-armeabi-v7a.apk", "${assetUrl}Kura-0.6.77-android-armeabi-v7a.apk", 200),
        )

        assertEquals(
            "Kura-0.6.77-android-arm64-v8a.apk",
            pickApkAsset(assets, listOf("arm64-v8a", "armeabi-v7a"))?.name,
        )
        assertEquals(
            "Kura-0.6.77-android-armeabi-v7a.apk",
            pickApkAsset(assets, listOf("armeabi-v7a"))?.name,
        )
        // 设备有 x86_64 但 release 只有 ARM 分包，不硬塞不兼容包
        assertNull(pickApkAsset(assets, listOf("x86_64")))

        val universal = listOf(
            UpdateAsset("Kura-0.6.77-android.apk", "${assetUrl}Kura-0.6.77-android.apk", 400),
            UpdateAsset("Kura-0.6.77-android-universal.apk", "${assetUrl}Kura-0.6.77-android-universal.apk", 450),
        )
        assertEquals(
            "Kura-0.6.77-android-universal.apk",
            pickApkAsset(universal, listOf("arm64-v8a"))?.name,
        )
        assertEquals("Kura-0.6.77-android.apk", pickApkAsset(universal.take(1), listOf("x86_64"))?.name)
        assertEquals("Kura-0.6.77-android.apk", pickApkAsset(universal.take(1), emptyList())?.name)
    }

    @Test
    fun pickApkAssetSkipsInvalidUrlsAndCaseInsensitiveName() {
        val assets = listOf(
            UpdateAsset("Kura-0.6.77-android.apk", "http://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk"),
            UpdateAsset("Kura-0.6.77-android.apk", "https://evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk"),
            UpdateAsset("Kura-0.6.77-android.apk", "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk?token=abc"),
            UpdateAsset("Kura-0.6.77-android.apk", "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk"),
            UpdateAsset("KURA-0.6.77-ANDROID-ARM64-V8A.APK", "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/KURA-0.6.77-ANDROID-ARM64-V8A.APK"),
        )
        assertEquals(
            "KURA-0.6.77-ANDROID-ARM64-V8A.APK",
            pickApkAsset(assets, listOf("arm64-v8a"))?.name,
        )
        assertNull(pickApkAsset(emptyList(), listOf("arm64-v8a")))
        assertNull(
            pickApkAsset(
                listOf(UpdateAsset("Kura-0.6.77-android.apk", "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/other.apk")),
                listOf("arm64-v8a"),
            ),
        )
    }

    @Test
    fun mirrorUrlsUseFixedPrefixesAndRejectUnsafeSchemes() {
        val asset = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk"
        assertEquals(
            "https://gh-proxy.com/$asset",
            UpdateUrls.buildMirrorUrl("https://gh-proxy.com/", asset),
        )
        assertEquals(
            "https://gh-proxy.com/$asset",
            UpdateUrls.buildMirrorUrl("https://gh-proxy.com", asset),
        )
        assertEquals(
            "https://ghfast.top/$asset",
            UpdateUrls.buildMirrorUrl("https://ghfast.top/", asset),
        )
        assertEquals(
            "https://gh-proxy.com/${UpdateUrls.API_URL}",
            UpdateUrls.buildMirrorUrl(UpdateUrls.GH_PROXY_PREFIX, UpdateUrls.API_URL),
        )

        // 非白名单节点、明文、带用户信息/路径/查询的节点一律拒绝
        assertNull(UpdateUrls.buildMirrorUrl("http://gh-proxy.com/", asset))
        assertNull(UpdateUrls.buildMirrorUrl("https://evil.example/", asset))
        assertNull(UpdateUrls.buildMirrorUrl("https://gh-proxy.com@evil.example/", asset))
        assertNull(UpdateUrls.buildMirrorUrl("https://gh-proxy.com/foo/", asset))
        assertNull(UpdateUrls.buildMirrorUrl("https://gh-proxy.com/?x=1", asset))

        // 目标只允许白名单 HTTPS 地址，拒绝任意 scheme / 编码绕过 / 查询串
        val badTargets = listOf(
            "javascript:alert(1)",
            "file:///sdcard/Download/Kura-0.6.77-android.apk",
            "http://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://github.com.evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://github.com@evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "$asset?token=secret",
            "$asset#frag",
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/..%2fKura-0.6.77-android.apk",
            " https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk\n",
        )
        for (target in badTargets) {
            assertNull("应拒绝: $target", UpdateUrls.buildMirrorUrl(UpdateUrls.GH_PROXY_PREFIX, target))
        }
    }

    @Test
    fun urlPolicyWhitelistsOnlyGithubAndMirrorAssetUrls() {
        val asset = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk"
        val release = "https://github.com/p-nickzhang-q/kura/releases/tag/v0.6.77"

        assertTrue(UpdateUrls.isValidReleaseAssetUrl(asset))
        assertTrue(UpdateUrls.isValidReleasePageUrl(release))
        assertTrue(UpdateUrls.isAllowedExternalUrl(asset))
        assertTrue(UpdateUrls.isAllowedExternalUrl(release))
        assertTrue(UpdateUrls.isAllowedExternalUrl("https://gh-proxy.com/$asset"))
        assertTrue(UpdateUrls.isAllowedExternalUrl("https://ghfast.top/$asset"))

        val bad = listOf(
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "file:///sdcard/x.apk",
            "content://x",
            "http://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://github.com.evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://github.com:443.evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://github.com@evil.example/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk",
            "https://gh-proxy.com/https://evil.example/Kura-0.6.77-android.apk",
            "https://gh-proxy.com/https%3A%2F%2Fgithub.com%2Fp-nickzhang-q%2Fkura%2Freleases%2Fdownload%2Fv0.6.77%2FKura-0.6.77-android.apk",
            "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/NotKura.apk",
            "https://github.com/other/repo/releases/download/v0.6.77/Kura-0.6.77-android.apk",
        )
        for (url in bad) {
            assertFalse("应拒绝: $url", UpdateUrls.isAllowedExternalUrl(url))
        }
    }

    @Test
    fun downloadSourceSelectsExpectedUrl() {
        val asset = "https://github.com/p-nickzhang-q/kura/releases/download/v0.6.77/Kura-0.6.77-android.apk"
        assertEquals(asset, UpdateUrls.buildDownloadUrl(asset, UpdateDownloadSource.GITHUB_OFFICIAL))
        assertEquals(
            "https://gh-proxy.com/$asset",
            UpdateUrls.buildDownloadUrl(asset, UpdateDownloadSource.GH_PROXY),
        )
        assertEquals(
            "https://ghfast.top/$asset",
            UpdateUrls.buildDownloadUrl(asset, UpdateDownloadSource.GHFAST),
        )
        assertNull(UpdateUrls.buildDownloadUrl("javascript:alert(1)", UpdateDownloadSource.GITHUB_OFFICIAL))
        assertNull(UpdateUrls.buildDownloadUrl("javascript:alert(1)", UpdateDownloadSource.GH_PROXY))
    }

    @Test
    fun releaseNotesSanitizerProducesBoundedPlainText() {
        val raw = """
            <h3>修复</h3>
            <script>alert(1)</script>
            <p>安卓更新检查 &amp; 下载源选择<br/>支持局域网 token 不泄露</p>
            <style>body { color: red; }</style>
            <img src="https://evil.example/x.png" onerror="alert(2)"/>
            <a href="javascript:alert(3)">链接文字</a>
        """.trimIndent()
        val notes = sanitizeReleaseNotes(raw, 200)
        assertFalse(notes.contains("<"))
        assertFalse(notes.contains(">"))
        assertFalse(notes.contains("alert(1)"))
        assertFalse(notes.contains("body { color"))
        assertFalse(notes.contains("evil.example"))
        assertFalse(notes.contains("alert(2)"))
        assertTrue(notes.contains("修复"))
        assertTrue(notes.contains("安卓更新检查 & 下载源选择"))
        assertTrue(notes.contains("支持局域网 token 不泄露"))
        assertTrue(notes.contains("链接文字"))
        assertFalse(notes.contains("javascript:"))

        assertEquals("", sanitizeReleaseNotes("   <br><script>x</script>  \n  ", 100))
        val long = "a".repeat(500) + "\n<b>tail</b>"
        val clipped = sanitizeReleaseNotes(long, 40)
        assertTrue(clipped.length <= 41)
        assertTrue(clipped.endsWith("…"))

        // 控制符 / 双向覆盖字符被清掉，不改变显示方向
        val dirty = "ok\u0000\u202Eevil\u0007"
        assertEquals("okevil", sanitizeReleaseNotes(dirty, 100))

        // 实体编码的标签不解码成可执行 HTML，保留为纯文本
        val encoded = sanitizeReleaseNotes("&lt;script&gt;alert(1)&lt;/script&gt;", 100)
        assertFalse(encoded.contains("<"))
        assertTrue(encoded.contains("&lt;script&gt;"))
    }

    @Test
    fun releaseDateSanitizerOnlyAcceptsIsoDatePrefix() {
        assertEquals("2026-12-22", sanitizeReleaseDate("2026-12-22T10:30:00Z"))
        assertEquals("", sanitizeReleaseDate(""))
        assertEquals("", sanitizeReleaseDate("2026/12/22"))
        assertEquals("", sanitizeReleaseDate("<img src=x>"))
        assertEquals("", sanitizeReleaseDate("2026-12-22T10:30:00Z\n<script>"))
    }
}
