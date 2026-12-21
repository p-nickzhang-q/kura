package com.kura.remote.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/** 与手机网页版一致的深色设计 token。 */
object KuraColors {
    val Bg = Color(0xFF090B0F)
    val Surface = Color(0xFF11151C)
    val Surface2 = Color(0xFF171C26)
    val Text = Color(0xFFF4F6FA)
    val Muted = Color(0xFFA2ADBF)
    val Faint = Color(0xFF778296)
    val Accent = Color(0xFF7C96FF)
    val Ink = Color(0xFF0A0D14)
    val Ok = Color(0xFF58D39B)
    val Warm = Color(0xFFE6B56B)
    val Violet = Color(0xFF8E7CF0)
    val Rose = Color(0xFFC77D9A)
    val Teal = Color(0xFF4FB0C6)
    val Sand = Color(0xFFD9C7A3)
    val Danger = Color(0xFFFF7B72)

    val Line = Color(0x14F4F6FA)        // rgba(244,246,250,0.08)
    val LineStrong = Color(0x24F4F6FA)  // rgba(244,246,250,0.14)
    val Glass = Color(0xB811151C)       // rgba(17,21,28,0.72)
    val Scrim = Color(0xB8090B0F)       // rgba(9,11,15,0.72)

    val Sans = FontFamily.SansSerif
}

private val KuraColorScheme = darkColorScheme(
    primary = KuraColors.Accent,
    onPrimary = KuraColors.Ink,
    secondary = KuraColors.Ok,
    onSecondary = KuraColors.Ink,
    background = KuraColors.Bg,
    onBackground = KuraColors.Text,
    surface = KuraColors.Surface,
    onSurface = KuraColors.Text,
    surfaceVariant = KuraColors.Surface2,
    onSurfaceVariant = KuraColors.Muted,
    outline = KuraColors.LineStrong,
    error = KuraColors.Danger,
    onError = KuraColors.Ink,
)

private val KuraTypography = Typography(
    bodyLarge = TextStyle(fontFamily = KuraColors.Sans, fontSize = 15.sp, lineHeight = 22.sp, color = KuraColors.Text),
    bodyMedium = TextStyle(fontFamily = KuraColors.Sans, fontSize = 14.sp, lineHeight = 20.sp, color = KuraColors.Text),
    bodySmall = TextStyle(fontFamily = KuraColors.Sans, fontSize = 12.sp, lineHeight = 18.sp, color = KuraColors.Muted),
    titleLarge = TextStyle(fontFamily = KuraColors.Sans, fontSize = 24.sp, fontWeight = FontWeight.SemiBold, color = KuraColors.Text),
    titleMedium = TextStyle(fontFamily = KuraColors.Sans, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = KuraColors.Text),
    labelLarge = TextStyle(fontFamily = KuraColors.Sans, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = KuraColors.Text),
    labelMedium = TextStyle(fontFamily = KuraColors.Sans, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = KuraColors.Muted),
)

@Composable
fun KuraTheme(content: @Composable () -> Unit) {
    // 只做深色主题; isSystemInDarkTheme 保留给未来扩展 (当前始终深色, 与网页 color-scheme: dark 一致)。
    @Suppress("UNUSED_VARIABLE")
    val dark = isSystemInDarkTheme()
    MaterialTheme(
        colorScheme = KuraColorScheme,
        typography = KuraTypography,
        content = content,
    )
}
