@file:Suppress("PLATFORM_CLASS_MAPPED_TO_KOTLIN")

package io.github.yumistra.messagelogger

import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.style.CharacterStyle
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.text.style.UpdateAppearance
import android.view.View

// Must match JS (rows.ts). Private use area characters users never type
private const val FADE_START = ''
private const val FADE_END = ''
private const val LABEL_START = ''
private const val LABEL_SEPARATOR = ''
private const val LABEL_END = ''
private const val BG_START = '\uE005'
private const val BG_SEPARATOR = '\uE006'
private const val BG_END = '\uE007'
/** This single character → a horizontal rule (like an embed divider) */
private const val DIVIDER = '\uE008'

/** Text size of Discord's "(edited)" label */
private const val LABEL_SIZE = 0.75f

/** Opacity of previous content */
private const val FADE_ALPHA = 0.6f

/**
 * - FADE_START content FADE_END → dims the content
 * - LABEL_START color LABEL_SEPARATOR text LABEL_END → small, in that color, like Discord's "(edited)"
 * Processed from the end so earlier marker positions don't shift.
 */
internal fun styleMarkers(text: SpannableStringBuilder, view: View? = null) {
    // If there are no marker characters (\uE000–\uE007) at all (almost every message), return immediately
    if (!hasMarker(text)) return
    styleDividers(text)
    styleBackground(text, view)
    if (indexOf(text, FADE_START) < 0 && indexOf(text, LABEL_START) < 0) return
    var guard = 0
    while (guard++ < 500) {
        val s = text.toString() as java.lang.String
        val start = maxOf(s.lastIndexOf(FADE_START.code), s.lastIndexOf(LABEL_START.code))
        if (start < 0) return
        if (text[start] == FADE_START) {
            val end = s.indexOf(FADE_END.code, start)
            if (end >= 0) text.delete(end, end + 1)
            text.delete(start, start + 1)
            val contentEnd = if (end >= 0) end - 1 else text.length
            if (contentEnd > start && text.getSpans(start, contentEnd, HistoryColorSpan::class.java).isEmpty())
                text.setSpan(FadeSpan(FADE_ALPHA), start, contentEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            continue
        }
        val sep = s.indexOf(LABEL_SEPARATOR.code, start)
        val end = s.indexOf(LABEL_END.code, start)
        if (sep < 0 || end < 0 || sep > end) {
            text.delete(start, start + 1)
            continue
        }
        val color = try {
            Integer.parseInt(s.substring(start + 1, sep))
        } catch (_: NumberFormatException) {
            null
        }
        text.delete(end, end + 1)
        text.delete(start, sep + 1)
        val labelEnd = start + (end - sep - 1)
        if (labelEnd > start) {
            text.setSpan(RelativeSizeSpan(LABEL_SIZE), start, labelEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            if (color != null) text.setSpan(ForegroundColorSpan(color), start, labelEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
    }
}

/**
 * BG_START background color,bar color[,text color] BG_SEPARATOR lines BG_END → lays a mention-style background and left bar behind those lines (edit history part only)
 */
private fun styleBackground(text: SpannableStringBuilder, view: View?) {
    var guard = 0
    while (guard++ < 50) {
        val s = text.toString() as java.lang.String
        val start = s.lastIndexOf(BG_START.code)
        if (start < 0) return
        val sep = s.indexOf(BG_SEPARATOR.code, start)
        var end = s.indexOf(BG_END.code, start)
        if (sep < 0) {
            text.delete(start, start + 1)
            continue
        }
        val colors = s.substring(start + 1, sep)
        val c1 = (colors as java.lang.String).indexOf(','.code)
        val c2 = if (c1 >= 0) (colors as java.lang.String).indexOf(','.code, c1 + 1) else -1
        val bg = parse(if (c1 >= 0) colors.substring(0, c1) else colors)
        val bar = if (c1 >= 0) parse(colors.substring(c1 + 1, if (c2 >= 0) c2 else colors.length)) else null
        val fg = if (c2 >= 0) parse(colors.substring(c2 + 1)) else null
        if (end >= 0) text.delete(end, end + 1) else end = text.length
        text.delete(start, sep + 1)
        val contentEnd = end - (sep + 1 - start)
        if (bg != null && contentEnd > start) {
            text.setSpan(HistoryMark(bg, bar ?: bg), start, contentEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            // Higher priority = applied first, so links, mentions and labels keep their own colors
            if (fg != null) text.setSpan(HistoryColorSpan(fg), start, contentEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE or (1 shl Spanned.SPAN_PRIORITY_SHIFT))
        }
    }
}

/** Text color chosen for the edit history (shown as picked, not dimmed) */
private class HistoryColorSpan(color: Int) : ForegroundColorSpan(color)

/** Applies DividerSpan to the rule character (the character stays; a line is drawn in its place) */
private fun styleDividers(text: SpannableStringBuilder) {
    for (i in 0 until text.length) {
        if (text[i] == DIVIDER && text.getSpans(i, i + 1, DividerSpan::class.java).isEmpty())
            text.setSpan(DividerSpan(), i, i + 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
}

/**
 * A thin horizontal rule like an embed divider. Line height is lower than the text; color is that line's text color dimmed (red for deleted messages)
 */
internal class DividerSpan : android.text.style.ReplacementSpan() {
    override fun getSize(paint: android.graphics.Paint, text: CharSequence?, start: Int, end: Int, fm: android.graphics.Paint.FontMetricsInt?): Int {
        if (fm != null) {
            val h = Math.round(paint.textSize * 0.9f)
            fm.ascent = -h / 2
            fm.top = fm.ascent
            fm.descent = h - h / 2
            fm.bottom = fm.descent
            fm.leading = 0
        }
        return 1
    }

    override fun draw(canvas: android.graphics.Canvas, text: CharSequence?, start: Int, end: Int, x: Float, top: Int, y: Int, bottom: Int, paint: android.graphics.Paint) {
        val right = canvas.clipBounds.right.toFloat()
        if (right <= x) return
        val stroke = Math.max(1f, paint.textSize / 16f)
        val cy = (top + bottom) / 2f
        val oldColor = paint.color
        val oldStyle = paint.style
        paint.style = android.graphics.Paint.Style.FILL
        paint.color = (oldColor and 0x00ffffff) or (((oldColor ushr 24) * 0.25f).toInt() shl 24)
        canvas.drawRect(x, cy - stroke / 2f, right, cy + stroke / 2f, paint)
        paint.color = oldColor
        paint.style = oldStyle
    }
}

private fun parse(v: String): Int? = try {
    Integer.parseInt(v)
} catch (_: NumberFormatException) {
    null
}

/** Only marks where the edit history starts and ends (drawing is done by RowBackground) */
internal class HistoryMark(val bg: Int, val bar: Int)

private fun hasMarker(text: CharSequence): Boolean {
    val n = text.length
    var i = 0
    while (i < n) {
        val c = text[i++]
        if (c >= FADE_START && c <= DIVIDER) return true
    }
    return false
}

private fun indexOf(text: CharSequence, c: Char): Int {
    for (i in 0 until text.length) if (text[i] == c) return i
    return -1
}

// Applied after the content's other colors so those are dimmed too
private class FadeSpan(private val alpha: Float) : CharacterStyle(), UpdateAppearance {
    override fun updateDrawState(paint: TextPaint) {
        paint.alpha = (paint.alpha * alpha).toInt()
    }
}
