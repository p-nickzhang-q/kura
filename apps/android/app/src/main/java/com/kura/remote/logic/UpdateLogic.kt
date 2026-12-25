package com.kura.remote.logic

import java.net.URI

/**
 * 应用内版本更新检查的纯逻辑:
 * - 正式版 tag 解析与版本比较 (版本号 / versionCode)
 * - APK 资产命名与设备 ABI 选择
 * - 更新 URL 白名单校验与公益加速节点拼接
 * - 更新说明的纯文本清洗 (不含 HTML/脚本, 有上限)
 *
 * 不读环境变量、不读 SharedPreferences、不碰网络; 所有网络 IO 在 data/UpdateChecker.kt。
 */

data class SemVer(
    val major: Int,
    val minor: Int,
    val patch: Int,
) : Comparable<SemVer> {
    override fun compareTo(other: SemVer): Int {
        if (major != other.major) return major.compareTo(other.major)
        if (minor != other.minor) return minor.compareTo(other.minor)
        return patch.compareTo(other.patch)
    }

    fun text(): String = "$major.$minor.$patch"

    companion object {
        private val STRICT_TAG = Regex("^[vV]?(\\d+)\\.(\\d+)\\.(\\d+)$")

        /** 仅接受 vX.Y.Z / X.Y.Z 的正式语义化版本; 预发布、异常 tag 一律返回 null。 */
        fun parseTag(raw: String): SemVer? {
            val text = raw.trim()
            if (text.isEmpty() || text.length > 64) return null
            val match = STRICT_TAG.matchEntire(text) ?: return null
            return fromMatch(match) ?: return null
        }

        internal fun fromMatch(match: MatchResult): SemVer? {
            val major = parseComponent(match.groupValues[1]) ?: return null
            val minor = parseComponent(match.groupValues[2]) ?: return null
            val patch = parseComponent(match.groupValues[3]) ?: return null
            return SemVer(major, minor, patch)
        }

        internal fun parseComponent(raw: String): Int? {
            if (raw.isEmpty() || raw.length > 9) return null
            if (raw.length > 1 && raw[0] == '0') return null
            return raw.toIntOrNull()?.takeIf { it >= 0 }
        }
    }
}

data class OfficialTag(
    val version: SemVer,
    val versionCode: Int? = null,
)

/**
 * 解析 GitHub Release tag:
 * 允许 v0.6.77 或 v0.6.77+677 (build metadata 纯数字时作为可选 versionCode);
 * 预发布 -beta.1、非数字后缀、异常格式一律忽略。
 */
fun parseOfficialTag(raw: String): OfficialTag? {
    val text = raw.trim()
    if (text.isEmpty() || text.length > 80) return null
    val match = Regex("^[vV]?(\\d+)\\.(\\d+)\\.(\\d+)(?:\\+(\\d+))?$").matchEntire(text) ?: return null
    val version = SemVer.fromMatch(match) ?: return null
    val codeRaw = match.groupValues[4]
    val code = if (codeRaw.isEmpty()) null else SemVer.parseComponent(codeRaw)
    if (codeRaw.isNotEmpty() && code == null) return null
    return OfficialTag(version, code)
}

/** versionName 先比语义化版本; 版本相等时用 versionCode 做 tie-break (仅在 Release 提供时)。 */
fun isUpdateAvailable(
    latest: SemVer,
    latestVersionCode: Int?,
    current: SemVer,
    currentVersionCode: Int,
): Boolean {
    val cmp = latest.compareTo(current)
    if (cmp != 0) return cmp > 0
    return latestVersionCode != null && latestVersionCode > currentVersionCode
}

data class CurrentVersion(
    val versionName: String,
    val versionCode: Int,
    val abis: List<String> = emptyList(),
)

data class UpdateAsset(
    val name: String,
    val downloadUrl: String,
    val sizeBytes: Long = 0L,
)

enum class UpdateDownloadSource {
    GITHUB_OFFICIAL,
    GH_PROXY,
    GHFAST,
}

enum class UpdateFailureKind {
    NETWORK,
    TIMEOUT,
    RATE_LIMITED,
    HTTP,
    REDIRECT,
    INVALID_RESPONSE,
    INVALID_TAG,
    NO_OFFICIAL_RELEASE,
    CURRENT_VERSION_INVALID,
    UNKNOWN,
}

data class UpdateFailure(
    val kind: UpdateFailureKind,
    val message: String,
)

sealed interface UpdateCheckResult {
    data class UpToDate(
        val currentVersion: String,
        val latestVersion: String,
        val latestVersionCode: Int?,
        val releaseDate: String,
        val releaseUrl: String,
    ) : UpdateCheckResult

    data class Available(
        val currentVersion: String,
        val currentVersionCode: Int,
        val latestVersion: String,
        val latestVersionCode: Int?,
        val releaseDate: String,
        val releaseNotes: String,
        val releaseUrl: String,
        val asset: UpdateAsset?,
        val assetMissingMessage: String?,
    ) : UpdateCheckResult

    data class Failed(val failure: UpdateFailure) : UpdateCheckResult
}

interface UpdateCheckService {
    suspend fun check(current: CurrentVersion): UpdateCheckResult
}

data class UpdateCheckerConfig(
    val apiUrl: String = UpdateUrls.API_URL,
    val apiFallbackPrefixes: List<String> = listOf(UpdateUrls.GH_PROXY_PREFIX),
    val releasesUrl: String = UpdateUrls.RELEASES_URL,
    val connectTimeoutMs: Int = 6_000,
    val readTimeoutMs: Int = 8_000,
    val maxBodyBytes: Int = 256 * 1024,
)

enum class UpdateHttpErrorKind {
    NETWORK,
    TIMEOUT,
    REDIRECT,
    INVALID_URL,
    INVALID_RESPONSE,
    TOO_LARGE,
}

sealed interface UpdateHttpResponse {
    data class Ok(
        val status: Int,
        val body: String,
        val headers: Map<String, String> = emptyMap(),
    ) : UpdateHttpResponse

    data class Error(
        val kind: UpdateHttpErrorKind,
        val detail: String? = null,
    ) : UpdateHttpResponse
}

interface UpdateHttpClient {
    suspend fun get(url: String): UpdateHttpResponse
}

/**
 * 更新相关 URL 的唯一白名单。
 * 只接受 HTTPS + 固定域名, 不含 token / query; 公益节点只转发 GitHub 公开 API 与安装包。
 */
object UpdateUrls {
    const val OWNER_REPO = "p-nickzhang-q/kura"
    const val API_URL = "https://api.github.com/repos/p-nickzhang-q/kura/releases/latest"
    const val RELEASES_URL = "https://github.com/p-nickzhang-q/kura/releases/latest"
    const val GH_PROXY_PREFIX = "https://gh-proxy.com/"
    const val GHFAST_PREFIX = "https://ghfast.top/"

    private val ALLOWED_MIRROR_HOSTS = setOf("gh-proxy.com", "ghfast.top")
    private val API_PATH = "/repos/p-nickzhang-q/kura/releases/latest"
    private val RELEASE_PAGE_PATH = Regex(
        "^/p-nickzhang-q/kura/releases(?:/(?:latest|tag/[A-Za-z0-9._+-]+))?$",
    )
    private val ASSET_PATH = Regex(
        "^/p-nickzhang-q/kura/releases/download/([A-Za-z0-9._+-]+)/([^/]+)$",
    )
    private val KURA_ANDROID_APK = Regex(
        "^kura[-_][a-z0-9._+-]*[-_]android(?:[-_][a-z0-9._-]+)?\\.apk$",
        RegexOption.IGNORE_CASE,
    )

    /** 严格 HTTPS URL 解析: 拒绝空白/控制符/非 ASCII/百分号编码/反斜杠, 无 userinfo/query/fragment。 */
    private fun strictHttps(raw: String, allowEmptyPath: Boolean = false): URI? {
        if (raw.isEmpty() || raw.length > 4096) return null
        for (ch in raw) {
            val code = ch.code
            if (code <= 0x20 || code >= 0x7f) return null
            if (ch == '%' || ch == '\\') return null
        }
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            return null
        }
        if (uri.scheme != "https") return null
        val host = uri.host ?: return null
        if (host.isEmpty()) return null
        if (uri.rawUserInfo != null) return null
        if (uri.rawQuery != null || uri.rawFragment != null) return null
        if (uri.rawAuthority != host) return null // 拒绝非默认端口/前导 @ 等 authority 变体
        val path = uri.rawPath.orEmpty()
        if (allowEmptyPath) {
            if (path.isNotEmpty() && path != "/") return null
        } else {
            if (!path.startsWith("/") || path == "/") return null
        }
        if (path.contains("/../") || path.endsWith("/..")) return null
        return uri
    }

    fun isValidApiUrl(url: String): Boolean {
        val uri = strictHttps(url) ?: return false
        return uri.host == "api.github.com" && uri.rawPath == API_PATH
    }

    fun isValidReleasePageUrl(url: String): Boolean {
        val normalized = decodeGitHubPlus(url) ?: return false
        val uri = strictHttps(normalized) ?: return false
        if (uri.host != "github.com") return false
        return RELEASE_PAGE_PATH.matches(uri.rawPath.orEmpty())
    }

    fun isKuraAndroidApkName(name: String): Boolean =
        name.length in 5..160 && KURA_ANDROID_APK.matches(name)

    /** 只接受 GitHub 官方 release download 路径下、文件名与资产名一致的 Kura Android APK。 */
    fun isValidReleaseAssetUrl(url: String, expectedName: String? = null): Boolean {
        // GitHub API 会把 tag 里的 `+` 编码成 `%2B`; 只归一化这一种编码, 其它 `%XX` 仍由 strictHttps 拒绝。
        val normalized = decodeGitHubPlus(url) ?: return false
        val uri = strictHttps(normalized) ?: return false
        if (uri.host != "github.com") return false
        val match = ASSET_PATH.matchEntire(uri.rawPath.orEmpty()) ?: return false
        val fileName = match.groupValues[2]
        if (!isKuraAndroidApkName(fileName)) return false
        if (expectedName != null && fileName != expectedName) return false
        return true
    }

    /** 规范化公益节点前缀: 只允许固定白名单域名 + 根路径。 */
    fun normalizeMirrorPrefix(prefix: String): String? {
        val uri = strictHttps(prefix.trim(), allowEmptyPath = true) ?: return null
        val host = uri.host ?: return null
        if (host !in ALLOWED_MIRROR_HOSTS) return null
        return "https://$host/"
    }

    /** 镜像 URL = 规范化节点前缀 + 原始 HTTPS GitHub URL (不二次编码, 与节点实际格式一致)。 */
    fun buildMirrorUrl(prefix: String, targetUrl: String): String? {
        val normalizedPrefix = normalizeMirrorPrefix(prefix) ?: return null
        val targetAllowed = isValidApiUrl(targetUrl) || isValidReleaseAssetUrl(targetUrl)
        if (!targetAllowed) return null
        return normalizedPrefix + targetUrl
    }

    private fun mirrorTarget(url: String): String? {
        // 镜像路径直拼官方 URL, 可能带 GitHub 的 `%2B` tag 编码; 同样只归一化这一种编码。
        val normalized = decodeGitHubPlus(url) ?: return null
        val uri = strictHttps(normalized) ?: return null
        val host = uri.host ?: return null
        if (host !in ALLOWED_MIRROR_HOSTS) return null
        val path = uri.rawPath.orEmpty()
        if (!path.startsWith("/https://")) return null
        val target = path.removePrefix("/")
        return target.takeIf { isValidReleaseAssetUrl(it) || isValidApiUrl(it) || isValidReleasePageUrl(it) }
    }

    /** 检查器只允许请求 GitHub API 或白名单节点转发的 API URL。 */
    fun isAllowedFetchUrl(url: String): Boolean =
        isValidApiUrl(url) || (mirrorTarget(url)?.let { isValidApiUrl(it) } == true)

    /** 界面交给系统浏览器/下载器的 URL: 只允许 GitHub Release 页、官方 APK、白名单节点的 APK。 */
    fun isAllowedExternalUrl(url: String): Boolean {
        if (isValidReleasePageUrl(url) || isValidReleaseAssetUrl(url)) return true
        val target = mirrorTarget(url) ?: return false
        return isValidReleaseAssetUrl(target)
    }

    fun buildDownloadUrl(assetUrl: String, source: UpdateDownloadSource): String? {
        if (!isValidReleaseAssetUrl(assetUrl)) return null
        return when (source) {
            UpdateDownloadSource.GITHUB_OFFICIAL -> assetUrl
            UpdateDownloadSource.GH_PROXY -> buildMirrorUrl(GH_PROXY_PREFIX, assetUrl)
            UpdateDownloadSource.GHFAST -> buildMirrorUrl(GHFAST_PREFIX, assetUrl)
        }
    }
}

/**
 * 只解码 GitHub Release 对 tag/路径中 `+` 的百分号编码 (`%2B` / `%2b`);
 * 其它任何 `%` 编码 (如 `%2f`、`%252B`) 一律返回 null, 交给调用方拒绝。
 */
internal fun decodeGitHubPlus(raw: String): String? {
    if (raw.indexOf('%') < 0) return raw
    val out = StringBuilder(raw.length)
    var i = 0
    while (i < raw.length) {
        val ch = raw[i]
        if (ch == '%') {
            if (i + 2 < raw.length && raw[i + 1] == '2' && (raw[i + 2] == 'B' || raw[i + 2] == 'b')) {
                out.append('+')
                i += 3
            } else {
                return null
            }
        } else {
            out.append(ch)
            i += 1
        }
    }
    return out.toString()
}

private fun normalizeAbi(raw: String): String = when (raw.trim().lowercase()) {
    "arm64-v8a", "arm64", "aarch64" -> "arm64-v8a"
    "armeabi-v7a", "armeabi", "armv7", "armv7l", "arm32" -> "armeabi-v7a"
    "x86_64", "x64" -> "x86_64"
    "x86", "i386", "i686" -> "x86"
    "universal" -> "universal"
    else -> raw.trim().lowercase()
}

private fun assetAbi(name: String): String {
    val lower = name.lowercase()
    return when {
        lower.contains("arm64-v8a") || lower.contains("arm64") || lower.contains("aarch64") -> "arm64-v8a"
        lower.contains("armeabi-v7a") || lower.contains("armeabi") || lower.contains("armv7") -> "armeabi-v7a"
        lower.contains("x86_64") -> "x86_64"
        lower.contains("-x86.") || lower.contains("-x86-") || lower.contains("_x86.") -> "x86"
        else -> "universal"
    }
}

private fun isExplicitUniversal(name: String): Boolean =
    name.lowercase().contains("universal")

/**
 * 只从 GitHub 返回的资产里选当前 Kura 的 Android APK:
 * - 文件名必须符合 `Kura-<ver>-android[-<abi>].apk` 且下载链接通过白名单校验
 * - 优先匹配设备 ABI 顺序, 其次 universal/无 ABI 包; 无匹配返回 null (不硬塞不兼容包)
 */
fun pickApkAsset(
    assets: List<UpdateAsset>,
    preferredAbis: List<String> = emptyList(),
): UpdateAsset? {
    val candidates = assets.filter {
        UpdateUrls.isKuraAndroidApkName(it.name) &&
            UpdateUrls.isValidReleaseAssetUrl(it.downloadUrl, it.name)
    }
    if (candidates.isEmpty()) return null

    val prefs = preferredAbis.map(::normalizeAbi).filter { it.isNotEmpty() && it != "universal" }
    for (abi in prefs) {
        candidates.firstOrNull { assetAbi(it.name) == abi }?.let { return it }
    }

    val universal = candidates.filter { assetAbi(it.name) == "universal" }
    universal.firstOrNull { isExplicitUniversal(it.name) }?.let { return it }
    universal.firstOrNull()?.let { return it }
    if (preferredAbis.isEmpty()) return candidates.firstOrNull()
    return null
}

private val SCRIPT_STYLE_BLOCK = Regex("(?is)<(script|style)\\b[^>]*>.*?</\\1\\s*>")
private val UNCLOSED_SCRIPT_STYLE = Regex("(?is)<(script|style)\\b[^>]*>.*$")
private val BREAK_TAG = Regex("(?i)<br\\s*/?>")
private val BLOCK_END_TAG = Regex("(?i)</(p|div|li|h[1-6]|tr|pre|blockquote)\\s*>")
private val ANY_TAG = Regex("(?s)<[^>]*>")

/**
 * 更新说明只按纯文本展示:
 * - 去掉 script/style 整块与所有 HTML 标签, 不加载任何远程资源
 * - 清掉控制符与双向覆盖字符, 规整空白/空行
 * - 截断到 maxChars, 超长加省略号
 */
fun sanitizeReleaseNotes(raw: String, maxChars: Int = 1200): String {
    if (raw.isEmpty() || maxChars <= 0) return ""
    var text = raw.take(50_000)
    text = SCRIPT_STYLE_BLOCK.replace(text, " ")
    text = UNCLOSED_SCRIPT_STYLE.replace(text, " ")
    text = BREAK_TAG.replace(text, "\n")
    text = BLOCK_END_TAG.replace(text, "\n")
    var previous: String
    var guard = 0
    do {
        previous = text
        text = ANY_TAG.replace(text, "")
        guard++
    } while (text != previous && guard < 4)

    text = text
        .replace("&amp;", "&")
        .replace("&nbsp;", " ")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")

    val cleaned = StringBuilder(text.length)
    var i = 0
    while (i < text.length) {
        val ch = text[i]
        when {
            ch == '\r' -> {
                if (i + 1 >= text.length || text[i + 1] != '\n') cleaned.append('\n')
            }
            ch == '\n' -> cleaned.append('\n')
            ch == '\t' -> cleaned.append(' ')
            ch.code < 0x20 || ch.code == 0x7f -> Unit
            ch.code in 0x202A..0x202E || ch.code in 0x2066..0x2069 || ch.code == 0x200E || ch.code == 0x200F -> Unit
            else -> cleaned.append(ch)
        }
        i++
    }

    val lines = cleaned.toString().split('\n').map { line ->
        line.replace(Regex("[ \\t]+"), " ").trim()
    }
    var result = lines.joinToString("\n")
        .replace(Regex("\\n{3,}"), "\n\n")
        .trim()

    if (result.length > maxChars) {
        result = result.take(maxChars).trimEnd() + "…"
    }
    return result
}

/** GitHub published_at (ISO-8601) -> YYYY-MM-DD; 异常/缺失返回空串。 */
fun sanitizeReleaseDate(raw: String): String {
    val text = raw.trim()
    if (text.length > 40) return ""
    val match = Regex("^(\\d{4})-(\\d{2})-(\\d{2})(?:T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})?)?$")
        .matchEntire(text) ?: return ""
    val month = match.groupValues[2].toIntOrNull() ?: return ""
    val day = match.groupValues[3].toIntOrNull() ?: return ""
    if (month !in 1..12 || day !in 1..31) return ""
    return "${match.groupValues[1]}-${match.groupValues[2]}-${match.groupValues[3]}"
}
