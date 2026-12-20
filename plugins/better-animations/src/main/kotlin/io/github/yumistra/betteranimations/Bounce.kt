package io.github.yumistra.betteranimations

import android.animation.ValueAnimator
import android.graphics.Matrix
import android.os.Build
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.animation.LinearInterpolator
import android.widget.EdgeEffect
import java.lang.reflect.Field
import java.lang.reflect.Modifier
import java.util.WeakHashMap
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.min
import kotlin.math.sign

/**
 * iOS-style rubber-band stretch and bounce back at list ends. In every scrolling list, not just chat.
 *
 *  - Drag: when dragged past an end (bottom/top, or left/right for horizontal lists), it follows the finger less the farther it goes
 *    (UIScrollView's rubber band: offset = (1 - 1 / (x * 0.55 / d + 1)) * d, d = list length).
 *    Dragging back first shrinks the stretch, then scrolls.
 *  - Release: back into place with a critically damped spring.
 *  - Hitting an end while flinging: overshoots slightly at that speed and returns (detected via EdgeEffect.onAbsorb).
 * Android's stretch/glow effect (EdgeEffect) is disabled only on bouncing lists.
 *
 * Targets: RecyclerView (Discord chat and native lists), ScrollView/HorizontalScrollView (every React Native scroll list).
 * Like UIScrollView, only lists whose content is longer than the viewport (i.e. scrollable) bounce.
 *
 * Motion is drawn with the list's animationMatrix (Android 10+). Position values (translation) aren't touched, so it doesn't clash with other effects.
 * Finger movement spent on stretching while dragging is subtracted from touch coordinates so the list doesn't scroll by that much.
 */
internal class Bounce(private val recycler: Recycler?, private val enabled: (View) -> Boolean) {
    val supported = Build.VERSION.SDK_INT >= 29

    private class State {
        /** 0 = unknown / doesn't bounce, 1 = vertical, 2 = horizontal */
        var axis = 0
        /** Finger distance dragged past the end (sign: + from the leading end (top/left) backward, - from the trailing end forward) */
        var pull = 0f
        /** Currently drawn position (px) */
        var offset = 0f
        /** Movement spent on stretching during this gesture (subtracted from touch coordinates) */
        var shift = 0f
        var last = 0f
        var downX = 0f
        var downY = 0f
        /** Whether the list started dragging (for non-RecyclerView lists, once the finger moves a certain distance) */
        var dragging = false
        var lastTime = -1L
        var lastAction = -1
        var lastPos = 0f
        var anim: ValueAnimator? = null
    }

    private val states = WeakHashMap<View, State>()
    private val lists = WeakHashMap<View, Boolean>()
    /** EdgeEffect → the list using it (misses are remembered as NONE so they're not looked up again) */
    private val owners = WeakHashMap<EdgeEffect, Any>()
    private val NONE = Any()
    private val matrix = Matrix()

    /** RecyclerView's EdgeEffect fields (app classes, so readable via reflection) */
    private val edgeFields: List<Field> by lazy {
        val out = ArrayList<Field>()
        var c: Class<*>? = recycler?.rv
        while (c != null && c != ViewGroup::class.java) {
            for (f in c.declaredFields) {
                if (!Modifier.isStatic(f.modifiers) && f.type == EdgeEffect::class.java) {
                    f.isAccessible = true
                    out.add(f)
                }
            }
            c = c.superclass
        }
        out
    }

    private fun isRecycler(v: View) = recycler?.rv?.isInstance(v) == true

    fun register(list: View) {
        if (!supported || lists.containsKey(list)) return
        lists[list] = true
        // Overscroll must be enabled to receive the speed at which the edge was hit (drawing it is blocked below)
        if (enabled(list) && list.overScrollMode == View.OVER_SCROLL_NEVER) list.overScrollMode = View.OVER_SCROLL_ALWAYS
    }

    private fun state(list: View) = states.getOrPut(list) { State() }

    // ── Direction ────────────────────────────────────────────────────────

    private fun axisOf(list: View): Int = when {
        list.canScrollVertically(1) || list.canScrollVertically(-1) -> 1
        list.canScrollHorizontally(1) || list.canScrollHorizontally(-1) -> 2
        else -> 0
    }

    private fun canScroll(list: View, axis: Int, dir: Int) = if (axis == 2) list.canScrollHorizontally(dir) else list.canScrollVertically(dir)

    private fun lengthOf(list: View, axis: Int) = (if (axis == 2) list.width else list.height).toFloat()

    private fun posOf(ev: MotionEvent, axis: Int) = if (axis == 2) ev.x else ev.y

    // ── Rubber band ──────────────────────────────────────────────────────

    private fun rubber(x: Float, d: Float): Float {
        if (d <= 0f) return 0f
        val a = abs(x)
        return sign(x) * (1f - 1f / (a * RUBBER / d + 1f)) * d
    }

    /** Inverse of rubber (drawn position → dragged distance) */
    private fun unrubber(o: Float, d: Float): Float {
        if (d <= 0f) return 0f
        val a = min(abs(o), d * 0.98f)
        return sign(o) * (d / RUBBER) * (1f / (1f - a / d) - 1f)
    }

    private fun draw(list: View, s: State, offset: Float) {
        s.offset = offset
        if (abs(offset) < 0.5f) {
            s.offset = 0f
            list.animationMatrix = null
        } else {
            if (s.axis == 2) matrix.setTranslate(offset, 0f) else matrix.setTranslate(0f, offset)
            list.animationMatrix = matrix
        }
        list.invalidate()
    }

    private fun stop(s: State) {
        s.anim?.cancel()
        s.anim = null
    }

    /**
     * Critically damped spring to 0 (x0: start position, v0: start velocity px/s).
     * x(t) = (x0 + (v0 + ω·x0)·t)·e^(−ωt)
     */
    private fun spring(list: View, s: State, x0: Float, v0: Float, omega: Float) {
        stop(s)
        val durationMs = ((SETTLE / omega) * 1000f).toLong().coerceIn(250L, 1500L)
        val a = ValueAnimator.ofFloat(0f, 1f)
        a.duration = durationMs
        a.interpolator = LinearInterpolator()
        a.addUpdateListener {
            if (s.anim !== it) return@addUpdateListener
            val t = it.animatedFraction * durationMs / 1000f
            val x = if (it.animatedFraction >= 1f) 0f else (x0 + (v0 + omega * x0) * t) * exp(-omega * t)
            draw(list, s, x)
            if (it.animatedFraction >= 1f) s.anim = null
        }
        s.anim = a
        a.start()
    }

    // ── Dragging ────────────────────────────────────────────────────────

    /**
     * Before the list handles this touch (both onInterceptTouchEvent and onTouchEvent).
     * The touch coordinates were shifted by the returned amount (restored afterwards with restore)
     */
    fun before(list: ViewGroup, ev: MotionEvent): Float {
        if (!supported || !enabled(list)) return 0f
        val s = state(list)
        // The same touch can arrive twice (onInterceptTouchEvent → onTouchEvent), so compute only once
        val action = ev.actionMasked
        val pos = if (s.axis == 2) ev.x else ev.y
        val fresh = ev.eventTime != s.lastTime || action != s.lastAction || (action == MotionEvent.ACTION_MOVE && pos != s.lastPos)
        if (fresh) {
            s.lastTime = ev.eventTime
            s.lastAction = action
            track(list, s, ev)
            s.lastPos = if (s.axis == 2) ev.x else ev.y
        }
        // Keep the same shift until UP (so velocity tracking doesn't jump). Reset to 0 on the next DOWN
        val shift = s.shift
        if (shift != 0f) {
            if (s.axis == 2) ev.offsetLocation(-shift, 0f) else ev.offsetLocation(0f, -shift)
        }
        return shift
    }

    /** Whether this list bounces horizontally (passed to restore) */
    fun horizontal(list: View) = states[list]?.axis == 2

    fun restore(ev: MotionEvent, shift: Float, horizontal: Boolean) {
        if (shift == 0f) return
        if (horizontal) ev.offsetLocation(shift, 0f) else ev.offsetLocation(0f, shift)
    }

    private fun startedDragging(list: ViewGroup, s: State, ev: MotionEvent): Boolean {
        if (s.dragging) return true
        if (isRecycler(list) && recycler != null) {
            s.dragging = recycler.scrollState(list) == DRAGGING
            return s.dragging
        }
        // ScrollView etc.: start dragging once the finger moves more than the touch slop in the scroll direction
        val slop = ViewConfiguration.get(list.context).scaledTouchSlop
        val along = if (s.axis == 2) ev.x - s.downX else ev.y - s.downY
        val across = if (s.axis == 2) ev.y - s.downY else ev.x - s.downX
        s.dragging = abs(along) > slop && abs(along) > abs(across)
        return s.dragging
    }

    private fun track(list: ViewGroup, s: State, ev: MotionEvent) {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                s.shift = 0f
                s.dragging = false
                s.downX = ev.x
                s.downY = ev.y
                // While bouncing keep that direction, otherwise whichever direction can scroll now
                if (s.anim == null && s.offset == 0f) s.axis = axisOf(list)
                s.last = posOf(ev, s.axis)
                // Grabbing mid-bounce continues dragging from there
                if (s.anim != null || s.offset != 0f) {
                    stop(s)
                    s.pull = unrubber(s.offset, lengthOf(list, s.axis))
                    // The stretched drawing (animationMatrix) isn't included in hit testing. Left as is, pressing during a bounce would hit
                    // the row originally at that spot rather than the visible one → shift touch coordinates by the drawn offset so the visible row is pressed
                    s.shift = s.offset
                } else {
                    s.pull = 0f
                }
            }
            MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_POINTER_UP -> s.last = posOf(ev, s.axis)
            MotionEvent.ACTION_MOVE -> {
                if (s.axis == 0) return
                val p = posOf(ev, s.axis)
                val d = p - s.last
                s.last = p
                if (d == 0f) return
                // Only after the list actually started dragging (before that, presses and long presses go through unchanged)
                if (s.pull == 0f && !startedDragging(list, s, ev)) return
                // More content appeared at the end being stretched (e.g. older messages loaded while pulling up).
                // If stretching continued, the finger would only feed the rubber band and the list would seem stuck → hand it over to the list
                if (s.pull != 0f && canScroll(list, s.axis, if (s.pull > 0f) -1 else 1)) {
                    handOff(list, s)
                    return
                }
                var used: Float
                if (s.pull == 0f) {
                    // Finger moving forward (+) means the leading end, backward (−) the trailing end
                    val atEdge = if (d > 0f) !canScroll(list, s.axis, -1) else !canScroll(list, s.axis, 1)
                    if (!atEdge) return
                    s.pull = d
                    used = d
                } else {
                    val next = s.pull + d
                    if (next == 0f || sign(next) == sign(s.pull)) {
                        s.pull = next
                        used = d
                    } else {
                        // Past the rest position in the other direction: the list scrolls by the remainder
                        used = -s.pull
                        s.pull = 0f
                    }
                }
                s.shift += used
                draw(list, s, rubber(s.pull, lengthOf(list, s.axis)))
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                s.dragging = false
                if (s.pull != 0f || s.offset != 0f) {
                    s.pull = 0f
                    spring(list, s, s.offset, 0f, OMEGA_RELEASE)
                }
            }
        }
    }

    /**
     * Converts the stretch into real scrolling: set the drawn offset to 0 and scroll the list the same distance toward that end,
     * so on-screen content stays put and further finger movement scrolls the list.
     * If the new content is shorter than the stretch, only the remainder springs back.
     */
    private fun handOff(list: ViewGroup, s: State) {
        val offset = s.offset
        s.pull = 0f
        stop(s)
        if (offset == 0f) return
        var moved = 0f
        try {
            moved = scrollKeeping(list, s.axis, offset)
        } catch (t: Throwable) {
        }
        // Remaining distance (0 if it overflowed or went the other way, unchanged if nothing moved)
        val left = (offset - moved).let { if (sign(it) != sign(offset) || abs(it) < 0.5f) 0f else it }
        draw(list, s, left)
        if (left != 0f) spring(list, s, left, 0f, OMEGA_RELEASE)
    }

    /** Scrolls the list toward that end by offset and returns how far the content actually moved (+ = down/right) */
    private fun scrollKeeping(list: ViewGroup, axis: Int, offset: Float): Float {
        val amount = -offset.toInt()
        if (amount == 0) return 0f
        val vertical = axis != 2
        if (!isRecycler(list)) {
            val before = if (vertical) list.scrollY else list.scrollX
            if (vertical) list.scrollBy(0, amount) else list.scrollBy(amount, 0)
            return -((if (vertical) list.scrollY else list.scrollX) - before).toFloat()
        }
        // RecyclerView's scrollY is always 0, so measure by the position of the row at that end (it moves inward, so it won't detach)
        var edge: View? = null
        for (i in 0 until list.childCount) {
            val c = list.getChildAt(i)
            val start = if (vertical) c.top else c.left
            if (edge == null) {
                edge = c
                continue
            }
            val best = if (vertical) edge.top else edge.left
            if (if (offset > 0f) start < best else start > best) edge = c
        }
        val before = edge?.let { if (vertical) it.top else it.left }
        if (vertical) list.scrollBy(0, amount) else list.scrollBy(amount, 0)
        if (edge == null || before == null || edge.parent !== list) return offset
        return ((if (vertical) edge.top else edge.left) - before).toFloat()
    }

    // ── Hitting the end (EdgeEffect) ───────────────────────────────────────

    /**
     * ScrollViews currently using an EdgeEffect (only pushed while that list is handling touch, drawing or scroll computation).
     * Android ScrollView's EdgeEffect fields are hidden API, so instead of reading them we find the owner by "who is calling right now".
     */
    private val frames = ArrayList<View>()

    fun enter(v: View) {
        if (Looper.myLooper() == Looper.getMainLooper()) frames.add(v)
    }

    fun exit(v: View) {
        if (Looper.myLooper() != Looper.getMainLooper()) return
        val i = frames.lastIndexOf(v)
        if (i >= 0) frames.removeAt(i)
    }

    /** The list owning this glow (null if it isn't a bouncing list) */
    fun ownerOf(e: EdgeEffect): View? {
        if (!supported) return null
        val known = owners[e]
        if (known is View) return known.takeIf { enabled(it) }
        if (known == null && lists.isNotEmpty()) {
            // RecyclerView: check via fields
            for (list in lists.keys.toList()) {
                if (!isRecycler(list)) continue
                for (f in edgeFields) {
                    val v = try {
                        f.get(list)
                    } catch (t: Throwable) {
                        null
                    }
                    if (v is EdgeEffect) owners[v] = list
                }
            }
            (owners[e] as? View)?.let { return it.takeIf { v -> enabled(v) } }
        }
        // ScrollView: the list currently calling
        val top = frames.lastOrNull() ?: run {
            if (known == null) owners[e] = NONE
            return null
        }
        owners[e] = top
        return top.takeIf { enabled(it) }
    }

    /** Hit the end while flinging (velocity: px/s, magnitude only) */
    fun absorb(list: View, velocity: Int) {
        if (!enabled(list)) return
        val s = state(list)
        if (s.pull != 0f) return
        // Only finger flings (touched within the last 3 seconds).
        // When a new message arrives Discord scrolls to the bottom itself; bouncing on that would make chat jump up and back
        if (s.lastTime < 0 || android.os.SystemClock.uptimeMillis() - s.lastTime > 3000L) return
        if (s.axis == 0) s.axis = axisOf(list)
        if (s.axis == 0) return
        // At the trailing end content moves forward (−), at the leading end backward (+)
        val dir = if (!canScroll(list, s.axis, 1)) -1f else 1f
        val len = lengthOf(list, s.axis)
        // Maximum overshoot distance: v / (ω·e). Capped as a fraction of length so it doesn't go too far
        val maxV = MAX_OVERSHOOT * len * OMEGA_ABSORB * E
        val v = min(abs(velocity).toFloat(), maxV)
        if (v < 50f) return
        spring(list, s, s.offset, dir * v, OMEGA_ABSORB)
    }

    /** When the setting is turned off or the plugin stops */
    fun reset() {
        for ((list, s) in states) {
            stop(s)
            s.pull = 0f
            s.shift = 0f
            try {
                draw(list, s, 0f)
            } catch (t: Throwable) {
            }
        }
    }

    companion object {
        /** UIScrollView's rubber band coefficient */
        const val RUBBER = 0.55f
        /** Spring back after release (rad/s). Larger is faster */
        const val OMEGA_RELEASE = 13f
        /** When bouncing off the end */
        const val OMEGA_ABSORB = 10.5f
        /** Until almost stopped (ω·t) */
        const val SETTLE = 7f
        /** Maximum overshoot when hitting the end (fraction of list length) */
        const val MAX_OVERSHOOT = 0.14f
        const val E = 2.7182817f
        const val DRAGGING = 1
    }
}
