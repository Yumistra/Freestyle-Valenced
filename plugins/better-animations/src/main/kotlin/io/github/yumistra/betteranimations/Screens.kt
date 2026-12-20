package io.github.yumistra.betteranimations

import android.content.Context
import android.graphics.Camera
import android.view.View
import android.view.animation.Animation
import android.view.animation.AnimationSet
import android.view.animation.AnimationUtils
import android.view.animation.Interpolator
import android.view.animation.Transformation
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedHelpers
import org.json.JSONObject
import java.io.File

/**
 * Replaces full-screen (react-native-screens native stack) transitions with the "Screen transition" effect.
 *
 * RNS sets setCustomAnimations (animation resources) on the Fragment when opening/closing screens,
 * and the Fragment reads those resources with AnimationUtils.loadAnimation.
 * If the JS side sets stackAnimation to ios_from_right on screens that should get the effect, the role is known from the resource name:
 *   foreground_open  = the newly opening screen      (hidden → original)
 *   background_open  = the screen going underneath   (original → under)
 *   foreground_close = the closing screen            (original → exit effect)
 *   background_close = the screen being revealed again (under → original)
 * We return our animation for that role. Back, the ← button and swipe-to-close all go through the same path.
 */

private const val MARKER = "rns_ios_from_right_"

/** One state of an effect. Same fields as JS's (normalized) Hidden */
internal class Pose(
    val o: Float = 1f,
    val tx: Float = 0f,
    val ty: Float = 0f,
    val txW: Float = 0f,
    val tyH: Float = 0f,
    val s: Float = 1f,
    val sy: Float = 1f,
    val r: Float = 0f,
    val rx: Float = 0f,
    val ry: Float = 0f,
) {
    companion object {
        val NORMAL = Pose()

        fun of(j: JSONObject?): Pose? {
            if (j == null) return null
            fun f(key: String, def: Double) = j.optDouble(key, def).toFloat()
            return Pose(f("o", 1.0), f("tx", 0.0), f("ty", 0.0), f("txW", 0.0), f("tyH", 0.0), f("s", 1.0), f("sy", 1.0), f("r", 0.0), f("rx", 0.0), f("ry", 0.0))
        }
    }
}

internal class StackConfig(
    val hidden: Pose,
    val exit: Pose,
    val under: Pose?,
    val duration: Long,
    val easing: String,
    val position: String,
)

/** native.stack in storage.json (JS puts expanded effect definitions there). null when off */
internal fun loadStackConfig(dir: File): StackConfig? {
    try {
        val file = File(dir, "storage.json")
        if (!file.isFile) return null
        val root = JSONObject(file.readText())
        if (!root.optBoolean("enabled", true) || root.optBoolean("noAnimations", false)) return null
        val st = root.optJSONObject("native")?.optJSONObject("stack") ?: return null
        if (!st.optBoolean("enabled", false)) return null
        val hidden = Pose.of(st.optJSONObject("hidden")) ?: return null
        return StackConfig(
            hidden = hidden,
            exit = Pose.of(st.optJSONObject("exit")) ?: hidden,
            under = Pose.of(st.optJSONObject("under")),
            duration = st.optLong("duration", 300L).coerceIn(50L, 3000L),
            easing = st.optString("easing", "out"),
            position = st.optString("position", "auto"),
        )
    } catch (e: Throwable) {
        return null
    }
}

/** Animation from → to (opacity, offset, scale, rotation, flip) */
internal class PoseAnimation(private val from: Pose, private val to: Pose, private val pivot: Pair<Float, Float>) : Animation() {
    private var w = 0f
    private var h = 0f
    private val camera = Camera()

    override fun initialize(width: Int, height: Int, parentWidth: Int, parentHeight: Int) {
        super.initialize(width, height, parentWidth, parentHeight)
        w = width.toFloat()
        h = height.toFloat()
    }

    override fun willChangeBounds() = true

    override fun applyTransformation(t: Float, tr: Transformation) {
        tr.alpha = poseMatrix(from, to, t, w, h, pivot, camera, tr.matrix)
    }
}

/** Puts the look at point t between from → to into the matrix and returns the opacity (size w×h, pivot as a fraction) */
internal fun poseMatrix(from: Pose, to: Pose, t: Float, w: Float, h: Float, pivot: Pair<Float, Float>, camera: Camera, m: android.graphics.Matrix): Float {
    fun l(a: Float, b: Float) = a + (b - a) * t
    val tx = l(from.tx + from.txW * w, to.tx + to.txW * w)
    val ty = l(from.ty + from.tyH * h, to.ty + to.tyH * h)
    val s = l(from.s, to.s)
    val sy = l(from.s * from.sy, to.s * to.sy)
    val r = l(from.r, to.r)
    val rx = l(from.rx, to.rx)
    val ry = l(from.ry, to.ry)
    val px = w * pivot.first
    val py = h * pivot.second
    m.reset()
    if (rx != 0f || ry != 0f) {
        camera.save()
        camera.rotateX(-rx)
        camera.rotateY(ry)
        camera.getMatrix(m)
        camera.restore()
        m.preTranslate(-px, -py)
        m.postTranslate(px, py)
    }
    if (r != 0f) m.postRotate(r, px, py)
    m.postScale(s, sy, px, py)
    m.postTranslate(tx, ty)
    return l(from.o, to.o).coerceIn(0f, 1f)
}

internal class ScreenTransitions(private val config: () -> StackConfig?) {
    var played = 0
        private set

    /** Number of screen transitions force-finished because they didn't end */
    var stuck = 0
        private set

    /**
     * When opening/closing screens, the Fragment reads the animation resource from setCustomAnimations via AnimationUtils.loadAnimation
     * (when RNS's onCreateAnimation/onCreateAnimator return null, which is always the case for non-sheet screens).
     * Discord's internal names (ScreenStackFragment, Fragment.onCreateAnimation …) get minified per version,
     * but Android framework methods and resource names (rns_ios_from_right_*) stay, so we hook those.
     */
    private fun hookAnimation(): XC_MethodHook.Unhook = XposedHelpers.findAndHookMethod(
        AnimationUtils::class.java,
        "loadAnimation",
        Context::class.java,
        Integer.TYPE,
        object : XC_MethodHook() {
            override fun afterHookedMethod(param: MethodHookParam) {
                try {
                    val ctx = param.args[0] as? Context ?: return
                    animationFor(ctx, param.args[1] as Int)?.let {
                        param.result = it
                        played++
                    }
                } catch (e: Throwable) {
                    // On failure, RNS's default animation as is
                }
            }
        },
    )

    /** Draw the screen as a GPU layer only while moving, to avoid stutter */
    private fun hookLayer(): XC_MethodHook.Unhook? = try {
        XposedHelpers.findAndHookMethod(
            View::class.java,
            "startAnimation",
            Animation::class.java,
            object : XC_MethodHook() {
                override fun beforeHookedMethod(param: MethodHookParam) {
                    val anim = param.args[0] as? Animation ?: return
                    if (!isOurs(anim)) return
                    val view = param.thisObject as? View ?: return
                    // Safety net: if the screen isn't drawn (covered or detached) the animation never ends,
                    // so the transition stalls and leaves a blank gray screen. Force-finish it if it hasn't ended after a while
                    // (clearAnimation sends the end notification so the Fragment completes the transition)
                    try {
                        view.postDelayed({
                            try {
                                if (view.animation === anim && !anim.hasEnded()) {
                                    view.clearAnimation()
                                    stuck++
                                }
                            } catch (e: Throwable) {
                            }
                        }, anim.duration + anim.startOffset + 400L)
                    } catch (e: Throwable) {
                    }
                    try {
                        if (view.layerType != View.LAYER_TYPE_HARDWARE) {
                            view.setLayerType(View.LAYER_TYPE_HARDWARE, null)
                            view.postDelayed({ view.setLayerType(View.LAYER_TYPE_NONE, null) }, anim.duration + anim.startOffset + 80L)
                        }
                    } catch (e: Throwable) {
                    }
                }
            },
        )
    } catch (e: Throwable) {
        null
    }

    /** Our animation (the Fragment sometimes wraps it once in an AnimationSet) */
    private fun isOurs(anim: Animation): Boolean =
        anim is PoseAnimation || (anim is AnimationSet && anim.animations.any { it is PoseAnimation })

    fun hook(): List<XC_MethodHook.Unhook> = listOfNotNull(hookAnimation(), hookLayer())

    private fun animationFor(ctx: Context, id: Int): Animation? {
        if (id == 0) return null
        val c = config() ?: return null
        val name = try {
            ctx.resources.getResourceEntryName(id)
        } catch (e: Throwable) {
            return null
        }
        if (!name.startsWith(MARKER)) return null
        val (from, to) = when (name.removePrefix(MARKER)) {
            "foreground_open" -> c.hidden to Pose.NORMAL
            "background_open" -> Pose.NORMAL to (c.under ?: Pose.NORMAL)
            "foreground_close" -> Pose.NORMAL to c.exit
            "background_close" -> (c.under ?: Pose.NORMAL) to Pose.NORMAL
            else -> return null
        }
        val curve = interpolatorFor(c.easing)
        val anim = PoseAnimation(from, to, pivotOf(c.position) ?: (0.5f to 0.5f))
        anim.duration = c.duration
        anim.interpolator = Interpolator { t -> curve.getInterpolation(t) }
        return anim
    }
}
