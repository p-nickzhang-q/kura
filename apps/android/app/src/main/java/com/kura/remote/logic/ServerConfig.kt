package com.kura.remote.logic

import com.kura.remote.data.ServerConfig
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/**
 * 设置页的地址解析: 用户可以从电脑端 Kura 复制完整播放链接
 * (http://192.168.31.243:48620/?token=xxx), 也可以分开填 baseUrl + token。
 * 纯函数, 不读环境/不落盘, 便于单测。
 */
object ServerConfigParser {

    /** 把用户输入规范成 `scheme://host[:port]` (丢弃路径/查询/末尾斜杠)。非法返回 null。 */
    fun normalizeBaseUrl(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val withScheme = if (trimmed.contains("://")) trimmed else "http://$trimmed"
        val uri = try {
            URI(withScheme)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host?.trim().orEmpty()
        if (host.isEmpty()) return null
        val port = uri.port
        val portPart = if (port > 0) ":$port" else ""
        return "$scheme://$host$portPart"
    }

    /**
     * 解析一个地址 (完整链接或纯 baseUrl) 中的 baseUrl 与 token。
     * token 缺失时第二项为空字符串; 地址非法返回 null。
     */
    fun parseLink(raw: String): Pair<String, String>? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val base = normalizeBaseUrl(trimmed) ?: return null
        val withScheme = if (trimmed.contains("://")) trimmed else "http://$trimmed"
        val query = try {
            URI(withScheme).rawQuery
        } catch (_: Exception) {
            null
        }
        var token = ""
        if (!query.isNullOrEmpty()) {
            for (part in query.split("&")) {
                val idx = part.indexOf('=')
                if (idx <= 0) continue
                val key = part.substring(0, idx)
                if (key != "token") continue
                val value = part.substring(idx + 1)
                token = try {
                    URLDecoder.decode(value, "UTF-8")
                } catch (_: Exception) {
                    ""
                }.trim()
                break
            }
        }
        return base to token
    }

    /**
     * 合并「完整链接」与「分开填写」两套输入:
     * fullLink 非空时优先从它解析 base/token (链接没带 token 再用 token 输入框补);
     * 否则用 baseUrl + token 输入框, baseUrl 自身带 ?token= 时也认。
     */
    fun resolve(fullLink: String, baseUrl: String, token: String): ConfigParseResult {
        val link = fullLink.trim()
        if (link.isNotEmpty()) {
            val parsed = parseLink(link) ?: return ConfigParseResult.Failure("地址格式不正确，请检查主机和端口")
            val base = parsed.first
            val tokenValue = parsed.second.ifEmpty { token.trim() }
            if (tokenValue.isEmpty()) {
                return ConfigParseResult.Failure("缺少 token：请粘贴完整播放地址，或填写 token")
            }
            return ConfigParseResult.Success(ServerConfig(base, tokenValue))
        }
        val baseRaw = baseUrl.trim()
        if (baseRaw.isEmpty()) return ConfigParseResult.Failure("请填写服务器地址（如 http://192.168.31.243:48620）")
        val parsed = parseLink(baseRaw) ?: return ConfigParseResult.Failure("服务器地址格式不正确，请检查主机和端口")
        val tokenValue = parsed.second.ifEmpty { token.trim() }
        if (tokenValue.isEmpty()) {
            return ConfigParseResult.Failure("缺少 token：请填写 token，或粘贴完整播放地址")
        }
        return ConfigParseResult.Success(ServerConfig(parsed.first, tokenValue))
    }
}

sealed interface ConfigParseResult {
    data class Success(val config: ServerConfig) : ConfigParseResult
    data class Failure(val message: String) : ConfigParseResult
}

/** 只给内部展示用的主机名 (不含 token)。 */
fun hostOf(baseUrl: String): String {
    return try {
        val uri = URI(baseUrl)
        val port = if (uri.port > 0) ":${uri.port}" else ""
        "${uri.scheme ?: "http"}://${uri.host}$port"
    } catch (_: Exception) {
        baseUrl
    }
}

private fun encodeQuery(value: String): String = URLEncoder.encode(value, "UTF-8")

/**
 * 给接口/图片/视频/playback 路径拼 token query。与网页版 authUrl 同规则。
 * token 只进 URL query, 不写日志/异常消息。
 */
fun authUrl(baseUrl: String, token: String, path: String): String {
    val separator = if (path.contains("?")) "&" else "?"
    return baseUrl + path + separator + "token=" + encodeQuery(token)
}
