@file:Suppress("PLATFORM_CLASS_MAPPED_TO_KOTLIN")

package io.github.yumistra.messagelogger

import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.View
import android.view.ViewGroup
import android.widget.TextSwitcher
import android.widget.TextView
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge

// Must match JS (rows.ts): marker appended to a reaction emoji's displayName  removedCount,color,f? 
private const val MARK_START = ''
private const val MARK_END = ''

/** Red box on the fully removed emoji button (a separate class so it can be recognized) */
internal class RemovedPillBackground : GradientDrawable()

/** The red (n) we added (a separate class so it can be recognized and removed on the next redraw) */
internal class RemovedCountSpan(color: Int) : ForegroundColorSpan(color)

/**
 * Reaction buttons below chat messages (com.discord.reactions.ShortcutsFlexbox).
 * After Discord draws the buttons, a red (n) is added next to the count on buttons whose emoji description (contentDescription) carries the marker JS inserted.
 * Fully removed emoji buttons (f) show only the red (n) instead of a count.
 */
internal object Pills : XC_MethodHook() {
    @Volatile
    var hooked = false
    var unhook: XC_MethodHook.Unhook? = null

    fun start(loader: ClassLoader) {
        val box = loader.loadClass("com.discord.reactions.ShortcutsFlexbox")
        var best: java.lang.reflect.Method? = null
        val ms = box.declaredMethods
        var i = 0
        while (i < ms.size) {
            val m = ms[i++]
            val p = m.parameterTypes
            if (m.returnType != Void.TYPE || p.size < 5 || p[0] != java.util.List::class.java) continue
            if (best == null || p.size > best.parameterTypes.size) best = m
        }
        unhook = XposedBridge.hookMethod(best ?: return, this)
        hooked = true
    }

    fun stop() {
        unhook?.unhook()
        unhook = null
        hooked = false
    }

    override fun afterHookedMethod(param: MethodHookParam) {
        try {
            walk(param.thisObject as? View ?: return, 0)
        } catch (_: Throwable) {
        }
    }

    private fun walk(v: View, depth: Int) {
        if (depth > 6) return
        val d = v.contentDescription
        if (d != null) {
            val s = d.toString()
            val js = s as java.lang.String
            val a = js.indexOf(MARK_START.code)
            if (a >= 0) {
                val b = js.indexOf(MARK_END.code, a)
                if (b > a) {
                    v.contentDescription = s.substring(0, a) + s.substring(b + 1)
                    mark(v, s.substring(a + 1, b))
                    return
                }
            }
            // Remove a previously added (n) or red box if left over (e.g. the marker disappeared after reacting again)
            if (depth > 0) {
                clear(v)
                plainBox(v)
            }
        }
        if (v is ViewGroup) {
            var i = 0
            while (i < v.childCount) walk(v.getChildAt(i++), depth + 1)
        }
    }

    private fun int(s: String, d: Int): Int = try {
        Integer.parseInt(s)
    } catch (_: NumberFormatException) {
        d
    }

    /** "n,color" or "n,color,f" (without Kotlin stdlib functions) */
    private fun mark(pill: View, body: String) {
        val j = body as java.lang.String
        val c1 = j.indexOf(','.code)
        if (c1 < 0) return
        val c2 = j.indexOf(','.code, c1 + 1)
        val n = int(body.substring(0, c1), -1)
        if (n < 0) return
        val color = int(if (c2 < 0) body.substring(c1 + 1) else body.substring(c1 + 1, c2), 0xfff23f43.toInt())
        val only = c2 >= 0 && body.substring(c2 + 1) == "f"
        val tv = countView(pill) ?: return
        val base = digits(tv.text)
        val out = SpannableStringBuilder()
        if (!only && base.isNotEmpty()) out.append(base).append(' ')
        val start = out.length
        out.append('(').append(n.toString()).append(')')
        out.setSpan(RemovedCountSpan(color), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        tv.text = out
        tv.visibility = View.VISIBLE
        var p: Any? = tv.parent
        while (p is View && p !== pill) {
            p.visibility = View.VISIBLE
            p.requestLayout()
            p = (p as View).parent
        }
        tv.requestLayout()
        if (only) redBox(pill, color) else plainBox(pill)
    }

    /** The original box (to restore it if Discord doesn't redraw and our box is left behind) */
    private val original = java.util.WeakHashMap<View, Drawable?>()

    /** Like a deleted message: pale red fill + red border, same corners as the original box */
    private fun redBox(pill: View, color: Int) {
        val now = pill.background
        if (now !is RemovedPillBackground) original[pill] = now
        val density = try {
            pill.resources.displayMetrics.density
        } catch (_: Throwable) {
            2f
        }
        var radius = 8f * density
        if (now is GradientDrawable && now !is RemovedPillBackground && android.os.Build.VERSION.SDK_INT >= 24) {
            try {
                if (now.cornerRadius > 0f) radius = now.cornerRadius
            } catch (_: Throwable) {
            }
        }
        val bg = RemovedPillBackground()
        bg.shape = GradientDrawable.RECTANGLE
        bg.cornerRadius = radius
        bg.setColor((0x33 shl 24) or (color and 0xffffff))
        bg.setStroke(Math.max(1, (1.5f * density).toInt()), color)
        pill.background = bg
    }

    private fun plainBox(pill: View) {
        if (pill.background !is RemovedPillBackground) return
        pill.background = original.remove(pill)
    }

    private fun clear(pill: View) {
        val tv = countView(pill) ?: return
        val t = tv.text as? Spanned ?: return
        if (t.getSpans(0, t.length, RemovedCountSpan::class.java).isEmpty()) return
        tv.text = digits(t)
    }

    private fun digits(t: CharSequence?): String {
        if (t == null) return ""
        val s = (t.toString() as java.lang.String).trim()
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (!(Character.isDigit(c) || c == ',' || c == '.' || c == 'K' || c == 'k' || c == 'M')) break
            i++
        }
        return s.substring(0, i)
    }

    /** The count text in the button: the current text of the count switcher (TextSwitcher), or else the count-only text */
    private fun countView(v: View): TextView? = switcher(v, 0) ?: numberText(v, 0)

    private fun switcher(v: View, depth: Int): TextView? {
        if (v is TextSwitcher) return v.currentView as? TextView
        if (v !is ViewGroup || depth > 5) return null
        var i = 0
        while (i < v.childCount) {
            val r = switcher(v.getChildAt(i++), depth + 1)
            if (r != null) return r
        }
        return null
    }

    private fun numberText(v: View, depth: Int): TextView? {
        if (v is TextView) return if (digits(v.text).isNotEmpty()) v else null
        if (v !is ViewGroup || depth > 5) return null
        var i = 0
        while (i < v.childCount) {
            val r = numberText(v.getChildAt(i++), depth + 1)
            if (r != null) return r
        }
        return null
    }
}
