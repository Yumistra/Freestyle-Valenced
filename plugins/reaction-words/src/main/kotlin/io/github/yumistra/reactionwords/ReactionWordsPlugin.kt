@file:JvmName("ReactionWordsPlugin")

package io.github.yumistra.reactionwords

import android.os.SystemClock
import android.graphics.Typeface
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.TextView
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import de.robv.android.xposed.XposedHelpers
import java.lang.reflect.Method
import java.util.WeakHashMap
import kotlin.math.abs

/**
 * Native part of Reaction+ (formerly Reaction Words): adds a long press to the "Add reaction" button at the end of the reaction row.
 *
 * Discord only has a tap on this button, no long press, so JS can't know about it.
 * To avoid depending on Discord's touch handling (listeners that keep it from clashing with scrolling), we watch the touches
 * going into the button (ViewGroup.dispatchTouchEvent) directly and detect the long press. When detected:
 *  - vibrate and set an "it was the add reaction button" flag
 *  - call the "reaction long press" function the reaction row (ShortcutsFlexbox.setReactions) received, with the first reaction, so Discord tells JS the message
 *  - block the tap on release (which would open the emoji picker)
 * JS checks the flag via takeAddLongPress and reacts with every emoji on the message instead of showing the reaction list.
 */

private const val FLEXBOX = "com.discord.reactions.ShortcutsFlexbox"
private const val ADD_VIEW = "com.discord.reactions.AddReactionView"
private const val REACTION_VIEW = "com.discord.reactions.ReactionView"
/** Size of the add reaction button and the Aa button (fraction of the reaction cell height, square) */
private const val SIZE_RATIO = 0.86f
/**
 * How long the flag stays alive (from the vibration, ms). Long enough to catch the signal from the simulated long press (long press time + cancel after 150 ms).
 * Reactions the user taps after that work as usual. Changed in settings (setIgnoreMs)
 */
@Volatile private var ignoreMs = 1000L
private fun pendingTtl() = ignoreMs

private class Row(val first: Any, val longPress: Any)

/** Draws the original background once in a left square and once in a right square (so it looks like two buttons: add reaction + Aa) */
private class Twin(val orig: android.graphics.drawable.Drawable, val gap: Int) : android.graphics.drawable.Drawable() {
    override fun draw(canvas: android.graphics.Canvas) {
        val b = bounds
        // If the width isn't two cells yet (size not settled), draw the original background as is (so it doesn't look broken)
        if (b.width() < b.height() * 2 + gap - 2) {
            orig.bounds = b
            orig.draw(canvas)
            return
        }
        val side = b.height()
        val top = b.top + (b.height() - side) / 2
        val save = android.graphics.Rect(orig.bounds)
        orig.setBounds(b.left, top, b.left + side, top + side)
        orig.draw(canvas)
        orig.setBounds(b.left + side + gap, top, b.left + side * 2 + gap, top + side)
        orig.draw(canvas)
        orig.bounds = save
    }
    override fun setAlpha(alpha: Int) {
        orig.alpha = alpha
    }
    override fun setColorFilter(colorFilter: android.graphics.ColorFilter?) {
        orig.colorFilter = colorFilter
    }
    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = android.graphics.PixelFormat.TRANSLUCENT
    override fun isStateful(): Boolean = orig.isStateful
    override fun onStateChange(state: IntArray): Boolean = orig.setState(state)
}

private class Press(val view: View, val x: Float, val y: Float, val run: Runnable) {
    var fired = false
}

private fun invoke1(fn: Any, arg: Any?) {
    val m: Method = fn.javaClass.methods.first { it.name == "invoke" && it.parameterTypes.size == 1 }
    m.isAccessible = true
    m.invoke(fn, arg)
}

val reactionWordsPlugin = plugin {
    var unhooks = emptyList<XC_MethodHook.Unhook>()

    start {
        val cl = classLoader
        val rows = WeakHashMap<View, Row>()
        var pendingAt = 0L
        /** Counter incremented on every long press (so JS doesn't handle the same long press twice) */
        var pendingSeq = 0
        /** What to do: all (react with everything), word (word reaction dialog) */
        var pendingKind = "all"
        var press: Press? = null
        // Status (shown in the settings screen)
        var rowHook = false
        var touchHook = false
        var rowsSeen = 0
        var touches = 0
        var fires = 0
        var lastError = ""
        /** Recent events (for copying the log) */
        val nlog = java.util.ArrayDeque<String>()
        fun note(msg: String) {
            val t = java.text.SimpleDateFormat("HH:mm:ss.SSS", java.util.Locale.US).format(java.util.Date())
            synchronized(nlog) {
                nlog.addLast("$t $msg")
                while (nlog.size > 120) nlog.removeFirst()
            }
        }

        // ── Detailed log: events kept separately per button (copied via Copy log in settings) ──
        val t0 = SystemClock.uptimeMillis()
        val seenButtons = WeakHashMap<View, Boolean>()
        val traces = WeakHashMap<View, ArrayList<String>>()
        fun bid(v: View) = Integer.toHexString(System.identityHashCode(v))
        val repRe = Regex(" \\(x(\\d+)\\)$")
        fun trace(v: View, msg: String) {
            seenButtons[v] = true
            val q = traces.getOrPut(v) { ArrayList() }
            val ms = SystemClock.uptimeMillis() - t0
            synchronized(q) {
                // If the same event repeats, only bump the count
                val last = q.lastOrNull()
                if (last != null) {
                    val body = last.substringAfter(' ').replace(repRe, "")
                    if (body == msg) {
                        val n = repRe.find(last)?.groupValues?.get(1)?.toInt() ?: 1
                        q[q.size - 1] = "+$ms $msg (x${n + 1})"
                        return
                    }
                }
                q.add("+$ms $msg")
                // Keep the first 12 lines (from the first attach) and drop the middle
                while (q.size > 90) q.removeAt(12)
            }
        }
        fun specStr(s: Int): String {
            val m = when (View.MeasureSpec.getMode(s)) {
                View.MeasureSpec.EXACTLY -> "E"
                View.MeasureSpec.AT_MOST -> "A"
                else -> "U"
            }
            return "$m${View.MeasureSpec.getSize(s)}"
        }
        fun lpStr(lp: android.view.ViewGroup.LayoutParams?): String {
            if (lp == null) return "lp=null"
            fun d(x: Int) = when (x) {
                -1 -> "MATCH"
                -2 -> "WRAP"
                else -> x.toString()
            }
            val sb = StringBuilder("lp=${lp.javaClass.simpleName}(${d(lp.width)}x${d(lp.height)}")
            (lp as? android.view.ViewGroup.MarginLayoutParams)?.let { sb.append(" m=${it.leftMargin},${it.topMargin},${it.rightMargin},${it.bottomMargin}") }
            (lp as? android.widget.LinearLayout.LayoutParams)?.let { if (it.weight != 0f) sb.append(" weight=${it.weight}") }
            for (f in listOf("FlexGrow", "FlexShrink", "FlexBasisPercent", "AlignSelf")) {
                try {
                    val x = lp.javaClass.getMethod("get$f").invoke(lp)
                    sb.append(" $f=$x")
                } catch (e: Throwable) {
                }
            }
            sb.append(")")
            return sb.toString()
        }
        fun viewStr(c: View): String {
            val a = IntArray(2)
            try {
                c.getLocationOnScreen(a)
            } catch (e: Throwable) {
            }
            val vis = when (c.visibility) {
                View.VISIBLE -> ""
                View.INVISIBLE -> " INVISIBLE"
                else -> " GONE"
            }
            val kids = (c as? android.view.ViewGroup)?.let { " kids=${it.childCount}" } ?: ""
            return "${c.javaClass.name}@${bid(c)} ${c.width}x${c.height} at(${a[0]},${a[1]}) frame(${c.left},${c.top},${c.right},${c.bottom}) measured=${c.measuredWidth}x${c.measuredHeight}$vis$kids ${lpStr(c.layoutParams)}"
        }

        val addViewClass: Class<*>? = try {
            cl.loadClass(ADD_VIEW)
        } catch (e: Throwable) {
            lastError = "AddReactionView: $e"
            null
        }

        /** The reaction row containing the button */
        fun rowOf(v: View): Row? {
            var p: Any? = v.parent
            while (p is View) {
                rows[p]?.let { return it }
                p = p.parent
            }
            return null
        }

        val reactionViewClass: Class<*>? = try {
            cl.loadClass(REACTION_VIEW)
        } catch (e: Throwable) {
            null
        }

        /** The first visible reaction near the button (same row). Some versions renamed it, so if not found, use a neighboring long-pressable cell */
        var seenNear = ""
        fun firstReactionNear(v: View): View? {
            var p: Any? = v.parent
            var self: View = v
            var depth = 0
            val names = ArrayList<String>()
            while (p is android.view.ViewGroup && depth < 3) {
                var fallback: View? = null
                for (i in 0 until p.childCount) {
                    val c = p.getChildAt(i)
                    if (c === self || c.visibility != View.VISIBLE) continue
                    if (names.size < 6) names.add("${c.javaClass.simpleName}${if (c.isLongClickable) "*" else ""}")
                    if (reactionViewClass?.isInstance(c) == true) return c
                    if (fallback == null && c.isLongClickable && addViewClass?.isInstance(c) != true) fallback = c
                }
                if (fallback != null) return fallback
                self = p
                p = p.parent
                depth++
            }
            seenNear = names.joinToString(", ")
            return null
        }

        /** The first cell in the button's row (the first reaction). The button may be wrapped, so walk up a few levels to search */
        fun firstSibling(v: View): View? {
            var self: View = v
            var p: Any? = v.parent
            var depth = 0
            while (p is android.view.ViewGroup && depth < 3) {
                for (i in 0 until p.childCount) {
                    val c = p.getChildAt(i)
                    // Reaction cells only (excluding things like thin dividers): reasonably tall, wide cells
                    val minH = 16 * c.resources.displayMetrics.density
                    if (c !== self && c.visibility == View.VISIBLE && c.width > 0 && c.height >= minH && c.width >= c.height * 0.8f && addViewClass?.isInstance(c) != true) return c
                }
                self = p
                p = p.parent
                depth++
            }
            return null
        }

        /** Presses and holds the center of the cell, then cancels (a cancel rather than a release, so no tap happens) */
        fun simulateLongPress(target: View) {
            val t0 = SystemClock.uptimeMillis()
            val x = target.width / 2f
            val y = target.height / 2f
            val down = MotionEvent.obtain(t0, t0, MotionEvent.ACTION_DOWN, x, y, 0)
            target.dispatchTouchEvent(down)
            down.recycle()
            target.postDelayed({
                val now = SystemClock.uptimeMillis()
                val cancel = MotionEvent.obtain(t0, now, MotionEvent.ACTION_CANCEL, x, y, 0)
                target.dispatchTouchEvent(cancel)
                cancel.recycle()
                target.isPressed = false
            }, ViewConfiguration.getLongPressTimeout() + 150L)
        }

        fun fire(v: View, kind: String = "all") {
            try {
                pendingAt = SystemClock.uptimeMillis()
                pendingSeq++
                pendingKind = kind
                fires++
                note("fire kind=$kind seq=$pendingSeq view=${v.javaClass.simpleName} w=${v.width} h=${v.height}")
                if (kind == "all") v.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
                // 1) If the reaction row was remembered, use its long press function
                val row = rowOf(v)
                if (row != null) {
                    invoke1(row.longPress, row.first)
                    return
                }
                // 2) Otherwise act as if the neighboring first reaction was long-pressed (Discord does the same)
                val first = firstReactionNear(v)
                if (first != null && first.performLongClick()) return
                // 3) Versions where reaction cells detect long press from touches themselves: send touches as if a finger were held on the neighboring reaction
                val sib = firstSibling(v)
                if (sib != null) {
                    simulateLongPress(sib)
                    note("simulated long press on ${sib.javaClass.simpleName} w=${sib.width} h=${sib.height}")
                    lastError = ""
                    return
                }
                pendingAt = 0L
                lastError = "No reaction next to the button (sibling=${firstSibling(v) != null}, reactionView=${reactionViewClass != null}, found=${first != null}, near: $seenNear)"
            } catch (e: Throwable) {
                pendingAt = 0L
                lastError = "long press: $e"
                log.e(lastError)
            }
        }

        // ── Sizing the add reaction button + a "React with a word" button next to it ─────────────
        val wordButtons = WeakHashMap<View, View>()
        val scheduled = WeakHashMap<View, Boolean>()
        var fitSize = true
        var showWord = true
        var buttonsMade = 0

        fun firstTextView(v: View?): TextView? {
            if (v is TextView) return v
            if (v is android.view.ViewGroup) for (i in 0 until v.childCount) firstTextView(v.getChildAt(i))?.let { return it }
            return null
        }

        fun copyLp(lp: android.view.ViewGroup.LayoutParams?): android.view.ViewGroup.LayoutParams? {
            if (lp == null) return null
            return try {
                lp.javaClass.getConstructor(lp.javaClass).newInstance(lp)
            } catch (e: Throwable) {
                try {
                    lp.javaClass.getConstructor(android.view.ViewGroup.MarginLayoutParams::class.java).newInstance(lp)
                } catch (e2: Throwable) {
                    null
                }
            }
        }

        fun screenX(v: View): Int {
            val a = IntArray(2)
            v.getLocationOnScreen(a)
            return a[0]
        }

        /** The visible reaction right before the add reaction button (or the cell wrapping it) */
        fun lastReactionBefore(v: View): View? {
            var self: View = v
            var p: Any? = v.parent
            var depth = 0
            while (p is android.view.ViewGroup && depth < 3) {
                val i = p.indexOfChild(self)
                for (k in i - 1 downTo 0) {
                    val c = p.getChildAt(k)
                    if (c.visibility == View.VISIBLE && c.width > 0) return c
                }
                self = p
                p = p.parent
                depth++
            }
            return null
        }

        /** Add reaction button icon color (else the reaction count color, dimmed) */
        fun iconColor(add: View, sample: View?): Int {
            fun find(v: View?): android.widget.ImageView? {
                if (v is android.widget.ImageView) return v
                if (v is android.view.ViewGroup) for (i in 0 until v.childCount) find(v.getChildAt(i))?.let { return it }
                return null
            }
            find(add)?.imageTintList?.defaultColor?.let { return it }
            val t = firstTextView(sample)?.currentTextColor ?: return 0xFFB5BAC1.toInt()
            return (t and 0x00FFFFFF) or (0xB3 shl 24)
        }

        /**
         * Aa is placed "inside" the add reaction button (LinearLayout). Inserting it directly into the row of reactions made Discord
         * reuse reaction cells in order, so Aa ended up between reactions or the app froze.
         * The button cell and icon stay as they are; the button is widened to [square][gap][square]
         * and its background replaced with one that draws the original twice (Twin), so it looks like two buttons.
         */
        /** The left margin first seen (restored when the row changes) */
        val baseMargin = WeakHashMap<View, Int>()

        fun makeButton(add: View): TextView {
            val tv = TextView(add.context)
            tv.text = "Aa"
            tv.gravity = Gravity.CENTER
            tv.typeface = Typeface.DEFAULT_BOLD
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            tv.includeFontPadding = false
            tv.contentDescription = "React with a word"
            tv.isClickable = true
            // Which message it is comes from the reaction next to the add reaction button
            tv.setOnClickListener { fire(add, "word") }
            buttonsMade++
            return tv
        }

        // Previously measured values (applied right as a new button appears, before measuring, so it doesn't change a step late)
        var knownSize = 0
        var knownGap = 0
        var knownIconW = 0
        var knownT = Float.NaN

        /** The look first seen (restored if it isn't a chat reaction row) */
        class Orig(val w: Int, val h: Int, val pl: Int, val pt: Int, val pr: Int, val pb: Int, val gravity: Int)
        val origLook = WeakHashMap<View, Orig>()

        /** Buttons in places where sizing doesn't stick and they stretch (forum post headers etc.). Left as is there */
        val skipped = WeakHashMap<View, Boolean>()
        val stretchCount = WeakHashMap<View, Int>()
        /** Size the button should use when measured (width, height) */
        val targetSize = WeakHashMap<View, Pair<Int, Int>>()
        val flexboxClass: Class<*>? = try {
            cl.loadClass(FLEXBOX)
        } catch (e: Throwable) {
            null
        }
        fun inChatRow(v: View): Boolean {
            var p: Any? = v.parent
            var depth = 0
            while (p is View && depth < 3) {
                if (flexboxClass?.isInstance(p) == true) return true
                p = p.parent
                depth++
            }
            return flexboxClass == null
        }

        /** Don't shrink when the row is short on width (wrap to the next line instead), and don't stretch when there's room */
        fun noFlex(x: View?) {
            val lp = x?.layoutParams ?: return
            try {
                val shrink = lp.javaClass.getMethod("getFlexShrink").invoke(lp) as? Float
                val grow = lp.javaClass.getMethod("getFlexGrow").invoke(lp) as? Float
                if (shrink != 0f || grow != 0f) {
                    lp.javaClass.getMethod("setFlexShrink", Float::class.javaPrimitiveType).invoke(lp, 0f)
                    lp.javaClass.getMethod("setFlexGrow", Float::class.javaPrimitiveType).invoke(lp, 0f)
                    x.layoutParams = lp
                }
            } catch (e: Throwable) {
            }
        }

        /**
         * Whether there's room for an Aa cell to the right of the add reaction button (so it doesn't overlap another button attached on the right).
         * Measured by position within the same container, not on screen (while the screen slides in, the on-screen position is off screen, so it always said "no room")
         */
        fun roomForAa(v: View, size: Int, gap: Int): Boolean {
            val g = v.parent as? android.view.ViewGroup ?: return false
            if (size <= 0 || !v.isLaidOut) return false
            val left = v.left
            val top = v.top
            val bottom = v.top + maxOf(v.height, size)
            val need = left + size * 2 + gap
            var limit = g.width - g.paddingRight
            for (i in 0 until g.childCount) {
                val c = g.getChildAt(i)
                if (c === v || c.visibility != View.VISIBLE || c.width <= 0) continue
                val overlapsRow = c.top < bottom && c.bottom > top
                // Cells on the right or covering the button (follow button etc.)
                if (overlapsRow && c.right > left + 1) limit = minOf(limit, maxOf(c.left, left))
            }
            val ok = need <= limit
            trace(v, "room for Aa: $ok (left=$left need=$need limit=$limit)")
            return ok
        }

        /** Whether the add reaction button is inside (the button cell at the end of the reaction row) */
        fun holdsAdd(c: View): Boolean {
            if (addViewClass?.isInstance(c) == true) return true
            val g = c as? android.view.ViewGroup ?: return false
            for (i in 0 until g.childCount) if (addViewClass?.isInstance(g.getChildAt(i)) == true) return true
            return false
        }

        /**
         * The reaction to size against.
         * Inside a chat reaction row (ShortcutsFlexbox), that row's first reaction; otherwise (forum post header), the reaction row right next to it.
         * Doesn't climb beyond that (previously it mistook the message body for a reaction and the button became huge)
         */
        fun reactionRef(v: View): View? {
            val minH = 16 * v.resources.displayMetrics.density
            var self: View = v
            var p: Any? = v.parent
            var depth = 0
            while (p is android.view.ViewGroup && depth < 3) {
                if (flexboxClass?.isInstance(p) == true) {
                    for (i in 0 until p.childCount) {
                        val c = p.getChildAt(i)
                        if (c !== self && c.visibility == View.VISIBLE && c.width > 0 && c.height >= minH && !holdsAdd(c)) return c
                    }
                    return null
                }
                self = p
                p = p.parent
                depth++
            }
            val g = v.parent as? android.view.ViewGroup ?: return null
            for (i in 0 until g.childCount) {
                val row = g.getChildAt(i) as? android.view.ViewGroup ?: continue
                if (flexboxClass?.isInstance(row) != true || row.visibility != View.VISIBLE || row.height < minH) continue
                for (k in 0 until row.childCount) {
                    val c = row.getChildAt(k)
                    if (c.visibility == View.VISIBLE && c.width > 0 && !holdsAdd(c)) return row
                }
            }
            return null
        }

        /** Buttons where no reactions are visible are collapsed (size 0, transparent) */
        val collapsed = WeakHashMap<View, Boolean>()

        fun parents(v: View): String {
            val out = ArrayList<String>()
            var p: Any? = v.parent
            while (p is View && out.size < 3) {
                out.add(p.javaClass.name)
                p = p.parent
            }
            return out.joinToString(" < ")
        }

        fun restore(v: android.widget.LinearLayout) {
            trace(v, "restore: target=${targetSize[v]} now=${v.width}x${v.height}")
            if (targetSize.remove(v) != null) v.requestLayout()
            collapsed.remove(v)
            (wordButtons[v] as? View)?.let { v.removeView(it) }
            (v.background as? Twin)?.let { v.background = it.orig }
            origLook[v]?.let { o ->
                v.layoutParams?.let { lp ->
                    if (lp.width != o.w || lp.height != o.h) {
                        lp.width = o.w
                        lp.height = o.h
                        v.layoutParams = lp
                    }
                }
                if (v.paddingLeft != o.pl || v.paddingTop != o.pt || v.paddingRight != o.pr || v.paddingBottom != o.pb) v.setPadding(o.pl, o.pt, o.pr, o.pb)
                if (v.gravity != o.gravity) v.gravity = o.gravity
            }
            if (v.alpha != 1f) v.alpha = 1f
            if (v.translationY != 0f) v.translationY = 0f
        }

        fun ensure(v: View) {
            if (!v.isAttachedToWindow || v !is android.widget.LinearLayout) return
            if (!origLook.containsKey(v)) {
                val lp = v.layoutParams
                origLook[v] = Orig(lp?.width ?: -2, lp?.height ?: -2, v.paddingLeft, v.paddingTop, v.paddingRight, v.paddingBottom, v.gravity)
            }
            // Whether it's inside a chat reaction row (ShortcutsFlexbox) or elsewhere, like a forum post header
            val loose = !inChatRow(v)
            if (skipped[v] == true) {
                trace(v, "ensure: skipped earlier, restore")
                restore(v)
                return
            }
            val sib = reactionRef(v)
            var aa = wordButtons[v] as? TextView
            // Original background (if Discord sets it again, that becomes the new original)
            val cur = v.background
            val orig = if (cur is Twin) cur.orig else cur
            // In a forum post header with no visible reaction next to it, collapse the button too (expanded again when reactions appear)
            if (loose && sib == null) {
                if (collapsed[v] != true) trace(v, "ensure: LOOSE, no reaction shown next to it, collapse (now ${v.width}x${v.height})")
                collapsed[v] = true
                aa?.let { v.removeView(it) }
                if (cur is Twin) v.background = cur.orig
                if (targetSize[v] != Pair(0, 0)) {
                    targetSize[v] = Pair(0, 0)
                    v.requestLayout()
                }
                if (v.alpha != 0f) v.alpha = 0f
                return
            }
            if (collapsed.remove(v) == true) trace(v, "ensure: reaction shown again, expand")
            val size = if (sib != null && sib.height > 0) {
                if (fitSize) (sib.height * SIZE_RATIO).toInt() else sib.height
            } else if (knownSize > 0) {
                knownSize
            } else {
                v.height.takeIf { it > 0 } ?: run {
                    trace(v, "ensure: no size yet (no sib, no known size, h=0)")
                    return
                }
            }
            var gap = if (knownGap > 0) knownGap else (6 * v.resources.displayMetrics.density).toInt()
            if (sib != null && !loose) {
                val sp = sib.parent as? android.view.ViewGroup
                val i = sp?.indexOfChild(sib) ?: -1
                val next = if (sp != null && i >= 0 && i + 1 < sp.childCount) sp.getChildAt(i + 1) else null
                if (next != null && next.visibility == View.VISIBLE && next.left > sib.right) gap = next.left - sib.right
            }
            // Forum post headers don't wrap: Aa only if there's room up to the button on the right (follow etc.)
            val wantWord = showWord && (!loose || roomForAa(v, size, gap))
            if (!fitSize && !wantWord) {
                trace(v, "ensure: fit and Aa both off")
                if (targetSize.remove(v) != null) v.requestLayout()
                aa?.let { v.removeView(it) }
                if (cur is Twin) v.background = cur.orig
                if (v.alpha != 1f) v.alpha = 1f
                return
            }
            // Button size: one square, or two + a gap with Aa
            val width = if (wantWord) size * 2 + gap else size
            // Hide it until sized (the first moment) so a squashed look never shows
            // Keep the row from stretching or shrinking the button (in forum post headers it stretched to fill the spare width).
            // Only touch the wrapping cell in chat reaction rows
            noFlex(v)
            if (!loose) noFlex(v.parent as? View)
            // Only give up when the row ignores our size and stretches it. Mistaking the size we set earlier (the width with Aa)
            // for a stretch and restoring it left a long button with only Aa missing
            val cl0 = v.layoutParams
            val ourW = cl0 != null && cl0.width > 0
            val ourH = cl0 != null && cl0.height > 0
            if (loose && v.height > 0 && v.width > 0 && ((ourW && v.width > cl0!!.width * 1.6f) || (ourH && v.height > cl0!!.height * 1.6f))) {
                val n = (stretchCount[v] ?: 0) + 1
                stretchCount[v] = n
                // Restoring it makes Discord stretch it just as much. The size is pinned at layout time, so only log
                if (n == 3) note("still stretched outside the chat row: w=${v.width} h=${v.height} set=${cl0!!.width}x${cl0.height} in ${parents(v)}")
                v.requestLayout()
            } else {
                stretchCount.remove(v)
            }
            val ready = abs(v.width - width) <= 1 && abs(v.height - size) <= 1
            trace(v, "ensure: ${if (loose) "LOOSE" else "chat"} want=${width}x$size now=${v.width}x${v.height} ready=$ready word=$wantWord gap=$gap sib=${sib?.let { "${it.javaClass.simpleName} ${it.width}x${it.height}" }} alpha=${v.alpha} ty=${v.translationY} ${lpStr(v.layoutParams)}")
            val alpha = if (ready) 1f else 0f
            if (v.alpha != alpha) v.alpha = alpha
            // If the cell wrapping the button pins its width it can't grow: make it wrap its content
            (v.parent as? View)?.takeIf { !loose && it !== sib?.parent }?.layoutParams?.let { plp ->
                if (plp.width >= 0 && plp.width < width) {
                    plp.width = android.view.ViewGroup.LayoutParams.WRAP_CONTENT
                    (v.parent as View).layoutParams = plp
                }
                if (plp.height >= 0 && plp.height < size) {
                    plp.height = android.view.ViewGroup.LayoutParams.WRAP_CONTENT
                    (v.parent as View).layoutParams = plp
                }
            }
            val tgt = Pair(width, size)
            if (targetSize[v] != tgt) {
                targetSize[v] = tgt
                v.requestLayout()
            }
            v.layoutParams?.let { lp ->
                if (lp.width != width || lp.height != size) {
                    lp.width = width
                    lp.height = size
                    v.layoutParams = lp
                }
            }
            // Background
            if (wantWord) {
                if (orig != null && (cur !is Twin || cur.gap != gap)) v.background = Twin(orig, gap)
            } else if (cur is Twin) {
                v.background = cur.orig
            }
            // Center the icon in the left square (only the left margin changes; the icon cell itself isn't touched)
            var iconW = 0
            for (i in 0 until v.childCount) {
                val c = v.getChildAt(i)
                if (c === aa || c.visibility == View.GONE) continue
                val m = c.layoutParams as? android.view.ViewGroup.MarginLayoutParams
                iconW += c.measuredWidth + (m?.leftMargin ?: 0) + (m?.rightMargin ?: 0)
            }
            // Not measured yet, or wider than its own square (a leftover measurement): use the remembered width
            if ((iconW <= 0 || iconW > size) && knownIconW > 0) iconW = knownIconW
            // Remembered values only come from chat reaction rows (the large values from forum post headers broke the chat button size)
            if (!loose && sib != null && sib.height > 0) {
                knownSize = size
                knownGap = gap
            }
            if (!loose && iconW in 1..size) knownIconW = iconW
            val padL = ((size - iconW) / 2).coerceAtLeast(0)
            if (v.gravity != (Gravity.START or Gravity.CENTER_VERTICAL)) v.gravity = Gravity.START or Gravity.CENTER_VERTICAL
            if (v.paddingLeft != padL || v.paddingRight != 0 || v.paddingTop != 0 || v.paddingBottom != 0) v.setPadding(padL, 0, 0, 0)
            // Aa: the right square
            if (wantWord) {
                if (aa == null) {
                    aa = makeButton(v)
                    wordButtons[v] = aa
                }
                if (aa.parent !== v) {
                    (aa.parent as? android.view.ViewGroup)?.removeView(aa)
                    v.addView(aa, android.widget.LinearLayout.LayoutParams(size, size))
                }
                val start = (size + gap - padL - iconW).coerceAtLeast(0)
                (aa.layoutParams as? android.widget.LinearLayout.LayoutParams)?.let { lp ->
                    if (lp.width != size || lp.height != size || lp.leftMargin != start) {
                        lp.width = size
                        lp.height = size
                        lp.leftMargin = start
                        lp.marginStart = start
                        aa.layoutParams = lp
                    }
                }
                val c = iconColor(v, sib)
                if (aa.currentTextColor != c) aa.setTextColor(c)
            } else if (aa != null) {
                v.removeView(aa)
            }
            // Make the left gap match the gap between reactions (measured on screen)
            val lastReaction = lastReactionBefore(v)
            val vlp = v.layoutParams as? android.view.ViewGroup.MarginLayoutParams
            if (vlp != null && !baseMargin.containsKey(v)) baseMargin[v] = vlp.marginStart
            if (loose && vlp != null) {
                // In forum post headers a ConstraintLayout decides positions: leave the gap alone (touching it kept widening it)
                val base = baseMargin[v] ?: vlp.marginStart
                if (vlp.marginStart != base) {
                    vlp.marginStart = base
                    vlp.leftMargin = base
                    v.layoutParams = vlp
                }
            } else if (lastReaction != null && vlp != null && v.width > 0 && lastReaction.width > 0) {
                // Only on the same line (if reactions wrap onto two lines and the button moves to the start of the next line, the previous reaction is at the end of the line above)
                val a = IntArray(2)
                val b = IntArray(2)
                lastReaction.getLocationOnScreen(a)
                v.getLocationOnScreen(b)
                val sameLine = abs((a[1] + lastReaction.height / 2f) - (b[1] - v.translationY + v.height / 2f)) < lastReaction.height
                if (sameLine) {
                    val g = screenX(v) - (screenX(lastReaction) + lastReaction.width)
                    if (abs(g - gap) > 1) {
                        vlp.marginStart = (vlp.marginStart + gap - g).coerceAtLeast(0)
                        v.layoutParams = vlp
                    }
                } else {
                    val base = baseMargin[v] ?: 0
                    if (vlp.marginStart != base) {
                        vlp.marginStart = base
                        v.layoutParams = vlp
                    }
                }
            }
            // Vertical centering: align with the reaction on the same line (the one right before). If reactions wrap, the first reaction is on the line above;
            // aligning to it moved the button up and got it hidden. Measure from the position before moving, and don't move if it differs by more than a line
            val ref = lastReaction ?: sib
            if ((ref == null || ref.height <= 0 || v.height <= 0) && !knownT.isNaN()) v.translationY = knownT
            if (ref != null && ref.height > 0 && v.height > 0) {
                val p = IntArray(2)
                ref.getLocationOnScreen(p)
                val refCenter = p[1] + ref.height / 2f
                v.getLocationOnScreen(p)
                val vCenterNoShift = p[1] - v.translationY + v.height / 2f
                val want = refCenter - vCenterNoShift
                val t = if (abs(want) < ref.height) want else 0f
                if (abs(v.translationY - t) > 1f) v.translationY = t
                if (!loose && t != 0f) knownT = t
            }
        }

        /**
         * Puts the icon and Aa where the current padding says.
         * ensure() also runs at the end of the button's own layout, and Android drops a re-layout requested at that moment.
         * The padding was then right but the icon and Aa stayed at their old spots (icon cut in half, Aa across both squares).
         */
        fun place(v: View) {
            val aa = wordButtons[v] as? TextView ?: return
            if (v !is android.widget.LinearLayout || aa.parent !== v) return
            val (width, size) = targetSize[v] ?: return
            if (abs(v.width - width) > 1 || abs(v.height - size) > 1) return
            var moved = false
            var x = v.paddingLeft
            for (i in 0 until v.childCount) {
                val c = v.getChildAt(i)
                if (c === aa || c.visibility == View.GONE || c.measuredWidth <= 0) continue
                val m = c.layoutParams as? android.view.ViewGroup.MarginLayoutParams
                val left = x + (m?.leftMargin ?: 0)
                if (c.width != c.measuredWidth || c.height != c.measuredHeight) {
                    val top = (v.height - c.measuredHeight) / 2
                    c.layout(left, top, left + c.measuredWidth, top + c.measuredHeight)
                    moved = true
                } else if (c.left != left) {
                    c.offsetLeftAndRight(left - c.left)
                    moved = true
                }
                x = left + c.measuredWidth + (m?.rightMargin ?: 0)
            }
            val left = width - size
            if (aa.measuredWidth != size || aa.measuredHeight != size) {
                val exact = View.MeasureSpec.makeMeasureSpec(size, View.MeasureSpec.EXACTLY)
                aa.measure(exact, exact)
            }
            if (aa.left != left || aa.top != 0 || aa.width != size || aa.height != size) {
                aa.layout(left, 0, left + size, size)
                moved = true
            }
            if (moved) {
                trace(v, "place: moved the icon and Aa to pad=${v.paddingLeft} aa=$left")
                v.invalidate()
            }
        }

        val tries = WeakHashMap<View, Int>()
        fun schedule(v: View) {
            if (scheduled[v] == true) return
            scheduled[v] = true
            v.post {
                scheduled.remove(v)
                try {
                    ensure(v)
                    place(v)
                } catch (e: Throwable) {
                    lastError = "button: $e"
                }
                if (v.alpha == 0f && collapsed[v] != true) {
                    // If the size still isn't right, request another measure and try a few more times
                    val n = (tries[v] ?: 0) + 1
                    tries[v] = n
                    if (n <= 6) {
                        trace(v, "retry $n: still hidden, now=${v.width}x${v.height} target=${targetSize[v]}")
                        // Size the button directly instead of waiting for the row to re-layout (forum post header rows never re-layout, so it stayed stretched)
                        val t = targetSize[v]
                        if (t != null && v.isAttachedToWindow && (v.width != t.first || v.height != t.second)) {
                            try {
                                v.measure(View.MeasureSpec.makeMeasureSpec(t.first, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(t.second, View.MeasureSpec.EXACTLY))
                                val top = v.top + (v.height - t.second) / 2
                                v.layout(v.left, top, v.left + t.first, top + t.second)
                                trace(v, "forced size: now=${v.width}x${v.height}")
                                ensure(v)
                            } catch (e: Throwable) {
                                trace(v, "forced size failed: $e")
                            }
                        }
                        v.requestLayout()
                        v.postDelayed({ schedule(v) }, 16L)
                    } else {
                        // If it never fits, show it anyway (Twin draws the background in its original shape by itself)
                        v.alpha = 1f
                        lastError = "button size did not apply (w=${v.width}, h=${v.height})"
                        note("$lastError [${bid(v)}]")
                        trace(v, "gave up after retries: now=${v.width}x${v.height} target=${targetSize[v]} ${lpStr(v.layoutParams)} parent=${(v.parent as? View)?.let { viewStr(it) }}")
                    }
                } else {
                    tries.remove(v)
                }
            }
        }

        val hooks = ArrayList<XC_MethodHook.Unhook>()

        // 1. When the reaction row is drawn, remember the first reaction and the "long press" function
        try {
            val flexbox = cl.loadClass(FLEXBOX)
            hooks.addAll(
                XposedBridge.hookAllMethods(
                    flexbox,
                    "setReactions",
                    object : XC_MethodHook() {
                        override fun afterHookedMethod(param: MethodHookParam) {
                            try {
                                val box = param.thisObject as? View ?: return
                                val list = param.args.firstOrNull { it is List<*> } as? List<*>
                                // Two Function1 parameters: tap, then long press
                                val types = (param.method as Method).parameterTypes
                                val fns = types.indices.filter { types[it].name == "kotlin.jvm.functions.Function1" }.mapNotNull { param.args[it] }
                                val first = list?.firstOrNull()
                                if (first == null || fns.size < 2) {
                                    rows.remove(box)
                                    return
                                }
                                rows[box] = Row(first, fns[1])
                                rowsSeen++
                            } catch (e: Throwable) {
                                lastError = "setReactions: $e"
                            }
                        }
                    },
                ),
            )
            rowHook = true
        } catch (e: Throwable) {
            lastError = "ShortcutsFlexbox: $e"
            log.e(lastError)
        }

        // 2. Watch touches going into the button directly to detect a long press
        if (addViewClass != null) {
            try {
                hooks.add(
                    XposedHelpers.findAndHookMethod(
                        // The button is a LinearLayout, so hook ViewGroup's method
                        android.view.ViewGroup::class.java,
                        "dispatchTouchEvent",
                        MotionEvent::class.java,
                        object : XC_MethodHook() {
                            override fun beforeHookedMethod(param: MethodHookParam) {
                                val v = param.thisObject as View
                                if (!addViewClass.isInstance(v)) return
                                val ev = param.args[0] as MotionEvent
                                val cur = press
                                when (ev.actionMasked) {
                                    MotionEvent.ACTION_DOWN -> {
                                        cur?.let { it.view.removeCallbacks(it.run) }
                                        // If the Aa cell was pressed, don't watch for a long press (Aa handles it itself)
                                        val aa = wordButtons[v]
                                        if (aa != null && aa.parent === v && ev.x >= aa.left && ev.x <= aa.right) {
                                            press = null
                                            return
                                        }
                                        touches++
                                        lateinit var p: Press
                                        val run = Runnable {
                                            if (press === p) {
                                                p.fired = true
                                                fire(v)
                                                // Clear the pressed state
                                                v.isPressed = false
                                            }
                                        }
                                        p = Press(v, ev.rawX, ev.rawY, run)
                                        press = p
                                        v.postDelayed(run, ViewConfiguration.getLongPressTimeout().toLong())
                                    }
                                    MotionEvent.ACTION_MOVE -> {
                                        if (cur == null || cur.view !== v || cur.fired) return
                                        val slop = ViewConfiguration.get(v.context).scaledTouchSlop
                                        if (abs(ev.rawX - cur.x) > slop || abs(ev.rawY - cur.y) > slop) {
                                            v.removeCallbacks(cur.run)
                                            press = null
                                        }
                                    }
                                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                                        if (cur == null || cur.view !== v) return
                                        v.removeCallbacks(cur.run)
                                        press = null
                                        if (cur.fired && ev.actionMasked == MotionEvent.ACTION_UP) {
                                            // After a long press, send a cancel instead of a release so the emoji picker doesn't open
                                            val cancel = MotionEvent.obtain(ev)
                                            cancel.action = MotionEvent.ACTION_CANCEL
                                            try {
                                                XposedBridge.invokeOriginalMethod(param.method, v, arrayOf<Any>(cancel))
                                            } catch (e: Throwable) {
                                            } finally {
                                                cancel.recycle()
                                            }
                                            param.result = true
                                        }
                                    }
                                }
                            }
                        },
                    ),
                )
                touchHook = true
            } catch (e: Throwable) {
                lastError = "touch: $e"
                log.e(lastError)
            }
        }
        // 3. Each time the add reaction button is laid out, size it and place the word button next to it
        if (addViewClass != null) {
            // Apply the previously measured values as soon as it attaches (before the first draw)
            try {
                hooks.add(
                    XposedHelpers.findAndHookMethod(
                        View::class.java,
                        "onAttachedToWindow",
                        object : XC_MethodHook() {
                            override fun afterHookedMethod(param: MethodHookParam) {
                                val v = param.thisObject as View
                                if (!addViewClass.isInstance(v)) return
                                trace(v, "attach: in ${parents(v)}")
                                try {
                                    ensure(v)
                                } catch (e: Throwable) {
                                    lastError = "attach: $e"
                                    trace(v, "attach error: $e")
                                }
                            }
                        },
                    ),
                )
            } catch (e: Throwable) {
                lastError = "attach hook: $e"
            }
            // Rows (forum post headers etc.) ignore size specs and stretch to the spare width, so make it measure at exactly our size
            try {
                hooks.add(
                    XposedHelpers.findAndHookMethod(
                        android.widget.LinearLayout::class.java,
                        "onMeasure",
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        object : XC_MethodHook() {
                            override fun beforeHookedMethod(param: MethodHookParam) {
                                val v = param.thisObject as View
                                if (!addViewClass.isInstance(v)) return
                                val inW = param.args[0] as Int
                                val inH = param.args[1] as Int
                                val t = targetSize[v]
                                if (t != null) {
                                    param.args[0] = View.MeasureSpec.makeMeasureSpec(t.first, View.MeasureSpec.EXACTLY)
                                    param.args[1] = View.MeasureSpec.makeMeasureSpec(t.second, View.MeasureSpec.EXACTLY)
                                }
                                param.setObjectExtra("in", "${specStr(inW)} x ${specStr(inH)}")
                            }

                            override fun afterHookedMethod(param: MethodHookParam) {
                                val v = param.thisObject as View
                                if (!addViewClass.isInstance(v)) return
                                trace(v, "measure: parent asked ${param.getObjectExtra("in")}, target=${targetSize[v]}, result=${v.measuredWidth}x${v.measuredHeight}")
                            }
                        },
                    ),
                )
            } catch (e: Throwable) {
                lastError = "measure hook: $e"
            }
            // Forum post header rows ignore even the measured size and give a large slot: use our size within the given slot (vertically centered)
            try {
                hooks.add(
                    XposedHelpers.findAndHookMethod(
                        View::class.java,
                        "layout",
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        object : XC_MethodHook() {
                            override fun beforeHookedMethod(param: MethodHookParam) {
                                val v = param.thisObject as View
                                if (!addViewClass.isInstance(v)) return
                                val l = param.args[0] as Int
                                val top = param.args[1] as Int
                                val r = param.args[2] as Int
                                val b = param.args[3] as Int
                                val t = targetSize[v]
                                if (t == null) {
                                    trace(v, "layout: given ${r - l}x${b - top} at ($l,$top), no target")
                                    return
                                }
                                if (r - l == t.first && b - top == t.second) {
                                    trace(v, "layout: given ${r - l}x${b - top} at ($l,$top), matches target")
                                    return
                                }
                                trace(v, "layout: given ${r - l}x${b - top} at ($l,$top), clamped to ${t.first}x${t.second}")
                                val nt = top + ((b - top) - t.second) / 2
                                param.args[1] = nt
                                param.args[2] = l + t.first
                                param.args[3] = nt + t.second
                            }
                        },
                    ),
                )
            } catch (e: Throwable) {
                lastError = "frame hook: $e"
            }
            try {
                hooks.add(
                    XposedHelpers.findAndHookMethod(
                        android.widget.LinearLayout::class.java,
                        "onLayout",
                        Boolean::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        Int::class.javaPrimitiveType,
                        object : XC_MethodHook() {
                            override fun afterHookedMethod(param: MethodHookParam) {
                                val v = param.thisObject as View
                                if (!addViewClass.isInstance(v)) return
                                // Fix it right away (calling for a re-measure during layout makes Android measure once more in the same frame)
                                try {
                                    ensure(v)
                                    place(v)
                                } catch (e: Throwable) {
                                    lastError = "layout: $e"
                                }
                                // Align the position once more after everything is drawn
                                schedule(v)
                            }
                        },
                    ),
                )
            } catch (e: Throwable) {
                lastError = "layout: $e"
            }
        }
        unhooks = hooks
        log.i("rowHook=$rowHook touchHook=$touchHook")

        /** Whether the add reaction button was just long-pressed (cleared once read) */
        registerNativeMethod("${manifest.id}.takeAddLongPress") {
            val ok = pendingAt != 0L && SystemClock.uptimeMillis() - pendingAt < pendingTtl()
            pendingAt = 0L
            ok
        }
        /** Counter value if the add reaction button was long-pressed just now (within 3 s), else 0 (not cleared) */
        registerNativeMethod("${manifest.id}.addPending") {
            if (pendingAt != 0L && SystemClock.uptimeMillis() - pendingAt < pendingTtl()) "$pendingSeq:$pendingKind" else ""
        }
        registerNativeMethod("${manifest.id}.setLook") { args ->
            fitSize = args.getOrNull(0) != false
            showWord = args.getOrNull(1) != false
            true
        }
        registerNativeMethod("${manifest.id}.setIgnoreMs") { args ->
            val ms = (args.getOrNull(0) as? Number)?.toLong() ?: return@registerNativeMethod false
            ignoreMs = ms.coerceIn(100L, 5000L)
            true
        }
        registerNativeMethod("${manifest.id}.ping") { "pong" }
        /** Detailed state of every known add reaction button (attached ones first) */
        registerNativeMethod("${manifest.id}.dump") {
            val sb = StringBuilder()
            val list = seenButtons.keys.toList().sortedByDescending { it.isAttachedToWindow }
            sb.append("buttons known: ${list.size}, attached: ${list.count { it.isAttachedToWindow }}\n")
            for ((n, v) in list.withIndex()) {
                if (n >= 16) {
                    sb.append("... ${list.size - n} more\n")
                    break
                }
                try {
                    sb.append("\n=== button ${n + 1} [${bid(v)}] ${if (v.isAttachedToWindow) "ON SCREEN" else "detached"} ${if (inChatRow(v)) "chat row" else "LOOSE (not chat row)"} ===\n")
                    sb.append("self: ${viewStr(v)}\n")
                    sb.append("  alpha=${v.alpha} ty=${v.translationY} pad=${v.paddingLeft},${v.paddingTop},${v.paddingRight},${v.paddingBottom} gravity=${(v as? android.widget.LinearLayout)?.gravity} bg=${v.background?.javaClass?.simpleName} target=${targetSize[v]} skipped=${skipped[v] == true} orig=${origLook[v]?.let { "${it.w}x${it.h}" }}\n")
                    (v as? android.view.ViewGroup)?.let { g -> for (i in 0 until g.childCount) sb.append("  child $i: ${viewStr(g.getChildAt(i))}\n") }
                    var p: Any? = v.parent
                    var d = 1
                    var self: View = v
                    while (p is View && d <= 5) {
                        sb.append("parent $d: ${viewStr(p)}\n")
                        if (d <= 2 && p is android.view.ViewGroup) {
                            for (i in 0 until minOf(p.childCount, 12)) {
                                val c = p.getChildAt(i)
                                sb.append("    ${if (c === self) "*" else " "}[$i] ${viewStr(c)}\n")
                            }
                        }
                        self = p
                        p = p.parent
                        d++
                    }
                    sb.append("trace:\n")
                    traces[v]?.let { q -> synchronized(q) { for (line in q) sb.append("  $line\n") } }
                } catch (e: Throwable) {
                    sb.append("dump error: $e\n")
                }
            }
            sb.toString()
        }
        registerNativeMethod("${manifest.id}.status") {
            mapOf(
                "rowHook" to rowHook,
                "touchHook" to touchHook,
                "rows" to rowsSeen,
                "touches" to touches,
                "fires" to fires,
                "buttons" to buttonsMade,
                "error" to lastError,
                "knownSize" to knownSize,
                "knownGap" to knownGap,
                "knownIconW" to knownIconW,
                "knownT" to (if (knownT.isNaN()) "none" else knownT.toString()),
                "ignoreMs" to ignoreMs,
                "fitSize" to fitSize,
                "showWord" to showWord,
                "pendingSeq" to pendingSeq,
                "pendingKind" to pendingKind,
                "pendingAgeMs" to (if (pendingAt == 0L) -1L else SystemClock.uptimeMillis() - pendingAt),
                "addView" to (addViewClass?.name ?: "missing"),
                "reactionView" to (reactionViewClass?.name ?: "missing"),
                "longPressTimeout" to ViewConfiguration.getLongPressTimeout(),
                "density" to android.content.res.Resources.getSystem().displayMetrics.density,
                "liveButtons" to wordButtons.size,
                "log" to nlog.joinToString("\n"),
            )
        }
    }

    stop {
        for (u in unhooks) try {
            u.unhook()
        } catch (e: Throwable) {
        }
        unhooks = emptyList()
    }
}
