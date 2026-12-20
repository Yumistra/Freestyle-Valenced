package io.github.yumistra.betteranimations

import android.animation.TimeInterpolator
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Path
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.Shader
import android.os.Build
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.util.WeakHashMap

/**
 * Where message row effects that can't be read from View properties (circular reveal, blur) are shared with decoration drawing.
 * Also redraws the list every frame while effects run: when only row properties (offset/opacity) change, Android doesn't
 * redraw the list, so decorations drawn on the list canvas (mention backgrounds) stay in their old place.
 */
internal object RowFx {
    class Reveal(val cx: Float, val cy: Float, val radius: Float, val startAt: Long, val duration: Long, val interpolator: TimeInterpolator)

    val reveal = WeakHashMap<View, Reveal>()
    val blur = WeakHashMap<View, Float>()

    fun redraw(child: View) {
        (child.parent as? View)?.invalidate()
    }
}

/**
 * Makes "behind the message" backgrounds like the yellow mention highlight follow message effects.
 *
 * Discord draws this background not inside the message row but separately on the list canvas via the chat list's ItemDecoration
 * (352: l9.a → l9.b.b(Canvas, View)). That drawing only reflects the row's translation (translationY),
 * not scale, rotation or opacity. So while a message grows or fades in, the background stays at its own place and size
 * and only lines up once the effect ends.
 *
 * We find the ItemDecorations attached to the chat list and wrap the method in them that "draws one row with (Canvas, View)".
 * Only while drawing, the canvas gets that row's transform (View.getMatrix), opacity, circular reveal (clip) and blur.
 */
internal class Highlights(private val rvClass: Class<*>, private val log: (String, Throwable?) -> Unit) {
    private val done = HashSet<Class<*>>()
    private val hooked = HashSet<Method>()
    val hooks = ArrayList<XC_MethodHook.Unhook>()
    private val tmp = Matrix()
    var count = 0
        private set

    /** Once before the chat list is first drawn (decorations are attached when the list is created) */
    fun scan(list: ViewGroup) {
        for (deco in decorations(list)) {
            val cls = deco.javaClass
            if (!done.add(cls)) continue
            // (Canvas, View) → void methods on the decoration itself or its fields (drawing helpers)
            val targets = ArrayList<Method>()
            targets.addAll(drawRowMethods(cls))
            var c: Class<*>? = cls
            while (c != null && c != Any::class.java) {
                for (f in c.declaredFields) {
                    if (Modifier.isStatic(f.modifiers) || f.type.isPrimitive) continue
                    val helper = try {
                        f.isAccessible = true
                        f.get(deco)
                    } catch (e: Throwable) {
                        null
                    } ?: continue
                    if (helper is View || helper is Collection<*>) continue
                    targets.addAll(drawRowMethods(helper.javaClass))
                }
                c = c.superclass
            }
            for (m in targets) hook(m)
        }
    }

    /** The list's ArrayList field containing ItemDecorations (things that draw on the list canvas) */
    private fun decorations(list: ViewGroup): List<Any> {
        val out = ArrayList<Any>()
        var c: Class<*>? = list.javaClass
        while (c != null && c != ViewGroup::class.java) {
            for (f in c.declaredFields) {
                if (Modifier.isStatic(f.modifiers) || !java.util.ArrayList::class.java.isAssignableFrom(f.type)) continue
                val items = try {
                    f.isAccessible = true
                    f.get(list) as? java.util.ArrayList<*>
                } catch (e: Throwable) {
                    null
                } ?: continue
                for (item in items.toList()) if (item != null && isDecoration(item.javaClass)) out.add(item)
            }
            c = c.superclass
        }
        return out
    }

    /** Classes that have onDraw(Canvas, RecyclerView, State) */
    private fun isDecoration(cls: Class<*>): Boolean {
        var c: Class<*>? = cls
        while (c != null && c != Any::class.java) {
            if (c.declaredMethods.any { m -> m.parameterTypes.size == 3 && m.parameterTypes[0] == Canvas::class.java && m.parameterTypes[1].isAssignableFrom(rvClass) }) return true
            c = c.superclass
        }
        return false
    }

    private fun drawRowMethods(cls: Class<*>) = cls.declaredMethods.filter {
        !Modifier.isStatic(it.modifiers) && !Modifier.isAbstract(it.modifiers) && it.returnType == Void.TYPE &&
            it.parameterTypes.size == 2 && it.parameterTypes[0] == Canvas::class.java && it.parameterTypes[1] == View::class.java
    }

    private fun hook(m: Method) {
        if (!hooked.add(m)) return
        try {
            hooks.add(
                XposedBridge.hookMethod(
                    m,
                    object : XC_MethodHook() {
                        override fun beforeHookedMethod(param: MethodHookParam) {
                            val canvas = param.args[0] as? Canvas ?: return
                            val view = param.args[1] as? View ?: return
                            try {
                                val save = apply(canvas, view)
                                if (save < 0) return
                                param.setObjectExtra("baSave", save)
                                // Blur: capture what the helper draws separately, blur it with the same strength and composite it
                                val radius = RowFx.blur[view] ?: 0f
                                if (radius >= 0.5f && Build.VERSION.SDK_INT >= 31 && canvas.isHardwareAccelerated) {
                                    val node = nodes.getOrPut(view) { RenderNode("ba-highlight") }
                                    node.setPosition(0, 0, canvas.width.coerceAtLeast(1), canvas.height.coerceAtLeast(1))
                                    node.setRenderEffect(RenderEffect.createBlurEffect(radius, radius, Shader.TileMode.DECAL))
                                    param.setObjectExtra("baNode", node)
                                    param.args[0] = node.beginRecording()
                                    param.setObjectExtra("baCanvas", canvas)
                                }
                            } catch (e: Throwable) {
                                log("Highlight transform failed", e)
                            }
                        }

                        override fun afterHookedMethod(param: MethodHookParam) {
                            val save = param.getObjectExtra("baSave") as? Int ?: return
                            val canvas = (param.getObjectExtra("baCanvas") as? Canvas) ?: (param.args[0] as? Canvas) ?: return
                            (param.getObjectExtra("baNode") as? RenderNode)?.let { node ->
                                try {
                                    node.endRecording()
                                    canvas.drawRenderNode(node)
                                } catch (e: Throwable) {
                                }
                                param.args[0] = canvas
                            }
                            canvas.restoreToCount(save)
                        }
                    },
                ),
            )
            count++
        } catch (e: Throwable) {
            log("Failed to hook ${m.declaringClass.name}.${m.name}", e)
        }
    }

    /**
     * If the row is transforming in scale, rotation or opacity, apply the same transform to the canvas. -1 if nothing was applied.
     * The helper draws at (left + translationX, top + translationY), so remove that offset and apply the full row matrix again:
     * T(left, top) · M · T(−left − tx, −top − ty)
     */
    private fun apply(canvas: Canvas, v: View): Int {
        val transformed = v.scaleX != 1f || v.scaleY != 1f || v.rotation != 0f || v.rotationX != 0f || v.rotationY != 0f
        val faded = v.alpha < 1f
        val reveal = RowFx.reveal[v]
        val blurred = (RowFx.blur[v] ?: 0f) >= 0.5f
        if (!transformed && !faded && reveal == null && !blurred) return -1
        val save = canvas.save()
        if (transformed) {
            tmp.set(v.matrix)
            canvas.translate(v.left.toFloat(), v.top.toFloat())
            canvas.concat(tmp)
            canvas.translate(-v.left - v.translationX, -v.top - v.translationY)
        }
        val l = v.left + v.translationX
        val t = v.top + v.translationY
        if (reveal != null) {
            // Clip with the same circle as the row's circular reveal (computed with the same start time, duration and curve)
            val elapsed = SystemClock.uptimeMillis() - reveal.startAt
            val f = if (reveal.duration <= 0) 1f else (elapsed.toFloat() / reveal.duration).coerceIn(0f, 1f)
            if (f >= 1f) {
                RowFx.reveal.remove(v)
            } else {
                val r = (reveal.radius * reveal.interpolator.getInterpolation(f)).coerceAtLeast(0f)
                path.reset()
                path.addCircle(l + reveal.cx, t + reveal.cy, r, Path.Direction.CW)
                canvas.clipPath(path)
            }
        }
        if (faded) {
            canvas.saveLayerAlpha(l, t, l + v.width, t + v.height, (v.alpha.coerceIn(0f, 1f) * 255).toInt())
        }
        return save
    }

    private val path = Path()
    private val nodes = WeakHashMap<View, RenderNode>()
}
