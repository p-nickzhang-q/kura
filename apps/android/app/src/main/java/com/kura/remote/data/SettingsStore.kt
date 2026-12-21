package com.kura.remote.data

import android.content.Context

/**
 * 服务器配置只存应用私有 SharedPreferences (MODE_PRIVATE), 不写日志、不进备份 (allowBackup=false)。
 * token 是局域网播放服务的唯一凭证, 页面/设置里展示的当前主机信息不带 token。
 */
class SettingsStore(context: Context) {
    private val prefs = context.applicationContext
        .getSharedPreferences("kura_settings", Context.MODE_PRIVATE)

    fun load(): ServerConfig? {
        val base = prefs.getString(KEY_BASE, null)?.trim().orEmpty()
        val token = prefs.getString(KEY_TOKEN, null)?.trim().orEmpty()
        if (base.isEmpty() || token.isEmpty()) return null
        return ServerConfig(base, token)
    }

    fun save(config: ServerConfig) {
        prefs.edit()
            .putString(KEY_BASE, config.baseUrl)
            .putString(KEY_TOKEN, config.token)
            .apply()
    }

    fun clear() {
        prefs.edit().remove(KEY_BASE).remove(KEY_TOKEN).apply()
    }

    private companion object {
        const val KEY_BASE = "base_url"
        const val KEY_TOKEN = "token"
    }
}
