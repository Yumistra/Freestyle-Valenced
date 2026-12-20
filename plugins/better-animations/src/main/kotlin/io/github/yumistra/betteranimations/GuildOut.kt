package io.github.yumistra.betteranimations

import android.animation.ValueAnimator
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Camera
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.view.View
import android.view.ViewGroup
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import kotlin.coroutines.resume

/**
 * Server switch: exit effect for the old channel list.
 *
 * Called by JS right before it sends the server switch action. Draws a snapshot of the list currently on screen (the Animated.View JS tagged with a nativeID)
 * (PixelCopy if that fails) and covers the parent view's overlay with it.
 * JS draws the new list later than that, so the new list appears beneath the snapshot while the snapshot moves away with the exit effect.
 */
internal object GuildOut {
    private val main = Handler(Looper.getMainLooper())

    /** Tag key where RN stores the nativeID */
    private var tagKey = 0

    private fun find(v: View, ids: List<String>): View? {
        var best: View? = null
        var bestRank = Int.MAX_VALUE
        fun walk(x: View) {
            val tag = x.getTag(tagKey)
            if (tag is String) {
                val rank = ids.indexOf(tag)
                if (rank >= 0 && rank < bestRank && x.isShown && x.width > 0 && x.height > 0 && x.getGlobalVisibleRect(Rect())) {
                    best = x
                    bestRank = rank
                }
            }
            if (x is ViewGroup) for (i in 0 until x.childCount) walk(x.getChildAt(i))
        }
        walk(v)
        return best
    }

    /** Called on the main thread */
    suspend fun play(activity: Activity, o: JSONObject): String {
        if (tagKey == 0) tagKey = activity.resources.getIdentifier("view_tag_native_id", "id", activity.packageName)
        if (tagKey == 0) return "notag"
        val arr = o.optJSONArray("ids") ?: return "noview"
        val ids = (0 until arr.length()).map { arr.optString(it) }
        val window = activity.window ?: return "noview"
        val view = find(window.decorView, ids) ?: return "noview"
        val parent = view.parent as? ViewGroup ?: return "noview"

        val loc = IntArray(2)
        view.getLocationInWindow(loc)
        val decor = window.decorView
        val src = Rect(loc[0], loc[1], loc[0] + view.width, loc[1] + view.height)
        if (!src.intersect(0, 0, decor.width, decor.height) || src.width() <= 0 || src.height() <= 0) return "noview"
        val bitmap = try {
            Bitmap.createBitmap(src.width(), src.height(), Bitmap.Config.ARGB_8888)
        } catch (e: Throwable) {
            return "nomem"
        }
        // First try drawing it right there (guaranteed to be the old look before the new list renders).
        // Hardware bitmaps can't be drawn in software, so copy the screen instead (may be a frame or two late)
        var ok = try {
            val c = Canvas(bitmap)
            c.translate((loc[0] - src.left).toFloat(), (loc[1] - src.top).toFloat())
            view.draw(c)
            true
        } catch (e: Throwable) {
            bitmap.eraseColor(0)
            false
        }
        if (!ok) {
            if (Build.VERSION.SDK_INT < 26) {
                bitmap.recycle()
                return "old"
            }
            val result = withTimeoutOrNull(250L) {
                suspendCancellableCoroutine<Int> { cont ->
                    try {
                        PixelCopy.request(window, src, bitmap, { r -> if (cont.isActive) cont.resume(r) }, main)
                    } catch (e: Throwable) {
                        if (cont.isActive) cont.resume(-1)
                    }
                }
            }
            val deadline = o.optLong("deadline", 0L)
            if (result != PixelCopy.SUCCESS || (deadline > 0 && System.currentTimeMillis() > deadline) || !view.isAttachedToWindow) {
                bitmap.recycle()
                return if (result == PixelCopy.SUCCESS) "late" else "copy$result"
            }
            ok = true
        }

        // The view's position in parent coordinates (shifted by however much is clipped off screen)
        val left = view.left + (src.left - loc[0])
        val top = view.top + (src.top - loc[1])
        val density = activity.resources.displayMetrics.density
        val p = o.optJSONObject("pose")
        val pose = Pose.of(p)?.let {
            Pose(it.o, it.tx * density, it.ty * density, it.txW, it.tyH, it.s, it.sy, it.r, it.rx, it.ry)
        } ?: Pose(o = 0f)
        val pivot = pivotOf(o.optString("position", "auto")) ?: (0.5f to 0.5f)
        val shot = Shot(bitmap, pose, pivot)
        shot.setBounds(left, top, left + src.width(), top + src.height())
        parent.overlay.add(shot)

        val anim = ValueAnimator.ofFloat(0f, 1f)
        anim.duration = o.optLong("duration", 260L).coerceIn(60L, 3000L)
        anim.interpolator = interpolatorFor(o.optString("easing", "out"))
        var cleaned = false
        val cleanup = {
            if (!cleaned) {
                cleaned = true
                try {
                    parent.overlay.remove(shot)
                } catch (e: Throwable) {
                }
                bitmap.recycle()
            }
        }
        anim.addUpdateListener {
            shot.t = it.animatedValue as Float
            shot.invalidateSelf()
            if (it.animatedFraction >= 1f) cleanup()
        }
        anim.start()
        // If that spot (the parent) disappears before finishing, clear it too (only the old list dropping out is fine)
        parent.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {}
            override fun onViewDetachedFromWindow(v: View) {
                v.removeOnAttachStateChangeListener(this)
                anim.cancel()
                cleanup()
            }
        })
        return "ok"
    }

    /** The snapshot: moves with the exit effect only within its own bounds */
    private class Shot(val bitmap: Bitmap, val pose: Pose, val pivot: Pair<Float, Float>) : Drawable() {
        var t = 0f
        private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
        private val matrix = Matrix()
        private val camera = Camera()

        override fun draw(canvas: Canvas) {
            if (bitmap.isRecycled) return
            val b = bounds
            val alpha = poseMatrix(Pose.NORMAL, pose, t, b.width().toFloat(), b.height().toFloat(), pivot, camera, matrix)
            if (alpha <= 0f) return
            paint.alpha = (alpha * 255).toInt().coerceIn(0, 255)
            val save = canvas.save()
            canvas.clipRect(b)
            canvas.translate(b.left.toFloat(), b.top.toFloat())
            canvas.concat(matrix)
            canvas.drawBitmap(bitmap, 0f, 0f, paint)
            canvas.restoreToCount(save)
        }

        override fun setAlpha(alpha: Int) {}
        override fun setColorFilter(colorFilter: ColorFilter?) {}
        @Deprecated("Deprecated in Java")
        override fun getOpacity() = PixelFormat.TRANSLUCENT
    }
}
