package com.kura.remote.data

import com.kura.remote.logic.CurrentVersion
import com.kura.remote.logic.OfficialTag
import com.kura.remote.logic.SemVer
import com.kura.remote.logic.UpdateAsset
import com.kura.remote.logic.UpdateCheckResult
import com.kura.remote.logic.UpdateCheckService
import com.kura.remote.logic.UpdateCheckerConfig
import com.kura.remote.logic.UpdateFailure
import com.kura.remote.logic.UpdateFailureKind
import com.kura.remote.logic.UpdateHttpClient
import com.kura.remote.logic.UpdateHttpErrorKind
import com.kura.remote.logic.UpdateHttpResponse
import com.kura.remote.logic.UpdateUrls
import com.kura.remote.logic.isUpdateAvailable
import com.kura.remote.logic.parseOfficialTag
import com.kura.remote.logic.pickApkAsset
import com.kura.remote.logic.sanitizeReleaseDate
import com.kura.remote.logic.sanitizeReleaseNotes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import kotlin.coroutines.coroutineContext
import kotlin.coroutines.resume

/**
 * 应用内版本更新检查:
 * 1. 只读请求 GitHub Releases API (`/releases/latest`), 不携带 token / 设备标识 / 媒体信息;
 * 2. 直连失败/超时/限流时, 用可配置的国内公益加速节点转发同一只读请求兜底;
 * 3. 不自动下载安装, 只把校验后的公开 APK 链接或 Release 页交给系统浏览器。
 */
class UpdateChecker(
    private val config: UpdateCheckerConfig = UpdateCheckerConfig(),
    private val client: UpdateHttpClient = HttpUrlUpdateClient(config),
) : UpdateCheckService {

    override suspend fun check(current: CurrentVersion): UpdateCheckResult {
        val currentSemVer = SemVer.parseTag(current.versionName)
            ?: return UpdateCheckResult.Failed(
                UpdateFailure(
                    UpdateFailureKind.CURRENT_VERSION_INVALID,
                    "当前版本号无法比较（${current.versionName.take(24)}），请前往 Releases 页面查看",
                ),
            )

        val apiUrl = if (UpdateUrls.isValidApiUrl(config.apiUrl)) config.apiUrl else UpdateUrls.API_URL
        val requestUrls = buildList {
            add(apiUrl)
            for (prefix in config.apiFallbackPrefixes) {
                UpdateUrls.buildMirrorUrl(prefix, apiUrl)?.let { add(it) }
            }
        }
        val failures = ArrayList<UpdateFailure>(requestUrls.size)

        for (url in requestUrls) {
            coroutineContext.ensureActive()
            val response = try {
                client.get(url)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                UpdateHttpResponse.Error(UpdateHttpErrorKind.NETWORK)
            }

            when (response) {
                is UpdateHttpResponse.Error -> {
                    failures += httpFailure(response)
                }
                is UpdateHttpResponse.Ok -> {
                    val status = response.status
                    when {
                        status in 200..299 -> {
                            val parsed = parseRelease(response.body)
                            when (parsed) {
                                is ParsedRelease.Ok -> {
                                    // 已拿到正常 JSON: draft/预发布/异常 tag/无更新都在这里定论,
                                    // 不再拿同一份数据重复请求镜像。
                                    return evaluateRelease(parsed, current, currentSemVer)
                                }
                                is ParsedRelease.Bad -> {
                                    if (!parsed.retryable) return UpdateCheckResult.Failed(parsed.failure)
                                    failures += parsed.failure
                                }
                                is ParsedRelease.Fatal -> return UpdateCheckResult.Failed(parsed.failure)
                            }
                        }
                        status in 300..399 -> {
                            failures += UpdateFailure(
                                UpdateFailureKind.REDIRECT,
                                "更新服务返回了不允许的跳转，已停止检查",
                            )
                        }
                        status == 403 || status == 429 -> {
                            failures += rateLimitFailure(status, response)
                        }
                        status == 404 -> {
                            failures += UpdateFailure(
                                UpdateFailureKind.HTTP,
                                "未找到 Kura 的正式 Release（HTTP 404）",
                            )
                        }
                        else -> {
                            failures += UpdateFailure(
                                UpdateFailureKind.HTTP,
                                "更新服务返回错误（HTTP $status）",
                            )
                        }
                    }
                }
            }
        }

        return UpdateCheckResult.Failed(chooseFailure(failures))
    }

    private sealed interface ParsedRelease {
        data class Ok(
            val tag: String,
            val version: SemVer,
            val versionCode: Int?,
            val draft: Boolean,
            val prerelease: Boolean,
            val htmlUrl: String,
            val publishedAt: String,
            val notes: String,
            val assets: List<UpdateAsset>,
        ) : ParsedRelease

        data class Bad(val failure: UpdateFailure, val retryable: Boolean = true) : ParsedRelease
        data class Fatal(val failure: UpdateFailure) : ParsedRelease
    }

    private fun parseRelease(body: String): ParsedRelease {
        val trimmed = body.trimStart()
        if (trimmed.isEmpty() || trimmed.startsWith("<")) {
            return ParsedRelease.Bad(
                UpdateFailure(
                    UpdateFailureKind.INVALID_RESPONSE,
                    "更新服务返回了无法解析的内容（可能是代理错误页）",
                ),
            )
        }
        val root = try {
            JSONObject(trimmed)
        } catch (_: Exception) {
            return ParsedRelease.Bad(
                UpdateFailure(
                    UpdateFailureKind.INVALID_RESPONSE,
                    "更新服务返回了无法解析的内容（可能是代理错误页）",
                ),
            )
        }

        // GitHub API 的 rate limit / 代理错误也可能以 200 + JSON 形式出现，统一识别。
        if (!root.has("tag_name") || root.isNull("tag_name")) {
            val message = root.optString("message").trim()
            if (message.contains("rate limit", ignoreCase = true)) {
                return ParsedRelease.Bad(
                    UpdateFailure(
                        UpdateFailureKind.RATE_LIMITED,
                        "GitHub API 请求被限流，请稍后重试或打开 Releases 页面",
                    ),
                )
            }
            return ParsedRelease.Bad(
                UpdateFailure(
                    UpdateFailureKind.INVALID_RESPONSE,
                    "更新服务返回了无法解析的 Release 数据",
                ),
            )
        }

        val tag = root.optString("tag_name").trim()
        val official: OfficialTag = parseOfficialTag(tag)
            ?: return ParsedRelease.Fatal(
                UpdateFailure(
                    UpdateFailureKind.INVALID_TAG,
                    "最新 Release 标签不是正式语义化版本（vX.Y.Z），已忽略",
                ),
            )

        val jsonCode = when {
            root.has("versionCode") -> root.optInt("versionCode", 0)
            root.has("version_code") -> root.optInt("version_code", 0)
            else -> 0
        }.takeIf { it > 0 }
        val versionCode = jsonCode ?: official.versionCode

        val assets = ArrayList<UpdateAsset>()
        val assetsArray = root.optJSONArray("assets")
        if (assetsArray != null) {
            for (i in 0 until assetsArray.length()) {
                val obj = assetsArray.optJSONObject(i) ?: continue
                val name = obj.optString("name").trim()
                val url = obj.optString("browser_download_url").trim()
                if (name.isEmpty() || url.isEmpty()) continue
                val size = (obj.opt("size") as? Number)?.toLong()?.coerceAtLeast(0L) ?: 0L
                assets += UpdateAsset(name, url, size)
            }
        }

        val rawHtml = root.optString("html_url").trim()
        val safeHtml = if (UpdateUrls.isValidReleasePageUrl(rawHtml)) rawHtml else config.releasesUrl
        val releaseUrl = if (UpdateUrls.isValidReleasePageUrl(safeHtml)) safeHtml else UpdateUrls.RELEASES_URL

        return ParsedRelease.Ok(
            tag = tag,
            version = official.version,
            versionCode = versionCode,
            draft = root.optBoolean("draft", false),
            prerelease = root.optBoolean("prerelease", false),
            htmlUrl = releaseUrl,
            publishedAt = sanitizeReleaseDate(root.optString("published_at")),
            notes = sanitizeReleaseNotes(root.optString("body")),
            assets = assets,
        )
    }

    private fun evaluateRelease(
        parsed: ParsedRelease.Ok,
        current: CurrentVersion,
        currentSemVer: SemVer,
    ): UpdateCheckResult {
        if (parsed.draft || parsed.prerelease) {
            val reason = if (parsed.draft) "草稿 Release" else "预发布 Release"
            return UpdateCheckResult.Failed(
                UpdateFailure(
                    UpdateFailureKind.NO_OFFICIAL_RELEASE,
                    "最新 Release 仍是$reason，已忽略",
                ),
            )
        }

        val latestText = parsed.version.text()
        if (!isUpdateAvailable(parsed.version, parsed.versionCode, currentSemVer, current.versionCode)) {
            return UpdateCheckResult.UpToDate(
                currentVersion = current.versionName,
                latestVersion = latestText,
                latestVersionCode = parsed.versionCode,
                releaseDate = parsed.publishedAt,
                releaseUrl = parsed.htmlUrl,
            )
        }

        val asset = pickApkAsset(parsed.assets, current.abis)
        val missingMessage = if (asset == null) {
            val hasAndroidAsset = parsed.assets.any { UpdateUrls.isKuraAndroidApkName(it.name) }
            if (hasAndroidAsset) {
                "该 Release 未找到匹配本机架构的 Android APK，或资产链接未通过校验"
            } else {
                "该 Release 未提供 Android APK 安装包"
            }
        } else {
            null
        }

        return UpdateCheckResult.Available(
            currentVersion = current.versionName,
            currentVersionCode = current.versionCode,
            latestVersion = latestText,
            latestVersionCode = parsed.versionCode,
            releaseDate = parsed.publishedAt,
            releaseNotes = parsed.notes,
            releaseUrl = parsed.htmlUrl,
            asset = asset,
            assetMissingMessage = missingMessage,
        )
    }

    private fun httpFailure(error: UpdateHttpResponse.Error): UpdateFailure = when (error.kind) {
        UpdateHttpErrorKind.TIMEOUT -> UpdateFailure(
            UpdateFailureKind.TIMEOUT,
            "检查更新超时，请检查网络后重试",
        )
        UpdateHttpErrorKind.NETWORK -> UpdateFailure(
            UpdateFailureKind.NETWORK,
            "检查更新失败：无法连接 GitHub 或国内加速节点，请检查网络后重试",
        )
        UpdateHttpErrorKind.REDIRECT -> UpdateFailure(
            UpdateFailureKind.REDIRECT,
            "更新服务返回了不允许的跳转，已停止检查",
        )
        UpdateHttpErrorKind.TOO_LARGE -> UpdateFailure(
            UpdateFailureKind.INVALID_RESPONSE,
            "更新服务返回的内容过大，已停止解析",
        )
        UpdateHttpErrorKind.INVALID_RESPONSE -> UpdateFailure(
            UpdateFailureKind.INVALID_RESPONSE,
            "更新服务返回了无法解析的内容（可能是代理错误页）",
        )
        UpdateHttpErrorKind.INVALID_URL -> UpdateFailure(
            UpdateFailureKind.NETWORK,
            "更新服务地址未通过安全校验，已停止请求",
        )
    }

    private fun rateLimitFailure(status: Int, response: UpdateHttpResponse.Ok): UpdateFailure {
        val body = response.body.lowercase()
        val remaining = response.headers.entries
            .firstOrNull { it.key.equals("x-ratelimit-remaining", ignoreCase = true) }?.value
        val retryAfter = response.headers.keys.any { it.equals("retry-after", ignoreCase = true) }
        val isRate = status == 429 || remaining == "0" || retryAfter || body.contains("rate limit")
        return if (isRate) {
            UpdateFailure(
                UpdateFailureKind.RATE_LIMITED,
                "GitHub API 请求被限流（HTTP $status），请稍后重试或打开 Releases 页面",
            )
        } else {
            UpdateFailure(
                UpdateFailureKind.HTTP,
                "GitHub API 拒绝了请求（HTTP $status），请稍后重试或打开 Releases 页面",
            )
        }
    }

    private fun chooseFailure(failures: List<UpdateFailure>): UpdateFailure {
        if (failures.isEmpty()) {
            return UpdateFailure(UpdateFailureKind.NETWORK, "检查更新失败，请检查网络后重试")
        }
        val priority = listOf(
            UpdateFailureKind.RATE_LIMITED,
            UpdateFailureKind.TIMEOUT,
            UpdateFailureKind.NETWORK,
            UpdateFailureKind.REDIRECT,
            UpdateFailureKind.INVALID_RESPONSE,
            UpdateFailureKind.HTTP,
            UpdateFailureKind.NO_OFFICIAL_RELEASE,
            UpdateFailureKind.INVALID_TAG,
            UpdateFailureKind.CURRENT_VERSION_INVALID,
            UpdateFailureKind.UNKNOWN,
        )
        for (kind in priority) {
            failures.firstOrNull { it.kind == kind }?.let { return it }
        }
        return failures.first()
    }
}

/**
 * 真实 HTTP 客户端: HttpURLConnection, 不跟随重定向, 不发送 token/cookie, 限制响应体大小。
 * 取消协程时主动 disconnect 中断阻塞读, 避免页面退出后悬挂请求。
 */
class HttpUrlUpdateClient(
    private val config: UpdateCheckerConfig = UpdateCheckerConfig(),
) : UpdateHttpClient {

    private class BodyTooLarge : Exception()

    override suspend fun get(url: String): UpdateHttpResponse {
        if (!UpdateUrls.isAllowedFetchUrl(url)) {
            return UpdateHttpResponse.Error(UpdateHttpErrorKind.INVALID_URL)
        }
        return withContext(Dispatchers.IO) {
            suspendCancellableCoroutine { cont ->
                var connection: HttpURLConnection? = null
                cont.invokeOnCancellation {
                    runCatching { connection?.disconnect() }
                }
                try {
                    val conn = URL(url).openConnection() as HttpURLConnection
                    connection = conn
                    conn.requestMethod = "GET"
                    conn.connectTimeout = config.connectTimeoutMs
                    conn.readTimeout = config.readTimeoutMs
                    conn.instanceFollowRedirects = false
                    conn.useCaches = false
                    conn.setRequestProperty("Accept", "application/vnd.github+json, application/json")
                    // 只带应用 UA; 绝不附带 token、Cookie、设备标识或局域网地址。
                    conn.setRequestProperty("User-Agent", "KuraAndroid")
                    val status = conn.responseCode
                    if (status in 300..399) {
                        if (cont.isActive) cont.resume(UpdateHttpResponse.Ok(status, ""))
                        return@suspendCancellableCoroutine
                    }
                    val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                    val body = if (stream == null) "" else readLimited(stream, config.maxBodyBytes)
                    if (cont.isActive) {
                        cont.resume(UpdateHttpResponse.Ok(status, body, readRateHeaders(conn)))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: BodyTooLarge) {
                    if (cont.isActive) cont.resume(UpdateHttpResponse.Error(UpdateHttpErrorKind.TOO_LARGE))
                } catch (_: SocketTimeoutException) {
                    if (cont.isActive) cont.resume(UpdateHttpResponse.Error(UpdateHttpErrorKind.TIMEOUT))
                } catch (_: UnknownHostException) {
                    if (cont.isActive) cont.resume(UpdateHttpResponse.Error(UpdateHttpErrorKind.NETWORK))
                } catch (_: ConnectException) {
                    if (cont.isActive) cont.resume(UpdateHttpResponse.Error(UpdateHttpErrorKind.NETWORK))
                } catch (_: IOException) {
                    if (cont.isActive) cont.resume(UpdateHttpResponse.Error(UpdateHttpErrorKind.NETWORK))
                } catch (_: Exception) {
                    if (cont.isActive) cont.resume(UpdateHttpResponse.Error(UpdateHttpErrorKind.INVALID_URL))
                } finally {
                    runCatching { connection?.disconnect() }
                }
            }
        }
    }

    private fun readRateHeaders(conn: HttpURLConnection): Map<String, String> {
        val headers = HashMap<String, String>()
        for (name in listOf("x-ratelimit-remaining", "retry-after")) {
            val value = conn.getHeaderField(name)
            if (!value.isNullOrBlank()) headers[name] = value.trim()
        }
        return headers
    }

    private fun readLimited(stream: java.io.InputStream, limit: Int): String {
        stream.use { input ->
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(8 * 1024)
            var total = 0
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                total += read
                if (total > limit) throw BodyTooLarge()
                out.write(buffer, 0, read)
            }
            return out.toString("UTF-8")
        }
    }
}
