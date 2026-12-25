package com.kura.remote.logic

import com.kura.remote.data.PlaybackProgress
import java.util.Locale
import kotlin.math.floor

/** 纯展示/格式逻辑, 与 packages/core/src/lan.ts 内嵌页保持同一口径。 */
object Format {

    fun pad2(value: Int): String = if (value < 10) "0$value" else value.toString()

    /** 秒 -> mm:ss, ≥1h -> h:mm:ss; null/NaN/负数 -> --:--。 */
    fun formatTime(value: Double?): String {
        if (value == null || value.isNaN() || value.isInfinite() || value < 0) return "--:--"
        val sec = floor(value).toLong()
        val h = sec / 3600
        val m = (sec % 3600) / 60
        val s = sec % 60
        return if (h > 0) {
            pad2(h.toInt()) + ":" + pad2(m.toInt()) + ":" + pad2(s.toInt())
        } else {
            pad2(m.toInt()) + ":" + pad2(s.toInt())
        }
    }

    fun formatSize(bytes: Long): String {
        val n = if (bytes < 0) 0L else bytes
        return when {
            n >= 1_073_741_824L -> String.format(Locale.US, "%.2f GB", n / 1_073_741_824.0)
            n >= 1_048_576L -> String.format(Locale.US, "%.1f MB", n / 1_048_576.0)
            n >= 1024L -> String.format(Locale.US, "%.0f KB", n / 1024.0)
            else -> "$n B"
        }
    }

    /** release_date 前 4 位, 没有则空。 */
    fun parseDateYear(releaseDate: String): String = if (releaseDate.length >= 4) releaseDate.substring(0, 4) else ""

    /** 序号最后一段数字, 取末 3 位并左补 0; 没有数字返回空串。 */
    fun lastDigits(text: String): String {
        var best = ""
        var current = StringBuilder()
        for (ch in text) {
            if (ch in '0'..'9') {
                current.append(ch)
            } else {
                if (current.isNotEmpty()) best = current.toString()
                current = StringBuilder()
            }
        }
        if (current.isNotEmpty()) best = current.toString()
        if (best.isEmpty()) return ""
        if (best.length > 3) best = best.takeLast(3)
        return best.padStart(3, '0')
    }

    fun posterNumText(number: String, key: String): String {
        val source = number.ifEmpty { key }
        val digits = lastDigits(source)
        if (digits.isNotEmpty()) return digits
        return source.take(3).uppercase(Locale.ROOT)
    }

    fun posterTitle(title: String, number: String, key: String): String = title.ifEmpty { number }.ifEmpty { key }

    fun posterCode(number: String, key: String): String = number.ifEmpty { key }

    /** 卡片副标题: `年份 · 片商`; 两者都空时退回类型标签。 */
    fun cardMeta(
        releaseDate: String,
        studio: String,
        contentType: String,
        contentTypeLabel: String,
        domainLabel: String,
    ): String {
        val parts = mutableListOf<String>()
        val year = parseDateYear(releaseDate)
        if (year.isNotEmpty()) parts += year
        if (studio.isNotEmpty()) parts += studio
        if (parts.isEmpty()) {
            val typeText = itemTypeLabel(contentTypeLabel, contentType, domainLabel)
            if (typeText.isNotEmpty()) parts += typeText
        }
        return parts.joinToString(" · ")
    }

    /** 与网页 itemTypeLabel 同口径: contentTypeLabel -> typeLabel(contentType) -> domainLabel。 */
    fun itemTypeLabel(contentTypeLabel: String, contentType: String, domainLabel: String): String {
        val label = contentTypeLabel.ifBlank { FilterQuery.typeLabel(contentType) }
        if (label.isNotBlank()) return label
        return domainLabel
    }

    /** 文件扩展名 (最多 5 字符, 保留原大小写)。 */
    fun fileExtension(name: String): String {
        val idx = name.lastIndexOf('.')
        if (idx <= 0 || idx == name.length - 1) return ""
        return name.substring(idx + 1, minOf(name.length, idx + 6))
    }

    fun formatRate(rate: Float): String {
        val text = if (rate == floor(rate.toDouble()).toFloat()) rate.toInt().toString() else rate.toString()
        return "${text}×"
    }

    /** 文件行进度文案: 「已看 · 共 mm:ss」/「看到 mm:ss / NN% · 共 mm:ss」。 */
    fun progressSummaryText(progress: PlaybackProgress?): String {
        if (progress == null) return ""
        val duration = progress.durationSec
        if (progress.finished) {
            // 未知时长标记已看时 payload 回退 durationSec=1, 不要把 00:01 当成真实总时长展示。
            return if (duration.isFinite() && duration > 1) "已看 · 共 ${formatTime(duration)}" else "已看"
        }
        val position = progress.positionSec
        if (!position.isFinite() || position < 1) return ""
        if (!duration.isFinite() || duration <= 0) return "看到 ${formatTime(position)}"
        val pct = ((position / duration) * 100).let { Math.round(it).toInt() }.coerceIn(0, 100)
        return "看到 ${formatTime(position)} / $pct% · 共 ${formatTime(duration)}"
    }
}
