package io.github.yumistra.betteranimations

import android.app.Activity
import android.view.View
import android.view.ViewGroup
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs

/**
 * Finds thumbnail positions for photos swiped to in the photo/video viewer.
 *
 * Discord only passes the position of the thumbnail first tapped. Inside the chat attachment group (MessageAccessoriesView) we find the view
 * at that position (window coordinates, dp) and collect the cells of the photo group (mosaic RecyclerView) containing it, in order.
 * Cell order = photo order in the viewer, so JS uses the first tapped cell as the reference index.
 */
internal object MediaSiblings {
    private val loc = IntArray(2)

    private fun isAccessories(v: View) = v.javaClass.name.endsWith("MessageAccessoriesView")

    /** Passed in when the plugin starts */
    @Volatile
    var recycler: Recycler? = null

    private fun isRecycler(v: View): Boolean {
        recycler?.let { return it.rv.isInstance(v) }
        var c: Class<*>? = v.javaClass
        while (c != null) {
            if (c.name == Recycler.NAME) return true
            c = c.superclass
        }
        return false
    }

    private fun adapterPosition(rv: View, child: View): Int = recycler?.adapterPosition(rv, child) ?: -1

    /** x, y, w, h: the first tapped thumbnail (window coordinates, dp). Result: {index, rects:[{x,y,w,h}]} or null */
    fun find(activity: Activity, x: Double, y: Double, w: Double, h: Double): JSONObject? {
        val decor = activity.window?.decorView ?: return null
        val d = activity.resources.displayMetrics.density
        if (!(w > 0 && h > 0)) return null

        // The view inside chat attachments that best matches that position (the viewer's own image isn't considered)
        var best: View? = null
        var bestScore = 12.0
        fun walk(v: View, inside: Boolean) {
            if (v.visibility != View.VISIBLE) return
            val inAcc = inside || isAccessories(v)
            if (inAcc && v.width > 0 && v.height > 0) {
                v.getLocationInWindow(loc)
                val score = abs(loc[0] / d - x) + abs(loc[1] / d - y) + abs(v.width / d - w) + abs(v.height / d - h)
                // On ties, the inner (later visited) view
                if (score <= bestScore) {
                    best = v
                    bestScore = score
                }
            }
            if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i), inAcc)
        }
        walk(decor, false)
        val hit = best ?: return null
        hit.getLocationInWindow(loc)
        val hx = loc[0]
        val hy = loc[1]

        // Photo group: the nearest RecyclerView under the attachment group
        var item: View = hit
        var p = hit.parent as? View
        var group: ViewGroup? = null
        while (p != null && !isAccessories(p)) {
            if (isRecycler(p)) {
                group = p as ViewGroup
                break
            }
            item = p
            p = p.parent as? View
        }
        val rects = JSONArray()
        fun put(left: Int, top: Int, width: Int, height: Int) {
            rects.put(
                JSONObject()
                    .put("x", (left / d).toDouble())
                    .put("y", (top / d).toDouble())
                    .put("w", (width / d).toDouble())
                    .put("h", (height / d).toDouble()),
            )
        }
        if (group == null) {
            put(hx, hy, hit.width, hit.height)
            return JSONObject().put("index", 0).put("rects", rects)
        }

        // Apply the same inset the tapped view has within its cell to the other cells
        item.getLocationInWindow(loc)
        val il = hx - loc[0]
        val itop = hy - loc[1]
        val ir = item.width - hit.width - il
        val ib = item.height - hit.height - itop

        val kids = (0 until group.childCount).map { group.getChildAt(it) }.filter { it.visibility == View.VISIBLE }
        val pos = kids.map { adapterPosition(group, it) }
        val order = if (pos.all { it >= 0 } && pos.toSet().size == pos.size) kids.indices.sortedBy { pos[it] } else kids.indices.toList()
        var index = -1
        for ((n, i) in order.withIndex()) {
            val k = kids[i]
            if (k === item) index = n
            k.getLocationInWindow(loc)
            put(loc[0] + il, loc[1] + itop, k.width - il - ir, k.height - itop - ib)
        }
        if (index < 0) return null
        return JSONObject().put("index", index).put("rects", rects)
    }
}
