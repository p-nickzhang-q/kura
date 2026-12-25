package com.kura.remote.data

import com.kura.remote.logic.authUrl
import com.kura.remote.logic.parseLibrariesJson
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException

enum class ApiErrorKind { CONNECTION, HTTP, NOT_KURA }

/** 旧端字段缺失时按需 HEAD 探测 HLS playlist 的结果 (失败有界, 不阻塞正常起播)。 */
enum class HlsProbeOutcome { AVAILABLE, UNAVAILABLE, UNKNOWN }

data class HlsProbeResult(
    val outcome: HlsProbeOutcome,
    val statusCode: Int? = null,
)

/**
 * 统一的接口错误。message 面向用户, 不含 token / 完整 URL, 可直接显示在设置页或错误条。
 */
class ApiException(
    val kind: ApiErrorKind,
    val statusCode: Int? = null,
    override val message: String,
) : Exception(message)

/**
 * Kura 局域网播放服务客户端 (纯 HttpURLConnection, 不引 OkHttp)。
 * 所有方法都是阻塞调用, 由调用方放到 Dispatchers.IO 上; 不打印/记录 token。
 */
class KuraApi(private val config: ServerConfig) {

    fun authUrl(path: String): String = authUrl(config.baseUrl, config.token, path)

    /** 验证地址 + token: /api/facets?limit=1 既要 200 又要返回 Kura 的 facets 结构。 */
    fun validate() {
        val text = request("GET", "/api/facets?limit=1")
        val json = parseJson(text)
        val isKura = json.optJSONArray("type") != null && json.opt("favorites") is Number
        if (!isKura) {
            throw ApiException(ApiErrorKind.NOT_KURA, message = "非 Kura 响应：这个地址不是电脑端 Kura 的播放服务")
        }
    }

    /** 读取服务端转码/HLS 能力; 旧端缺 hls 字段时返回 null 以便按 0.6.75/.76 兼容处理。 */
    fun fetchCapabilities(): ServerCapabilities {
        val text = request("GET", "/api/capabilities")
        val json = parseJson(text)
        val hasHls = json.has("hls") && !json.isNull("hls")
        return ServerCapabilities(
            ffmpeg = json.optBoolean("ffmpeg", false),
            ffprobe = json.optBoolean("ffprobe", false),
            transcode = json.optBoolean("transcode", false),
            duration = json.optBoolean("duration", false),
            hls = if (hasHls) json.optBoolean("hls", false) else null,
        )
    }

    /**
     * 旧端 /api/item 缺少 hls 字段时的按需探测: 只对 playlist 发 HEAD,
     * 连接/读取各 1.5s 上限; 只读状态码, 不读正文、不记录 URL/token。
     */
    fun probeHlsPlaylist(fileId: Int): HlsProbeResult {
        if (fileId <= 0) return HlsProbeResult(HlsProbeOutcome.UNKNOWN)
        val url = try {
            URL(authUrl("/hls/$fileId/index.m3u8"))
        } catch (_: Exception) {
            return HlsProbeResult(HlsProbeOutcome.UNKNOWN)
        }
        val conn = try {
            url.openConnection() as HttpURLConnection
        } catch (_: Exception) {
            return HlsProbeResult(HlsProbeOutcome.UNKNOWN)
        }
        return try {
            conn.requestMethod = "HEAD"
            conn.connectTimeout = 1500
            conn.readTimeout = 1500
            conn.instanceFollowRedirects = true
            conn.setRequestProperty("User-Agent", "KuraAndroid")
            val code = conn.responseCode
            when (code) {
                in 200..299 -> HlsProbeResult(HlsProbeOutcome.AVAILABLE, code)
                400, 404, 405, 415, 503 -> HlsProbeResult(HlsProbeOutcome.UNAVAILABLE, code)
                else -> HlsProbeResult(
                    if (code in 500..599) HlsProbeOutcome.UNKNOWN else HlsProbeOutcome.UNAVAILABLE,
                    code,
                )
            }
        } catch (_: Exception) {
            HlsProbeResult(HlsProbeOutcome.UNKNOWN)
        } finally {
            conn.disconnect()
        }
    }

    /** 媒体库列表: 旧端没有 /api/libraries (404) 时抛错, 由调用方隐藏库栏不阻断列表。 */
    fun fetchLibraries(): List<LibraryOption> {
        val text = request("GET", "/api/libraries")
        return parseLibrariesJson(text)
    }

    fun fetchFacets(limit: Int = 200): Facets {
        val text = request("GET", "/api/facets?limit=$limit")
        val json = parseJson(text)
        return parseFacets(json) ?: throw ApiException(
            ApiErrorKind.NOT_KURA,
            message = "非 Kura 响应：返回内容不符合 Kura 接口",
        )
    }

    /** queryPath 由 FilterQuery.buildItemsQuery 产出 (以 /api/items? 开头)。 */
    fun fetchItems(queryPath: String): ItemsPage {
        val text = request("GET", queryPath)
        val json = parseJson(text)
        val itemsArray = json.optJSONArray("items") ?: throw ApiException(
            ApiErrorKind.NOT_KURA,
            message = "非 Kura 响应：返回内容不符合 Kura 接口",
        )
        val items = ArrayList<ItemSummary>(itemsArray.length())
        for (i in 0 until itemsArray.length()) {
            val obj = itemsArray.optJSONObject(i) ?: continue
            items += parseItemSummary(obj)
        }
        val total = (json.opt("total") as? Number)?.toInt() ?: items.size
        val limit = (json.opt("limit") as? Number)?.toInt() ?: items.size
        val offset = (json.opt("offset") as? Number)?.toInt() ?: 0
        return ItemsPage(items, total, limit, offset)
    }

    fun fetchItem(key: String): ItemDetail {
        val text = request("GET", "/api/item?key=${encode(key)}")
        val json = parseJson(text)
        return parseItemDetail(json) ?: throw ApiException(
            ApiErrorKind.NOT_KURA,
            message = "非 Kura 响应：返回内容不符合 Kura 接口",
        )
    }

    /**
     * 当前播放会话的只读诊断; 旧版电脑端没有 /api/playback-info (404) 或网络失败返回 null,
     * 面板仍显示本机已知字段, 不报错、不打断播放。token 只在请求 URL 中, 不记录。
     */
    fun fetchPlaybackInfo(fileId: Int, sessionId: String?): ServerPlaybackInfo? {
        if (fileId <= 0) return null
        var path = "/api/playback-info?fileId=$fileId"
        if (!sessionId.isNullOrBlank()) path += "&session=${encode(sessionId)}"
        val text = try {
            request("GET", path)
        } catch (_: Exception) {
            return null
        }
        val json = try {
            JSONObject(text)
        } catch (_: Exception) {
            return null
        }
        val mode = json.nstr("mode")?.takeIf { it.isNotBlank() }
        val encoderObj = json.optJSONObject("encoder")
        val encoder = encoderObj?.let {
            PlaybackEncoderInfo(
                codec = it.nstr("codec"),
                hardware = it.optBoolean("hardware", false),
                label = it.nstr("label"),
            )
        }
        val speedRaw = json.doubleOrNull("speed")?.takeIf { it > 0.0 }
        return ServerPlaybackInfo(
            source = parseMediaInfo(json.optJSONObject("source")),
            mode = mode,
            encoder = encoder,
            output = parsePlaybackOutputInfo(json.optJSONObject("output")),
            speed = speedRaw,
        )
    }

    private fun parsePlaybackOutputInfo(obj: JSONObject?): PlaybackOutputInfo? {
        if (obj == null) return null
        return PlaybackOutputInfo(
            videoCodec = obj.nstr("videoCodec"),
            pixFmt = obj.nstr("pixFmt"),
            width = obj.intOrNull("width"),
            height = obj.intOrNull("height"),
            audioCodec = obj.nstr("audioCodec"),
            profile = obj.nstr("profile"),
            level = obj.intOrNull("level"),
            audioProfile = obj.nstr("audioProfile"),
            audioChannels = obj.intOrNull("audioChannels"),
        )
    }

    /** POST /playback 写进度; 失败返回 null (调用方静默忽略, 不打断播放)。 */
    fun postPlayback(payload: PlaybackPayload): PlaybackProgress? {
        val body = JSONObject()
            .put("fileId", payload.fileId)
            .put("positionSec", payload.positionSec)
            .put("durationSec", payload.durationSec)
            .put("finished", payload.finished)
            .toString()
        val text = request("POST", "/playback", body)
        val json = parseJson(text)
        if (!json.optBoolean("ok", false)) return null
        return parseProgress(json.optJSONObject("progress"))
    }

    private fun request(method: String, path: String, body: String? = null): String {
        val url = URL(authUrl(path))
        val conn = try {
            url.openConnection() as HttpURLConnection
        } catch (_: Exception) {
            throw ApiException(ApiErrorKind.CONNECTION, message = "连接失败：地址格式不正确")
        }
        try {
            conn.requestMethod = method
            conn.connectTimeout = 6000
            conn.readTimeout = 15000
            conn.instanceFollowRedirects = true
            conn.setRequestProperty("Accept", "application/json")
            // 视频/接口统一 UA; 服务端不依赖它, 但便于识别请求来源。
            conn.setRequestProperty("User-Agent", "KuraAndroid")
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            if (code !in 200..299) throw httpError(code, text)
            return text
        } catch (e: ApiException) {
            throw e
        } catch (_: SocketTimeoutException) {
            throw ApiException(ApiErrorKind.CONNECTION, message = "连接超时：请确认电脑端 Kura 已开启，且手机与电脑在同一 Wi-Fi")
        } catch (_: UnknownHostException) {
            throw ApiException(ApiErrorKind.CONNECTION, message = "连接失败：找不到主机，请检查服务器地址是否正确")
        } catch (_: java.net.ConnectException) {
            throw ApiException(ApiErrorKind.CONNECTION, message = "连接失败：无法连接到服务器，请确认电脑端 Kura 已开启且在同一 Wi-Fi")
        } catch (_: IOException) {
            throw ApiException(ApiErrorKind.CONNECTION, message = "连接失败：网络异常，请确认手机与电脑在同一局域网")
        } finally {
            conn.disconnect()
        }
    }

    private fun httpError(code: Int, body: String): ApiException {
        val detail = body.trim().takeIf { it.isNotEmpty() && it.length < 120 && !it.contains("<") }
        val message = when (code) {
            404 -> "连接失败 (404)：token 错误，或地址不是电脑端 Kura 的播放地址"
            405 -> "请求不被服务器允许 (405)"
            in 500..599 -> "服务器返回错误 (HTTP $code)"
            else -> "请求失败 (HTTP $code)"
        }
        return ApiException(
            ApiErrorKind.HTTP,
            statusCode = code,
            message = if (detail != null && code != 404) "$message $detail" else message,
        )
    }

    private fun parseJson(text: String): JSONObject {
        return try {
            JSONObject(text)
        } catch (_: Exception) {
            throw ApiException(ApiErrorKind.NOT_KURA, message = "非 Kura 响应：返回内容不是有效的 JSON")
        }
    }

    private fun encode(value: String): String = java.net.URLEncoder.encode(value, "UTF-8")

    private fun parseFacets(json: JSONObject): Facets? {
        val type = json.optJSONArray("type") ?: return null
        if (json.opt("favorites") !is Number) return null
        return Facets(
            type = parseFacetList(type),
            tags = parseFacetList(json.optJSONArray("tags")),
            actors = parseFacetList(json.optJSONArray("actors")),
            studios = parseFacetList(json.optJSONArray("studios")),
            labels = parseFacetList(json.optJSONArray("labels")),
            series = parseFacetList(json.optJSONArray("series")),
            directors = parseFacetList(json.optJSONArray("directors")),
            unscraped = json.intOf("unscraped"),
            scraped = json.intOf("scraped"),
            exhausted = json.intOf("exhausted"),
            favorites = json.intOf("favorites"),
            missingPoster = json.intOf("missingPoster"),
            cracked = json.intOf("cracked"),
        )
    }

    private fun parseFacetList(array: JSONArray?): List<Facet> {
        if (array == null) return emptyList()
        val out = ArrayList<Facet>(array.length())
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            // 与网页 facetList 一致: value 缺失/null 的候选丢弃; 空串保留 (影视无类型)。
            if (!obj.has("value") || obj.isNull("value")) continue
            val value = obj.opt("value")?.toString() ?: continue
            out += Facet(value, (obj.opt("count") as? Number)?.toInt() ?: 0)
        }
        return out
    }

    private fun parseItemSummary(obj: JSONObject): ItemSummary {
        return ItemSummary(
            key = obj.str("key"),
            number = obj.str("number"),
            title = obj.str("title"),
            contentType = obj.str("contentType"),
            contentTypeLabel = obj.str("contentTypeLabel"),
            domain = obj.str("domain"),
            domainLabel = obj.str("domainLabel"),
            releaseDate = obj.str("release_date"),
            studio = obj.str("studio"),
            actors = obj.strs("actors"),
            tags = obj.strs("tags"),
            cracked = obj.optBoolean("cracked", false),
            watched = obj.optBoolean("watched", false),
            resume = parseResume(obj.optJSONObject("resume")),
            cover = obj.nstr("cover"),
        )
    }

    private fun parseItemDetail(obj: JSONObject): ItemDetail? {
        if (obj.str("key").isEmpty() && obj.str("number").isEmpty()) return null
        val files = ArrayList<MediaFile>()
        val filesArray = obj.optJSONArray("files")
        if (filesArray != null) {
            for (i in 0 until filesArray.length()) {
                val file = filesArray.optJSONObject(i) ?: continue
                files += parseFile(file)
            }
        }
        return ItemDetail(
            key = obj.str("key"),
            number = obj.str("number"),
            title = obj.str("title"),
            titleOriginal = obj.str("titleOriginal"),
            contentType = obj.str("contentType"),
            contentTypeLabel = obj.str("contentTypeLabel"),
            domain = obj.str("domain"),
            domainLabel = obj.str("domainLabel"),
            releaseDate = obj.str("release_date"),
            studio = obj.str("studio"),
            label = obj.str("label"),
            series = obj.str("series"),
            directors = obj.strs("directors"),
            actors = obj.strs("actors"),
            tags = obj.strs("tags"),
            cracked = obj.optBoolean("cracked", false),
            plot = obj.str("plot"),
            durationMin = obj.intOrNull("duration_min"),
            cover = obj.nstr("cover"),
            panorama = obj.nstr("panorama"),
            watched = obj.optBoolean("watched", false),
            resume = parseResume(obj.optJSONObject("resume")),
            files = files,
        )
    }

    private fun parseFile(obj: JSONObject): MediaFile {
        val id = (obj.opt("id") as? Number)?.toInt() ?: 0
        val rawUrl = obj.str("url").ifEmpty { "/video/$id" }
        val hasHls = obj.has("hls") && !obj.isNull("hls")
        return MediaFile(
            id = id,
            name = obj.str("name"),
            size = (obj.opt("size") as? Number)?.toLong() ?: 0L,
            season = obj.intOrNull("season"),
            episode = obj.intOrNull("episode"),
            url = rawUrl,
            directPlay = obj.optBoolean("directPlay", true),
            copyCodecs = obj.nstr("copyCodecs"),
            transcode = obj.optBoolean("transcode", false),
            durationSec = obj.doubleOrNull("durationSec"),
            progress = parseProgress(obj.optJSONObject("progress")),
            media = parseMediaInfo(obj.optJSONObject("media")),
            hls = if (hasHls) obj.optBoolean("hls", false) else null,
            hlsReason = obj.nstr("hlsReason"),
        )
    }

    private fun parseMediaInfo(obj: JSONObject?): MediaInfo? {
        if (obj == null) return null
        return MediaInfo(
            videoCodec = obj.nstr("videoCodec"),
            pixFmt = obj.nstr("pixFmt"),
            width = obj.intOrNull("width"),
            height = obj.intOrNull("height"),
            audioCodec = obj.nstr("audioCodec"),
            profile = obj.nstr("profile"),
            level = obj.intOrNull("level"),
            audioProfile = obj.nstr("audioProfile"),
        )
    }

    private fun parseProgress(obj: JSONObject?): PlaybackProgress? {
        if (obj == null) return null
        val position = obj.doubleOrNull("positionSec") ?: return null
        val duration = obj.doubleOrNull("durationSec") ?: return null
        return PlaybackProgress(
            positionSec = position,
            durationSec = duration,
            finished = obj.optBoolean("finished", false),
            updatedAt = (obj.opt("updatedAt") as? Number)?.toLong() ?: 0L,
        )
    }

    private fun parseResume(obj: JSONObject?): ResumeInfo? {
        if (obj == null) return null
        val fileId = (obj.opt("fileId") as? Number)?.toInt() ?: return null
        val position = obj.doubleOrNull("positionSec") ?: return null
        val duration = obj.doubleOrNull("durationSec") ?: return null
        return ResumeInfo(
            fileId = fileId,
            positionSec = position,
            durationSec = duration,
            updatedAt = (obj.opt("updatedAt") as? Number)?.toLong() ?: 0L,
        )
    }
}

private fun JSONObject.str(name: String): String {
    val v = opt(name)
    if (v == null || v == JSONObject.NULL) return ""
    return v.toString()
}

private fun JSONObject.nstr(name: String): String? {
    val v = opt(name)
    if (v == null || v == JSONObject.NULL) return null
    return v.toString()
}

private fun JSONObject.doubleOrNull(name: String): Double? {
    val v = opt(name)
    if (v is Number) {
        val d = v.toDouble()
        if (d.isFinite()) return d
    }
    return null
}

private fun JSONObject.intOf(name: String): Int = (opt(name) as? Number)?.toInt() ?: 0

private fun JSONObject.intOrNull(name: String): Int? {
    val v = opt(name)
    if (v is Number) return v.toInt()
    return null
}

private fun JSONObject.strs(name: String): List<String> {
    val array = optJSONArray(name) ?: return emptyList()
    val out = ArrayList<String>(array.length())
    for (i in 0 until array.length()) {
        val v = array.opt(i)
        if (v != null && v != JSONObject.NULL) out += v.toString()
    }
    return out
}
