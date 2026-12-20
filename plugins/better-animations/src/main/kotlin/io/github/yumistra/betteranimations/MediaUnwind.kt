package io.github.yumistra.betteranimations

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import kotlin.math.abs

/**
 * When closing the photo/video viewer, undoes rotation/zoom other plugins applied to the photo (e.g. ImageUtils' two-finger rotate)
 * with the same duration and curve as the close effect, so the angle matches when returning to the thumbnail.
 * Only large rotated views are picked (small arrow icons all over Discord are left alone).
 */
internal object MediaUnwind {
    private fun norm(deg: Float): Float {
        var r = deg % 360f
        if (r > 180f) r -= 360f
        if (r < -180f) r += 360f
        return r
    }

    fun run(activity: Activity, duration: Long, easing: String): Int {
        val decor = activity.window?.decorView ?: return 0
        val minSize = (decor.width * 0.25f).toInt()
        val found = ArrayList<View>()
        fun walk(v: View) {
            if (v.visibility != View.VISIBLE) return
            if (abs(norm(v.rotation)) > 0.5f && v.width >= minSize && v.height >= minSize && v.isShown) found.add(v)
            if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i))
        }
        walk(decor)
        val curve = interpolatorFor(easing)
        for (v in found) {
            v.rotation = norm(v.rotation)
            v.animate().cancel()
            v.animate()
                .rotation(0f)
                .scaleX(1f)
                .scaleY(1f)
                .translationX(0f)
                .translationY(0f)
                .setDuration(duration.coerceIn(60L, 3000L))
                .setInterpolator { t -> curve.getInterpolation(t) }
                .start()
        }
        return found.size
    }
}
