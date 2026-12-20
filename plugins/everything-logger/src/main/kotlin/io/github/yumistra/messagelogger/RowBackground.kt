@file:Suppress("PLATFORM_CLASS_MAPPED_TO_KOTLIN")

package io.github.yumistra.messagelogger

import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.Drawable
import android.text.Spanned
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import java.lang.ref.WeakReference
import java.util.WeakHashMap

/**
 * Lays a mention-style background behind edit history lines.
 * Message text lives in a small list inside the message (MessageAccessoriesView),
 * so the background is drawn on the view right below the outermost list (the chat list) = the whole message row.
 * Like Discord's mention highlight: from the row's left edge to its right edge, with a bar at the far left (message_gutter_width).
 */
internal object RowBackground {
    @Volatile
    var listClass: Class<*>? = null

    private val listening = WeakHashMap<View, Boolean>()
    private val waiting = WeakHashMap<View, Boolean>()

    /** We're deliberately restoring the background */
    @Volatile
    var removing = false

    /** Text views of rows that got our background (to remove it when reused for another message) */
    private val owners = WeakHashMap<TextView, Boolean>()

    /**
     * incoming: the text about to be set (called right before setting it, so tv.text is still the old text).
     * Most messages have neither edit history nor our background: those rows create no work
     */
    fun update(view: View?, incoming: CharSequence? = null) {
        val tv = view as? TextView ?: return
        if (!hasMark(incoming) && markOf(tv) == null && owners[tv] == null) return
        val r = object : Runnable {
            override fun run() {
                try {
                    apply(tv)
                } catch (t: Throwable) {
                    Diag.error = t.toString()
                }
            }
        }
        tv.post(r)
    }

    private fun apply(tv: TextView) {
        val has = markOf(tv) != null
        val row = rowOf(tv)
        if (row == null) {
            if (has) {
                // Not attached to the list yet (when opening a channel or jumping to a message). Redo at the moment it attaches
                if (waiting[tv] == null) {
                    waiting[tv] = true
                    tv.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
                        override fun onViewAttachedToWindow(v: View) {
                            v.removeOnAttachStateChangeListener(this)
                            waiting.remove(v)
                            update(v)
                        }

                        override fun onViewDetachedFromWindow(v: View) {}
                    })
                }
            }
            return
        }
        val cur = row.background
        if (has) owners[tv] = true else owners.remove(tv)
        if (has) {
            if (cur is HistoryDrawable) {
                cur.owner = WeakReference(tv)
                cur.invalidateSelf()
            } else {
                row.background = HistoryDrawable(cur, WeakReference(tv), row)
            }
            row.invalidate()
            if (listening[tv] == null) {
                listening[tv] = true
                tv.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
                    override fun onLayoutChange(v: View, l: Int, t: Int, r: Int, b: Int, ol: Int, ot: Int, or: Int, ob: Int) {
                        val bg = rowOf(v)?.background
                        if (bg is HistoryDrawable) bg.invalidateSelf()
                    }
                })
            }
        } else if (cur is HistoryDrawable && cur.owner.get() === tv) {
            removing = true
            try {
                row.background = cur.prev
            } finally {
                removing = false
            }
        }
    }

    /** The view right below the outermost list (RecyclerView) = one message row in chat */
    fun rowOf(v: View): View? {
        val c = listClass
        var child: View = v
        var p = v.parent
        var n = 0
        var found: View? = null
        while (p is ViewGroup && n++ < 40) {
            if (if (c != null) c.isInstance(p) else (p.javaClass.name as java.lang.String).indexOf("RecyclerView") >= 0) found = child
            child = p
            p = p.parent
        }
        return found
    }

    private fun hasMark(t: CharSequence?): Boolean {
        val sp = t as? Spanned ?: return false
        val marks = sp.getSpans(0, sp.length, HistoryMark::class.java)
        return marks != null && marks.size > 0
    }

    fun markOf(tv: TextView): HistoryMark? {
        val t = tv.text as? Spanned ?: return null
        val marks = t.getSpans(0, t.length, HistoryMark::class.java)
        return if (marks != null && marks.size > 0) marks[0] else null
    }
}

internal class HistoryDrawable(prev: Drawable?, var owner: WeakReference<TextView>, row: View) : Drawable(), Drawable.Callback {
    /** The original background (or one Discord set later). We draw on top of it */
    var prev: Drawable? = null
        set(v) {
            field?.callback = null
            field = v
            v?.callback = this
            invalidateSelf()
        }

    init {
        this.prev = prev
    }

    // Redraw along with the original background when it animates (highlight flash etc.)
    override fun invalidateDrawable(who: Drawable) = invalidateSelf()
    override fun scheduleDrawable(who: Drawable, what: Runnable, `when`: Long) = scheduleSelf(what, `when`)
    override fun unscheduleDrawable(who: Drawable, what: Runnable) = unscheduleSelf(what)

    private val row = WeakReference(row)
    private val paint = Paint()
    private var gutter = -1

    override fun draw(canvas: Canvas) {
        val p = prev
        if (p != null) {
            p.bounds = bounds
            p.draw(canvas)
        }
        val tv = owner.get() ?: return
        val r = row.get() ?: return
        val mark = RowBackground.markOf(tv) ?: return
        val layout = tv.layout ?: return
        val t = tv.text as? Spanned ?: return
        val s = t.getSpanStart(mark)
        val e = t.getSpanEnd(mark)
        if (s < 0 || e <= s) return
        // Where the text view sits within the row
        var y = 0f
        var v: View = tv
        var n = 0
        while (v !== r && n++ < 40) {
            y += v.top + v.translationY - (if (v !== tv) v.scrollY else 0)
            val parent = v.parent as? View ?: return
            v = parent
        }
        y += tv.totalPaddingTop - tv.scrollY
        val firstLine = layout.getLineForOffset(s)
        // If the edit history starts at the top of the text, also fill above it (avatar/name line included) from the top of the row, like a mention
        val top = if (firstLine == 0) bounds.top.toFloat() else y + layout.getLineTop(firstLine)
        val bottom = y + layout.getLineBottom(layout.getLineForOffset(Math.max(s, e - 1)))
        if (gutter < 0) {
            gutter = try {
                val res = tv.resources
                val id = res.getIdentifier("message_gutter_width", "dimen", tv.context.packageName)
                if (id != 0) res.getDimensionPixelSize(id) else Math.round(res.displayMetrics.density * 2f)
            } catch (_: Throwable) {
                4
            }
        }
        val left = bounds.left.toFloat()
        paint.style = Paint.Style.FILL
        paint.color = mark.bg
        canvas.drawRect(left, top, bounds.right.toFloat(), bottom, paint)
        paint.color = mark.bar
        canvas.drawRect(left, top, left + gutter, bottom, paint)
    }

    override fun getPadding(padding: Rect): Boolean = prev?.getPadding(padding) ?: false
    override fun setAlpha(alpha: Int) {}
    override fun setColorFilter(colorFilter: ColorFilter?) {}
    @Deprecated("") override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}

/**
 * Before View.setBackgroundDrawable: when Discord sets another background on a row with ours (e.g. the flash when jumping to a message),
 * don't remove ours; put that background inside ours and draw both (so it doesn't flicker)
 */
internal object OnSetBackground : de.robv.android.xposed.XC_MethodHook() {
    override fun beforeHookedMethod(param: MethodHookParam) {
        val v = param.thisObject as? View ?: return
        val cur = v.background as? HistoryDrawable ?: return
        val next = param.args[0] as? Drawable
        if (next is HistoryDrawable) return
        if (RowBackground.removing) return
        cur.prev = next
        param.result = null
    }
}
