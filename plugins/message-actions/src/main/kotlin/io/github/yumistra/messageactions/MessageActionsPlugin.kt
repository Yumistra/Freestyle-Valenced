@file:JvmName("MessageActionsPlugin")

package io.github.yumistra.messageactions

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.AssetManager
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.animation.LinearInterpolator
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedHelpers
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeAsyncMethod
import app.valenced.xposed.api.registerNativeMethod
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.lang.reflect.Method
import java.util.WeakHashMap
import kotlin.coroutines.resume
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Native part of Message Actions: inserts a row of Discord buttons right below a message.
 *
 * The chat list (ChatListView, RecyclerView) is native, so JS only knows "which message".
 * We remember the row the finger touched, and when JS calls showActions we
 *  - make space under that row and push the messages below (RecyclerView decoration insets = getItemDecorInsetsForChild)
 *  - draw Discord buttons there (same size, font, color and press animation as Discord) (RecyclerView overlay)
 *  - return the id of the pressed button.
 * Discord minifies internal names (androidx included) depending on the version, so we find things by shape (Recycler)
 * or hook Android framework methods (onInterceptTouchEvent/onTouchEvent) instead of names.
 */

private const val ACCESSORIES_VIEW = "com.discord.chat.presentation.message.MessageAccessoriesView"
private const val FONT_MANAGER = "com.facebook.react.common.assets.ReactFontManager"
/** Rows touched longer ago than this aren't used */
private const val TOUCH_TTL = 10000L
/** Pencil icon shown when swiping a message sideways (SwipeHelper builds editIcon from this resource) */
private const val SWIPE_EDIT_ICON = "ic_swipe_edit"
private const val SWIPE_REPLY_ICON = "ic_swipe_reply"
/** Icon shown while swiping when switched to buttons (Discord's ⋯ icon) */
private const val BUTTONS_ICON = "design_components_icon_native_redesign_generated_images_morehorizontalicon"

// Discord button (design/components/Button/native/ButtonConstants: sm)
private const val BUTTON_HEIGHT = 32f
private const val BUTTON_PADDING_H = 12f
private const val BUTTON_ICON = 16f
private const val BUTTON_ICON_GAP = 6f
private const val BUTTON_BORDER = 1f
/** How much it shrinks when pressed (default scaleAmountInPx of PressableScale) */
private const val PRESS_SHRINK_PX = 8f
private const val BUTTON_GAP = 8f
private const val ROW_TOP = 4f
private const val ROW_BOTTOM = 8f

/** Discord springs (design/animation/reanimated/spring/springPresets) */
private class Spring(val mass: Double, val stiffness: Double, val damping: Double, val clamp: Boolean) {
    private val w0 = sqrt(stiffness / mass)
    private val zeta = damping / (2 * sqrt(stiffness * mass))

    /** Position going from 0 to 1 */
    fun at(t: Double): Double {
        val x = if (zeta < 1) {
            val wd = w0 * sqrt(1 - zeta * zeta)
            1 - exp(-zeta * w0 * t) * (cos(wd * t) + zeta * w0 / wd * sin(wd * t))
        } else {
            1 - exp(-w0 * t) * (1 + w0 * t)
        }
        return if (clamp) min(1.0, x) else x
    }

    /** Until almost stopped (ms) */
    val settleMs: Long = ((ln(1000.0) / (min(zeta, 1.0) * w0)) * 1000).toLong().coerceIn(120L, 1500L)
}

private val SPRING_STANDARD = Spring(0.35, 250.0, 13.0, true)
private val ON_PRESS_SPRING = Spring(1.0, 300.0, 27.0, true)

private fun animateSpring(spring: Spring, onUpdate: (Float) -> Unit, onEnd: () -> Unit = {}): ValueAnimator {
    val a = ValueAnimator.ofFloat(0f, 1f)
    a.duration = spring.settleMs
    a.interpolator = LinearInterpolator()
    var ended = false
    a.addUpdateListener {
        val t = it.animatedFraction * spring.settleMs / 1000.0
        onUpdate(if (it.animatedFraction >= 1f) 1f else spring.at(t).toFloat())
        if (it.animatedFraction >= 1f && !ended) {
            ended = true
            onEnd()
        }
    }
    a.start()
    return a
}

private fun color(value: String?, fallback: Int): Int = try {
    if (value.isNullOrEmpty()) fallback else Color.parseColor(value)
} catch (e: Throwable) {
    fallback
}

private fun mix(a: Int, b: Int, t: Float): Int {
    fun ch(s: Int) = (((a shr s) and 0xff) + (((b shr s) and 0xff) - ((a shr s) and 0xff)) * t).roundToInt().coerceIn(0, 255)
    return (ch(24) shl 24) or (ch(16) shl 16) or (ch(8) shl 8) or ch(0)
}

/** The row under the finger */
private fun childUnder(parent: ViewGroup, x: Float, y: Float): View? {
    for (i in parent.childCount - 1 downTo 0) {
        val c = parent.getChildAt(i)
        val left = c.left + c.translationX
        val top = c.top + c.translationY
        if (x >= left && x <= left + c.width && y >= top && y <= top + c.height) return c
    }
    return null
}

private class Colors(val bg: Int, val bgActive: Int, val border: Int, val borderActive: Int, val fg: Int) {
    companion object {
        fun from(o: JSONObject?, fallbackBg: Int) = Colors(
            color(o?.optString("bg"), fallbackBg),
            color(o?.optString("bgActive"), color(o?.optString("bg"), fallbackBg)),
            color(o?.optString("border"), Color.TRANSPARENT),
            color(o?.optString("borderActive"), color(o?.optString("border"), Color.TRANSPARENT)),
            color(o?.optString("fg"), Color.WHITE),
        )
    }
}

/** RecyclerView-side work (on top of the Recycler found by shape) */
private class Rv(private val r: Recycler) {
    private val invalidateDecor: Method? = try {
        r.rv.getMethod("invalidateItemDecorations")
    } catch (e: Throwable) {
        null
    }

    /** Item id (the adapter uses stable ids; otherwise by position) */
    fun idOf(list: View, child: View): Long? {
        val pos = r.adapterPosition(list, child) ?: byName(list, child) ?: return null
        if (pos < 0) return null
        val id = r.itemId(list, child) ?: named(list, "getChildItemId", child) as? Long ?: -1L
        return if (id == -1L) -1000L - pos else id
    }

    /** When not found by shape: RecyclerView public methods, if the names survive */
    private val namedCache = HashMap<String, Method?>()
    private fun named(list: View, name: String, child: View): Any? = try {
        val m = namedCache.getOrPut(name) {
            try {
                r.rv.getMethod(name, View::class.java)
            } catch (e: Throwable) {
                null
            }
        }
        m?.invoke(list, child)
    } catch (e: Throwable) {
        null
    }

    private fun byName(list: View, child: View): Int? = named(list, "getChildAdapterPosition", child) as? Int

    /** 0 = stopped */
    fun scrollState(list: View): Int = r.scrollState(list)

    /**
     * Re-measures the insets and lays out again right away.
     * Inside an RN screen requestLayout doesn't propagate up (ReactViewGroup blocks it), so measure/layout must be called directly
     * (Discord does the same with measureAndLayout when changing lists).
     * Decoration insets always go through getItemDecorInsetsForChild, so invalidateItemDecorations isn't needed
     */
    fun relayout(list: View) {
        try {
            invalidateDecor?.invoke(list)
        } catch (e: Throwable) {
        }
        if (list.width <= 0 || list.height <= 0) return
        try {
            list.measure(
                View.MeasureSpec.makeMeasureSpec(list.width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(list.height, View.MeasureSpec.EXACTLY),
            )
            list.layout(list.left, list.top, list.right, list.bottom)
        } catch (e: Throwable) {
        }
    }
}

/** A single Discord button */
private class ButtonView(
    ctx: Context,
    val id: String,
    var label: String,
    var colors: Colors,
    val confirmLabel: String,
    val confirmColors: Colors?,
    icon: String,
    typeface: Typeface?,
    textSizeSp: Float,
    radius: Float,
    dp: (Float) -> Int,
) : LinearLayout(ctx) {
    val text = TextView(ctx)
    val image = ImageView(ctx)
    private val bg = GradientDrawable()
    private val border = dp(BUTTON_BORDER)
    private var pressAmount = 0f
    private var colorAmount = 0f
    private var from: Colors = colors
    private var pressAnim: ValueAnimator? = null
    private var colorAnim: ValueAnimator? = null
    var armed = confirmLabel.isEmpty()

    init {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(BUTTON_PADDING_H), 0, dp(BUTTON_PADDING_H), 0)
        bg.cornerRadius = radius
        background = bg

        val iconId = if (icon.isEmpty()) 0 else ctx.resources.getIdentifier(icon, "drawable", ctx.packageName)
        if (iconId != 0) {
            try {
                image.setImageDrawable(ctx.getDrawable(iconId)?.mutate())
                val lp = LayoutParams(dp(BUTTON_ICON), dp(BUTTON_ICON))
                lp.marginEnd = dp(BUTTON_ICON_GAP)
                addView(image, lp)
            } catch (e: Throwable) {
            }
        }

        text.text = label
        text.setTextSize(TypedValue.COMPLEX_UNIT_SP, textSizeSp)
        if (typeface != null) text.typeface = typeface else text.paint.isFakeBoldText = true
        text.includeFontPadding = false
        text.isSingleLine = true
        text.ellipsize = TextUtils.TruncateAt.END
        addView(text, LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        applyColors()
    }

    private fun applyColors() {
        val c = colors
        val f = from
        val t = colorAmount
        val bgc = mix(mix(f.bg, c.bg, t), mix(f.bgActive, c.bgActive, t), pressAmount)
        val bc = mix(mix(f.border, c.border, t), mix(f.borderActive, c.borderActive, t), pressAmount)
        val fg = mix(f.fg, c.fg, t)
        bg.setColor(bgc)
        bg.setStroke(border, bc)
        text.setTextColor(fg)
        image.setColorFilter(fg)
    }

    private fun applyScale() {
        val w = width.toFloat()
        val s = if (w > 0) 1f - (PRESS_SHRINK_PX / w) * pressAmount else 1f
        scaleX = s
        scaleY = s
    }

    /** Press/release (shrinks and darkens with Discord's ON_PRESS_SPRING) */
    fun press(down: Boolean) {
        pressAnim?.cancel()
        val start = pressAmount
        val target = if (down) 1f else 0f
        if (start == target) return
        pressAnim = animateSpring(ON_PRESS_SPRING, {
            pressAmount = start + (target - start) * it
            applyColors()
            applyScale()
        })
    }

    /** Into the confirm state (text and color change) */
    fun arm() {
        armed = true
        if (confirmLabel.isNotEmpty()) {
            text.text = confirmLabel
            label = confirmLabel
        }
        val next = confirmColors ?: return
        from = colors
        colors = next
        colorAmount = 0f
        colorAnim?.cancel()
        colorAnim = animateSpring(SPRING_STANDARD, {
            colorAmount = it
            applyColors()
        })
    }
}

/** A button row under a message (only one at a time) */
private class Bar(
    val list: ViewGroup,
    val rv: Rv,
    val itemId: Long,
    row: View,
    opts: JSONObject,
    typeface: Typeface?,
    val onResult: (String) -> Unit,
    val onClosed: (Bar) -> Unit,
) {
    private val ctx = list.context
    private val dm = ctx.resources.displayMetrics
    fun dp(v: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, dm).roundToInt()

    private val container = LinearLayout(ctx)
    private val buttons = ArrayList<ButtonView>()
    private val fullHeight = dp(ROW_TOP + BUTTON_HEIGHT + ROW_BOTTOM)
    /** Height of the currently inserted space (px) */
    var height = 0
        private set
    private var progress = 0f
    private var anim: ValueAnimator? = null
    /** Where this message was without the button row (kept aligned there while expanding/collapsing) */
    private var originTop = Int.MIN_VALUE
    /** Position aligned on the last frame (to tell whether the user scrolled in between) */
    private var lastTarget = Int.MIN_VALUE
    private var startListHeight = 0
    private var compensating = false
    private var closing = false
    private var delivered = false
    private var cleaned = false
    private val inset: Int
    private var pressed: ButtonView? = null
    private var downX = 0f
    private var downY = 0f
    private val slop = ViewConfiguration.get(ctx).scaledTouchSlop
    private val clip = Rect()
    /** Takes the touch instead of the list until the finger that pressed a button lifts or cancels */
    private var capturing = false
    private val preDraw = ViewTreeObserver.OnPreDrawListener {
        update()
        true
    }
    private val detach = object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {}
        override fun onViewDetachedFromWindow(v: View) = finishNow()
    }

    init {
        container.orientation = LinearLayout.HORIZONTAL
        container.gravity = Gravity.CENTER_VERTICAL
        val font = opts.optJSONObject("font")
        val size = font?.optDouble("size", 14.0)?.toFloat() ?: 14f
        val radius = opts.optDouble("radius", 8.0).toFloat().let { TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, it, dm) }
        val arr = opts.optJSONArray("buttons")
        for (i in 0 until (arr?.length() ?: 0)) {
            val b = arr!!.optJSONObject(i) ?: continue
            val confirm = b.optJSONObject("confirm")
            val v = ButtonView(
                ctx,
                b.optString("id"),
                b.optString("label", b.optString("id")),
                Colors.from(b.optJSONObject("colors"), Color.parseColor("#4e5058")),
                confirm?.optString("label") ?: "",
                confirm?.optJSONObject("colors")?.let { Colors.from(it, Color.parseColor("#da373c")) },
                b.optString("icon"),
                typeface,
                size,
                radius,
                ::dp,
            )
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(BUTTON_HEIGHT))
            if (buttons.isNotEmpty()) lp.marginStart = dp(BUTTON_GAP)
            container.addView(v, lp)
            buttons.add(v)
        }
        inset = contentInset(row) ?: dp(opts.optDouble("inset", 68.0).toFloat())
        measureContainer()
        container.alpha = 0f
        container.pivotX = 0f
        container.pivotY = 0f
        list.overlay.add(container)

        list.viewTreeObserver.addOnPreDrawListener(preDraw)
        list.addOnAttachStateChangeListener(detach)
        animateTo(1f)
    }

    /** x where the message text starts (right of the avatar) */
    private fun contentInset(row: View): Int? {
        try {
            val cls = row.javaClass.classLoader?.loadClass(ACCESSORIES_VIEW) ?: return null
            val found = find(row, cls) ?: return null
            val r = Rect(0, 0, 0, 0)
            (row as? ViewGroup)?.offsetDescendantRectToMyCoords(found, r) ?: return null
            var x = r.left + found.paddingLeft
            if (found is ViewGroup && found.childCount > 0) {
                var m = Int.MAX_VALUE
                for (i in 0 until found.childCount) m = min(m, found.getChildAt(i).left)
                if (m != Int.MAX_VALUE) x = r.left + m
            }
            return if (x > 0 && x < row.width / 2) x else null
        } catch (e: Throwable) {
            return null
        }
    }

    private fun find(v: View, cls: Class<*>): View? {
        if (cls.isInstance(v)) return v
        if (v is ViewGroup) for (i in 0 until v.childCount) find(v.getChildAt(i), cls)?.let { return it }
        return null
    }

    private fun measureContainer() {
        container.measure(
            View.MeasureSpec.makeMeasureSpec(max(0, list.width - inset - dp(8f)), View.MeasureSpec.AT_MOST),
            View.MeasureSpec.makeMeasureSpec(dp(BUTTON_HEIGHT), View.MeasureSpec.EXACTLY),
        )
        container.layout(0, 0, container.measuredWidth, container.measuredHeight)
    }

    fun matches(child: View) = rv.idOf(list, child) == itemId

    private fun findRow(): View? {
        for (i in 0 until list.childCount) {
            val c = list.getChildAt(i)
            if (matches(c)) return c
        }
        return null
    }

    /** Expand (1) / collapse (0). Discord's default spring */
    private fun animateTo(target: Float, onEnd: () -> Unit = {}) {
        anim?.cancel()
        val start = progress
        val row = findRow()
        if (row != null) {
            // On first expand, or if scrolled while expanded, use the current position as the reference
            if (originTop == Int.MIN_VALUE || row.top != lastTarget) originTop = row.top
            compensating = true
        } else {
            compensating = false
        }
        startListHeight = list.height
        anim = animateSpring(SPRING_STANDARD, {
            progress = start + (target - start) * it
            val h = (fullHeight * progress).roundToInt()
            if (h != height) {
                height = h
                rv.relayout(list)
                keepRow()
            }
            container.alpha = progress
            val s = 0.96f + 0.04f * progress
            container.scaleX = s
            container.scaleY = s
            list.invalidate()
        }, {
            compensating = false
            onEnd()
        })
    }

    /**
     * Keeps this message in place and only pushes/pulls the messages below (grows upward when it reaches the bottom of the screen).
     * Stops if the user scrolls or the list size changes (keyboard)
     */
    private fun keepRow() {
        if (!compensating || originTop == Int.MIN_VALUE) return
        if (rv.scrollState(list) != 0 || list.height != startListHeight) {
            compensating = false
            return
        }
        val row = findRow() ?: return
        val bottomLimit = list.height - list.paddingBottom - row.height - height
        val want = min(originTop, max(bottomLimit, list.paddingTop - row.height))
        val dy = row.top - want
        if (dy != 0) list.scrollBy(0, dy)
        lastTarget = findRow()?.top ?: want
    }

    /** Every frame (right before drawing): align the button row */
    private fun update() {
        val row = findRow()
        if (row == null) {
            container.visibility = View.INVISIBLE
            return
        }
        container.visibility = View.VISIBLE
        val x = (row.left + inset).toFloat()
        val y = (row.bottom + dp(ROW_TOP)).toFloat()
        if (container.translationX != x) container.translationX = x
        if (container.translationY != y) container.translationY = y
        // Only visible within its space (so it doesn't overlap the message below)
        val visible = max(0, height - dp(ROW_TOP))
        clip.set(-dp(8f), -dp(4f), container.width + dp(8f), min(container.height + dp(4f), visible))
        container.clipBounds = clip
    }

    private fun buttonAt(x: Float, y: Float): ButtonView? {
        if (container.visibility != View.VISIBLE || progress < 0.5f) return null
        val cx = x - container.translationX
        val cy = y - container.translationY
        for (b in buttons) {
            if (cx >= b.left && cx <= b.right && cy >= b.top - dp(6f) && cy <= b.bottom + dp(6f)) return b
        }
        return null
    }

    /** Before the list's onInterceptTouchEvent. true means we take it instead of the list */
    fun intercept(e: MotionEvent): Boolean {
        if (e.actionMasked != MotionEvent.ACTION_DOWN) return capturing
        capturing = false
        if (closing) return false
        val b = buttonAt(e.x, e.y)
        if (b == null) {
            // Tapping elsewhere closes it (the tap itself still goes through)
            close("")
            return false
        }
        pressed = b
        downX = e.x
        downY = e.y
        b.press(true)
        capturing = true
        return true
    }

    /** Before the list's onTouchEvent. true means it isn't passed to the list */
    fun touch(e: MotionEvent): Boolean {
        if (!capturing) return false
        if (e.actionMasked == MotionEvent.ACTION_UP || e.actionMasked == MotionEvent.ACTION_CANCEL) capturing = false
        onTouch(e)
        return true
    }

    private fun onTouch(e: MotionEvent) {
        val b = pressed ?: return
        when (e.actionMasked) {
            MotionEvent.ACTION_MOVE -> if (abs(e.x - downX) > slop * 2 || abs(e.y - downY) > slop * 2) {
                b.press(false)
                pressed = null
            }
            MotionEvent.ACTION_UP -> {
                b.press(false)
                pressed = null
                if (buttonAt(e.x, e.y) === b) click(b)
            }
            MotionEvent.ACTION_CANCEL -> {
                b.press(false)
                pressed = null
            }
        }
    }

    private fun click(b: ButtonView) {
        try {
            list.performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
        } catch (e: Throwable) {
        }
        if (!b.armed) {
            b.arm()
            list.post { measureContainer() }
            return
        }
        close(b.id)
    }

    private fun deliver(result: String) {
        if (delivered) return
        delivered = true
        onResult(result)
    }

    fun close(result: String) {
        deliver(result)
        if (closing) return
        closing = true
        pressed = null
        animateTo(0f) { cleanup() }
    }

    fun finishNow() {
        deliver("")
        anim?.cancel()
        cleanup()
    }

    private fun cleanup() {
        if (cleaned) return
        cleaned = true
        closing = true
        height = 0
        try {
            list.overlay.remove(container)
        } catch (e: Throwable) {
        }
        capturing = false
        try {
            list.viewTreeObserver.removeOnPreDrawListener(preDraw)
        } catch (e: Throwable) {
        }
        list.removeOnAttachStateChangeListener(detach)
        rv.relayout(list)
        keepRow()
        compensating = false
        onClosed(this)
    }
}

private class Touched(val list: WeakReference<ViewGroup>, val row: WeakReference<View>, val at: Long)

/**
 * The SwipeHelper that draws the swipe icon. Even if its names (SwipeHelper, editIcon, drawContextArea) are minified,
 * we follow chat list → ItemTouchHelper (in the decoration list) → callback and recognize it by field shape (two or more Drawables + a Context).
 * The pencil icon field is the one with the same image as the ic_swipe_edit resource.
 */
private class SwipeIcon(val cls: Class<*>, val field: java.lang.reflect.Field, val context: java.lang.reflect.Field?)

private fun allFields(c: Class<*>): List<java.lang.reflect.Field> {
    val out = ArrayList<java.lang.reflect.Field>()
    var k: Class<*>? = c
    while (k != null && k != Any::class.java && k != View::class.java && k != ViewGroup::class.java) {
        for (f in k.declaredFields) if (!java.lang.reflect.Modifier.isStatic(f.modifiers)) out.add(f)
        k = k.superclass
    }
    return out
}

private fun looksLikeSwipeHelper(c: Class<*>): Boolean {
    val fs = c.declaredFields.filter { !java.lang.reflect.Modifier.isStatic(it.modifiers) }
    return fs.count { it.type == android.graphics.drawable.Drawable::class.java } >= 2 && fs.any { it.type == Context::class.java }
}

private fun findSwipeIcon(list: ViewGroup, rvClass: Class<*>): Pair<Any, SwipeIcon>? {
    val seen = java.util.IdentityHashMap<Any, Boolean>()
    // Objects inside ArrayList fields of the list (decoration and touch listener lists) → their fields
    for (f in allFields(rvClass)) {
        if (!java.util.List::class.java.isAssignableFrom(f.type)) continue
        val items = try {
            f.isAccessible = true
            (f.get(list) as? List<*>)?.toList()
        } catch (e: Throwable) {
            null
        } ?: continue
        for (item in items) {
            if (item == null || seen.put(item, true) != null) continue
            for (g in allFields(item.javaClass)) {
                if (g.type.isPrimitive || g.type == String::class.java) continue
                val v = try {
                    g.isAccessible = true
                    g.get(item)
                } catch (e: Throwable) {
                    null
                } ?: continue
                if (v is View || !looksLikeSwipeHelper(v.javaClass)) continue
                val icon = pickEditIcon(list.context, v) ?: continue
                return v to icon
            }
        }
    }
    return null
}

private fun pickEditIcon(ctx: Context, helper: Any): SwipeIcon? {
    val c = helper.javaClass
    val drawables = c.declaredFields.filter { !java.lang.reflect.Modifier.isStatic(it.modifiers) && it.type == android.graphics.drawable.Drawable::class.java }
    drawables.forEach { it.isAccessible = true }
    val contextField = c.declaredFields.firstOrNull { !java.lang.reflect.Modifier.isStatic(it.modifiers) && it.type == Context::class.java }?.apply { isAccessible = true }
    // Use names directly if they survive
    drawables.firstOrNull { it.name == "editIcon" }?.let { return SwipeIcon(c, it, contextField) }
    // Even the same resource can have a different ConstantState depending on theme/cache, so compare by the rendered shape (alpha)
    val res = (contextField?.get(helper) as? Context ?: ctx)
    fun load(name: String): android.graphics.drawable.Drawable? {
        val id = res.resources.getIdentifier(name, "drawable", res.packageName)
        if (id == 0) return null
        return try {
            res.getDrawable(id)
        } catch (e: Throwable) {
            null
        }
    }
    fun valueOf(f: java.lang.reflect.Field) = f.get(helper) as? android.graphics.drawable.Drawable
    val edit = load(SWIPE_EDIT_ICON)
    if (edit != null) {
        drawables.firstOrNull { f -> valueOf(f)?.let { sameShape(it, edit) } == true }?.let { return SwipeIcon(c, it, contextField) }
    }
    // The remaining one that isn't the reply icon
    val reply = load(SWIPE_REPLY_ICON)
    if (reply != null && drawables.size == 2) {
        val others = drawables.filter { f -> valueOf(f)?.let { sameShape(it, reply) } != true }
        if (others.size == 1) return SwipeIcon(c, others[0], contextField)
    }
    return null
}

/** Whether two drawables have the same shape (drawn small and compared by alpha only; color/tint ignored) */
private fun sameShape(a: android.graphics.drawable.Drawable, b: android.graphics.drawable.Drawable): Boolean {
    fun render(d: android.graphics.drawable.Drawable): android.graphics.Bitmap? {
        // Use a copy so the original drawable's bounds aren't touched
        val copy = d.constantState?.newDrawable()?.mutate() ?: return null
        val bmp = android.graphics.Bitmap.createBitmap(32, 32, android.graphics.Bitmap.Config.ALPHA_8)
        copy.setBounds(0, 0, 32, 32)
        copy.draw(android.graphics.Canvas(bmp))
        return bmp
    }
    return try {
        val x = render(a) ?: return false
        val y = render(b) ?: return false
        val same = x.sameAs(y)
        x.recycle()
        y.recycle()
        same
    } catch (e: Throwable) {
        false
    }
}

@Suppress("UNUSED")
val messageActionsPlugin = plugin {
    var unhooks = emptyList<XC_MethodHook.Unhook>()
    val originalIcons = WeakHashMap<Any, android.graphics.drawable.Drawable>()
    var swipeIcon: SwipeIcon? = null

    start {
        var touched: Touched? = null
        var active: Bar? = null
        /** Rows with added space: [last bottom set, amount added] */
        val added = WeakHashMap<View, IntArray>()

        val cl = classLoader
        // Internal names may change between Discord versions. If not found, return the reason as "err:…" so JS can copy it into the error log
        var recyclerError = ""
        val recycler = try {
            Recycler(cl)
        } catch (e: Throwable) {
            recyclerError = e.toString()
            null
        }
        val chatListView = findChatListClass(cl)
        if (recycler == null || chatListView == null) {
            log.w("Chat list not found (recycler=${recycler != null}, chat=${chatListView != null}); inline buttons disabled")
            val why = "err:Chat list not found. recycler=${recycler?.describe() ?: "missing ($recyclerError)"}, chatList=${chatListView?.name ?: "missing"}"
            registerNativeAsyncMethod("${manifest.id}.showActions") { why }
            registerNativeMethod("${manifest.id}.setSwipeButtons") { true }
            registerNativeMethod("${manifest.id}.ping") { "pong" }
            return@start
        }
        log.i("RecyclerView: ${recycler.describe()} chat=${chatListView.name}")
        val rv = Rv(recycler)
        val rvClass = recycler.rv

        val fonts = HashMap<String, Typeface?>()
        var fontGetter: Method? = null
        var fontManager: Any? = null
        fun typeface(ctx: Context, family: String?): Typeface? {
            if (family.isNullOrEmpty()) return null
            if (fonts.containsKey(family)) return fonts[family]
            var tf: Typeface? = null
            // Same place as RN (assets/fonts/<name>.ttf|.otf). Otherwise RN's font manager (if its name survives)
            for (ext in listOf(".ttf", ".otf")) {
                if (tf != null) break
                tf = try {
                    Typeface.createFromAsset(ctx.assets, "fonts/$family$ext")
                } catch (e: Throwable) {
                    null
                }
            }
            if (tf == null) {
                tf = try {
                    if (fontGetter == null) {
                        val c = cl.loadClass(FONT_MANAGER)
                        fontManager = c.getMethod("getInstance").invoke(null)
                        fontGetter = c.getMethod("getTypeface", String::class.java, Int::class.javaPrimitiveType, AssetManager::class.java)
                    }
                    fontGetter!!.invoke(fontManager, family, Typeface.NORMAL, ctx.assets) as? Typeface
                } catch (e: Throwable) {
                    log.w("font $family: $e")
                    null
                }
            }
            fonts[family] = tf
            return tf
        }

        // If the hard swipe is set to "buttons", show a ⋯ icon instead of the pencil while swiping
        var swipeButtons = false
        val buttonIcons = WeakHashMap<Any, android.graphics.drawable.Drawable>()
        var swipeTries = 0
        val hooks = ArrayList<XC_MethodHook.Unhook>()

        fun swapIcon(h: Any) {
            val si = swipeIcon ?: return
            if (!si.cls.isInstance(h)) return
            try {
                val current = si.field.get(h) as? android.graphics.drawable.Drawable ?: return
                if (swipeButtons) {
                    var icon = buttonIcons[h]
                    if (icon == null) {
                        val ctx = si.context?.get(h) as? Context ?: return
                        val id = ctx.resources.getIdentifier(BUTTONS_ICON, "drawable", ctx.packageName)
                        if (id == 0) return
                        icon = ctx.getDrawable(id)?.mutate() ?: return
                        buttonIcons[h] = icon
                    }
                    if (current !== icon) {
                        originalIcons[h] = current
                        si.field.set(h, icon)
                    }
                } else {
                    val orig = originalIcons.remove(h) ?: return
                    si.field.set(h, orig)
                }
            } catch (e: Throwable) {
            }
        }

        /** Finds the SwipeHelper once when the chat list is first touched, and swaps the icon before the methods that draw on the canvas */
        fun findSwipe(list: ViewGroup) {
            // If not found, retry a few times (the chat list may not be fully ready yet)
            if (swipeIcon != null || swipeTries >= 5) return
            swipeTries++
            try {
                val (helper, si) = findSwipeIcon(list, rvClass) ?: run {
                    log.w("Swipe icon not found")
                    return
                }
                swipeIcon = si
                var n = 0
                for (m in si.cls.declaredMethods) {
                    if (m.parameterTypes.isEmpty() || m.parameterTypes[0] != android.graphics.Canvas::class.java) continue
                    hooks.add(
                        de.robv.android.xposed.XposedBridge.hookMethod(
                            m,
                            object : XC_MethodHook() {
                                override fun beforeHookedMethod(param: MethodHookParam) {
                                    param.thisObject?.let(::swapIcon)
                                }
                            },
                        ),
                    )
                    n++
                }
                unhooks = unhooks + hooks.takeLast(n)
                swapIcon(helper)
                log.i("Swipe icon: ${si.cls.name}.${si.field.name} ($n draw methods)")
            } catch (e: Throwable) {
                log.w("Swipe icon not hooked: $e")
            }
        }

        // Remember the row where a press started, and if a button row is shown, handle its button presses first
        hooks.add(
            XposedHelpers.findAndHookMethod(
                rvClass,
                "onInterceptTouchEvent",
                MotionEvent::class.java,
                object : XC_MethodHook() {
                    override fun beforeHookedMethod(param: MethodHookParam) {
                        val list = param.thisObject as? ViewGroup ?: return
                        if (!chatListView.isInstance(list)) return
                        val ev = param.args[0] as? MotionEvent ?: return
                        val bar = active
                        if (bar != null && bar.list === list) {
                            try {
                                if (bar.intercept(ev)) {
                                    param.result = true
                                    return
                                }
                            } catch (e: Throwable) {
                                log.e("touch: $e")
                            }
                        }
                        if (ev.actionMasked != MotionEvent.ACTION_DOWN) return
                        findSwipe(list)
                        val row = childUnder(list, ev.x, ev.y) ?: return
                        touched = Touched(WeakReference(list), WeakReference(row), SystemClock.uptimeMillis())
                    }
                },
            ),
        )
        // Some versions override onInterceptTouchEvent on the chat list, so the moment of touch is also recorded in dispatchTouchEvent
        try {
            hooks.add(
                XposedHelpers.findAndHookMethod(
                    ViewGroup::class.java,
                    "dispatchTouchEvent",
                    MotionEvent::class.java,
                    object : XC_MethodHook() {
                        override fun beforeHookedMethod(param: MethodHookParam) {
                            val list = param.thisObject as? ViewGroup ?: return
                            val ev = param.args[0] as? MotionEvent ?: return
                            if (ev.actionMasked != MotionEvent.ACTION_DOWN || !chatListView.isInstance(list)) return
                            val row = childUnder(list, ev.x, ev.y) ?: return
                            touched = Touched(WeakReference(list), WeakReference(row), SystemClock.uptimeMillis())
                        }
                    },
                ),
            )
        } catch (e: Throwable) {
            log.w("dispatchTouchEvent not hooked: $e")
        }
        hooks.add(
            XposedHelpers.findAndHookMethod(
                rvClass,
                "onTouchEvent",
                MotionEvent::class.java,
                object : XC_MethodHook() {
                    override fun beforeHookedMethod(param: MethodHookParam) {
                        val bar = active ?: return
                        if (bar.list !== param.thisObject) return
                        val ev = param.args[0] as? MotionEvent ?: return
                        try {
                            if (bar.touch(ev)) param.result = true
                        } catch (e: Throwable) {
                            log.e("touch: $e")
                        }
                    }
                },
            ),
        )
        // Add space under that message equal to the button row → RecyclerView pushes the messages below
        val decor = recycler.decorInsets
        if (decor == null) {
            log.w("Item decoration insets not found; buttons will overlap the messages below")
        } else {
            hooks.add(
                de.robv.android.xposed.XposedBridge.hookMethod(
                    decor,
                    object : XC_MethodHook() {
                        override fun afterHookedMethod(param: MethodHookParam) {
                            val bar = active
                            if (bar == null && added.isEmpty()) return
                            val list = param.thisObject as? View ?: return
                            if (!chatListView.isInstance(list)) return
                            val rect = param.result as? Rect ?: return
                            val child = param.args[0] as? View ?: return
                            val prev = added[child]
                            val want = if (bar != null && bar.list === list && bar.height > 0 && bar.matches(child)) bar.height else 0
                            if (prev == null && want == 0) return
                            val base = if (prev != null && rect.bottom == prev[0]) prev[0] - prev[1] else rect.bottom
                            rect.bottom = base + want
                            if (want == 0) added.remove(child) else added[child] = intArrayOf(rect.bottom, want)
                        }
                    },
                ),
            )
        }
        unhooks = hooks.toList()

        /**
         * args[0]: JSON {buttons:[{id,label,icon,colors:{bg,bgActive,border,borderActive,fg},confirm?:{label,colors}}], font:{family,size}, radius, inset}
         * Returns: the pressed button id, "" when closed, "err:<reason>" if it couldn't be shown
         */
        registerNativeAsyncMethod("${manifest.id}.showActions") { args ->
            val opts = try {
                JSONObject(args.getOrNull(0) as? String ?: "{}")
            } catch (e: Throwable) {
                JSONObject()
            }
            withContext(Dispatchers.Main) {
                val t = touched ?: return@withContext "err:No touch on the chat list was recorded. ${recycler.describe()} chat=${chatListView.name}"
                val list = t.list.get()
                val row = t.row.get()
                val age = SystemClock.uptimeMillis() - t.at
                if (list == null || row == null || !row.isAttachedToWindow || row.parent !== list || age > TOUCH_TTL) {
                    return@withContext "err:Touched row is gone. list=${list != null}, row=${row != null}, attached=${row?.isAttachedToWindow}, sameParent=${row?.parent === list}, age=${age}ms"
                }
                val id = rv.idOf(list, row)
                    ?: return@withContext "err:Could not read the row id. ${recycler.describe()} row=${row.javaClass.name}"
                active?.finishNow()
                suspendCancellableCoroutine { cont ->
                    val font = opts.optJSONObject("font")
                    val tf = typeface(list.context, font?.optString("family"))
                    try {
                        val bar = Bar(list, rv, id, row, opts, tf, { result ->
                            if (cont.isActive) cont.resume(result)
                        }, { closed ->
                            if (active === closed) active = null
                        })
                        active = bar
                        cont.invokeOnCancellation { list.post { bar.close("") } }
                    } catch (e: Throwable) {
                        log.e("showActions: $e")
                        if (cont.isActive) cont.resume("err:Could not draw the buttons. ${android.util.Log.getStackTraceString(e).take(1500)}")
                    }
                }
            }
        }

        registerNativeMethod("${manifest.id}.setSwipeButtons") { args ->
            swipeButtons = args.getOrNull(0) == true
            true
        }

        registerNativeMethod("${manifest.id}.ping") { "pong" }
        log.i("Ready to show message actions")
    }

    stop {
        val si = swipeIcon
        for ((h, icon) in originalIcons) {
            try {
                si?.field?.set(h, icon)
            } catch (e: Throwable) {
            }
        }
        originalIcons.clear()
        for (unhook in unhooks) unhook.unhook()
        unhooks = emptyList()
    }
}
