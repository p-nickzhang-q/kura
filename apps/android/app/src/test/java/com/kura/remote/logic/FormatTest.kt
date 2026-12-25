package com.kura.remote.logic

import com.kura.remote.data.PlaybackProgress
import org.junit.Assert.assertEquals
import org.junit.Test

class FormatTest {

    @Test
    fun formatTimeHandlesNullNegativeAndHours() {
        assertEquals("--:--", Format.formatTime(null))
        assertEquals("--:--", Format.formatTime(Double.NaN))
        assertEquals("--:--", Format.formatTime(Double.POSITIVE_INFINITY))
        assertEquals("--:--", Format.formatTime(-1.0))
        assertEquals("00:00", Format.formatTime(0.0))
        assertEquals("00:59", Format.formatTime(59.9))
        assertEquals("01:00", Format.formatTime(60.0))
        assertEquals("59:59", Format.formatTime(3599.0))
        assertEquals("01:00:00", Format.formatTime(3600.0))
        assertEquals("01:01:01", Format.formatTime(3661.0))
    }

    @Test
    fun formatSize() {
        assertEquals("0 B", Format.formatSize(0))
        assertEquals("999 B", Format.formatSize(999))
        assertEquals("1 KB", Format.formatSize(1024))
        assertEquals("1.5 MB", Format.formatSize(1_572_864))
        assertEquals("2.00 GB", Format.formatSize(2_147_483_648))
    }

    @Test
    fun posterNumberHelpers() {
        assertEquals("", Format.lastDigits("ABC"))
        assertEquals("005", Format.lastDigits("A5"))
        assertEquals("123", Format.lastDigits("ABP-123"))
        assertEquals("234", Format.lastDigits("1234"))
        assertEquals("012", Format.lastDigits("AB-7-CD12X"))
        assertEquals("123", Format.posterNumText("ABP-123", "key"))
        assertEquals("ABC", Format.posterNumText("", "abcdef"))
        assertEquals("001", Format.posterNumText("", "1"))
    }

    @Test
    fun cardMetaAndTypeLabel() {
        assertEquals("2024 · S1", Format.cardMeta("2024-05-01", "S1", "censored", "有码", "影片"))
        assertEquals("2024", Format.cardMeta("2024-05-01", "", "censored", "有码", "影片"))
        assertEquals("有码", Format.cardMeta("", "", "censored", "有码", "影片"))
        assertEquals("电影", Format.cardMeta("", "", "", "", "电影"))
        assertEquals("有码", Format.itemTypeLabel("有码", "censored", "影片"))
        assertEquals("无码", Format.itemTypeLabel("", "uncensored", "影片"))
        assertEquals("电影", Format.itemTypeLabel("", "", "电影"))
        assertEquals("2024", Format.parseDateYear("2024-01-01"))
        assertEquals("", Format.parseDateYear("24"))
    }

    @Test
    fun extensionAndRate() {
        assertEquals("mp4", Format.fileExtension("movie.mp4"))
        assertEquals("MP4", Format.fileExtension("movie.MP4"))
        assertEquals("", Format.fileExtension("noext"))
        assertEquals("", Format.fileExtension(".hidden"))
        assertEquals("1×", Format.formatRate(1f))
        assertEquals("1.25×", Format.formatRate(1.25f))
        assertEquals("1.5×", Format.formatRate(1.5f))
        assertEquals("2×", Format.formatRate(2f))
    }

    @Test
    fun progressSummaryTextMatchesWeb() {
        assertEquals("", Format.progressSummaryText(null))
        assertEquals("", Format.progressSummaryText(PlaybackProgress(0.5, 100.0, false, 1)))
        assertEquals("已看", Format.progressSummaryText(PlaybackProgress(100.0, 0.0, true, 1)))
        // 未知时长标记已看回退 1s: 不把 00:01 当真实总时长展示
        assertEquals("已看", Format.progressSummaryText(PlaybackProgress(1.0, 1.0, true, 1)))
        assertEquals("已看", Format.progressSummaryText(PlaybackProgress(1.0, Double.NaN, true, 1)))
        assertEquals("已看 · 共 10:00", Format.progressSummaryText(PlaybackProgress(600.0, 600.0, true, 1)))
        assertEquals("看到 02:00 / 20% · 共 10:00", Format.progressSummaryText(PlaybackProgress(120.0, 600.0, false, 1)))
        assertEquals("看到 00:05", Format.progressSummaryText(PlaybackProgress(5.0, 0.0, false, 1)))
    }
}
