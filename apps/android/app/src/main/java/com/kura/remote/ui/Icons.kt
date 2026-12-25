package com.kura.remote.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** 自绘图标 (24x24 网格), 避免额外下载 material-icons 依赖, 线条与网页内联 SVG 对齐。 */
enum class KuraIconKind {
    Search, Filter, Refresh, Settings, Back, Play, Pause, Back10, Forward10,
    Fullscreen, Link, Film, Close, External, Rotate, Info, Check,
}

@Composable
fun KuraIcon(
    kind: KuraIconKind,
    size: Dp = 20.dp,
    tint: Color = LocalContentColor.current,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier.size(size)) {
        drawKuraIcon(kind, tint)
    }
}

private fun DrawScope.drawKuraIcon(kind: KuraIconKind, tint: Color) {
    val u = this.size.minDimension / 24f
    val strokeWidth = 1.8f * u
    val strokeStyle = Stroke(width = strokeWidth, cap = StrokeCap.Round, join = StrokeJoin.Round)

    fun p(x: Float, y: Float) = Offset(x * u, y * u)
    fun line(x1: Float, y1: Float, x2: Float, y2: Float) {
        drawLine(tint, p(x1, y1), p(x2, y2), strokeWidth = strokeWidth, cap = StrokeCap.Round)
    }
    fun poly(vararg pts: Float, close: Boolean = false, fill: Boolean = false, withStroke: Boolean = true) {
        val path = Path()
        var i = 0
        while (i + 1 < pts.size) {
            if (i == 0) path.moveTo(pts[i] * u, pts[i + 1] * u) else path.lineTo(pts[i] * u, pts[i + 1] * u)
            i += 2
        }
        if (close) path.close()
        if (fill) drawPath(path, tint)
        if (withStroke) drawPath(path, tint, style = strokeStyle)
    }
    fun arc(cx: Float, cy: Float, r: Float, start: Float, sweep: Float) {
        drawArc(
            color = tint,
            startAngle = start,
            sweepAngle = sweep,
            useCenter = false,
            topLeft = p(cx - r, cy - r),
            size = Size(2 * r * u, 2 * r * u),
            style = strokeStyle,
        )
    }

    when (kind) {
        KuraIconKind.Search -> {
            drawCircle(tint, radius = 7f * u, center = p(11f, 11f), style = strokeStyle)
            line(16.2f, 16.2f, 20f, 20f)
        }
        KuraIconKind.Filter -> {
            line(4f, 6f, 20f, 6f)
            line(7f, 12f, 17f, 12f)
            line(10f, 18f, 14f, 18f)
        }
        KuraIconKind.Refresh -> {
            arc(12f, 12f, 8f, -150f, 300f)
            line(20f, 4f, 20f, 11f)
            line(20f, 11f, 13f, 11f)
        }
        KuraIconKind.Settings -> {
            line(4f, 7f, 20f, 7f)
            line(4f, 12f, 20f, 12f)
            line(4f, 17f, 20f, 17f)
            drawCircle(tint, 2f * u, p(9f, 7f), style = Stroke(width = strokeWidth, cap = StrokeCap.Round))
            drawCircle(tint, 2f * u, p(15f, 12f), style = Stroke(width = strokeWidth, cap = StrokeCap.Round))
            drawCircle(tint, 2f * u, p(10f, 17f), style = Stroke(width = strokeWidth, cap = StrokeCap.Round))
        }
        KuraIconKind.Back -> {
            poly(15f, 6f, 9f, 12f, 15f, 18f)
        }
        KuraIconKind.Play -> {
            poly(8f, 5.5f, 19f, 12f, 8f, 18.5f, close = true, fill = true, withStroke = false)
        }
        KuraIconKind.Pause -> {
            drawRoundRect(tint, topLeft = p(6f, 5f), size = Size(4f * u, 14f * u), cornerRadius = androidx.compose.ui.geometry.CornerRadius(1f * u))
            drawRoundRect(tint, topLeft = p(14f, 5f), size = Size(4f * u, 14f * u), cornerRadius = androidx.compose.ui.geometry.CornerRadius(1f * u))
        }
        KuraIconKind.Back10 -> {
            arc(12f, 12f, 7.5f, 30f, 290f)
            line(4f, 4f, 4f, 10f)
            line(4f, 10f, 10f, 10f)
        }
        KuraIconKind.Forward10 -> {
            arc(12f, 12f, 7.5f, 220f, 290f)
            line(20f, 4f, 20f, 10f)
            line(20f, 10f, 14f, 10f)
        }
        KuraIconKind.Fullscreen -> {
            poly(4f, 9f, 4f, 4f, 9f, 4f)
            poly(20f, 9f, 20f, 4f, 15f, 4f)
            poly(4f, 15f, 4f, 20f, 9f, 20f)
            poly(20f, 15f, 20f, 20f, 15f, 20f)
        }
        KuraIconKind.Link -> {
            drawArc(tint, -45f, 180f, false, p(2.5f, 9.5f), Size(8f * u, 8f * u), style = strokeStyle)
            drawArc(tint, 135f, 180f, false, p(13.5f, 6.5f), Size(8f * u, 8f * u), style = strokeStyle)
            line(10f, 14f, 14f, 10f)
            line(7.5f, 12.5f, 11.5f, 8.5f)
            line(12.5f, 15.5f, 16.5f, 11.5f)
        }
        KuraIconKind.Film -> {
            drawRoundRect(tint, topLeft = p(3f, 5f), size = Size(18f * u, 14f * u), cornerRadius = androidx.compose.ui.geometry.CornerRadius(2f * u), style = strokeStyle)
            poly(10f, 9f, 15f, 12f, 10f, 15f, close = true, fill = true, withStroke = false)
        }
        KuraIconKind.Close -> {
            line(6f, 6f, 18f, 18f)
            line(18f, 6f, 6f, 18f)
        }
        KuraIconKind.External -> {
            poly(13f, 5f, 19f, 5f, 19f, 11f)
            line(19f, 5f, 11f, 13f)
            poly(10f, 7f, 5f, 7f, 5f, 19f, 17f, 19f, 17f, 14f)
        }
        KuraIconKind.Rotate -> {
            drawRoundRect(tint, topLeft = p(7f, 3f), size = Size(10f * u, 18f * u), cornerRadius = androidx.compose.ui.geometry.CornerRadius(2f * u), style = strokeStyle)
            line(10f, 6f, 14f, 6f)
            arc(12f, 12f, 9.5f, 120f, 70f)
            arc(12f, 12f, 9.5f, -60f, 70f)
        }
        KuraIconKind.Info -> {
            drawCircle(tint, radius = 8.5f * u, center = p(12f, 12f), style = strokeStyle)
            drawCircle(tint, radius = 1.05f * u, center = p(12f, 8.2f))
            line(12f, 11.2f, 12f, 16.4f)
        }
        KuraIconKind.Check -> {
            poly(5f, 12.5f, 10f, 17.5f, 19f, 7f)
        }
    }
}
