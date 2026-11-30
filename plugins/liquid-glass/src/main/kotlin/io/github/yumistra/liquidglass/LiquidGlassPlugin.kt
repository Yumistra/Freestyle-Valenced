@file:JvmName("LiquidGlassPlugin")

package io.github.yumistra.liquidglass

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import de.robv.android.xposed.XposedHelpers
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.WeakHashMap

/**
 * Liquid Glass 의 네이티브 부분.
 * JS 가 nativeID "ogui-glass:왼위,오위,오아래,왼아래(dp)" 를 단 빈 칸에 유리를 그린다:
 *  1. 화면이 그려지기 직전(preDraw) 그 칸 뒤의 화면을 작게 녹화한다 (RenderNode, 하드웨어 그대로).
 *     유리가 깔린 창(칸의 부모: 창 내용 전체)은 녹화에서 뺀다 → 유리 뒤의 화면만 찍힌다
 *  2. 녹화본에 흐림 + 채도 + 밝기 효과 (RenderEffect, 안드로이드 12+)
 *  3. 칸 모양대로 잘라 그리고, 색 한 겹, 빛 받는 쪽 테두리, 안쪽 빛을 올린다
 * 값은 OpenGlass UI 의 liquid 재질 (packages/renderers/src/css.ts) 그대로다.
 */

/**
 * 재질. 굴절 값(두께, 굴절률, 분산, 테두리 빛, 서리)은 OpenGlass UI 의 재질 프리셋(packages/core/src/materials.ts) 그대로,
 * 흐림과 색 막은 디스코드 어두운 화면에서 뒤가 잘 비치게 맞춘 값
 */
private class Optics(
    val blur: Float, val saturation: Float, val brightness: Float, val alpha: Float,
    val thickness: Float, val ior: Float, val dispersion: Float, val edgeStrength: Float, val frost: Float,
)

private val MATERIALS = mapOf(
    "clear" to Optics(1.5f, 1.5f, 1.08f, 0.03f, 0.78f, 1.5f, 0.018f, 0.54f, 0.04f),
    "regular" to Optics(6f, 1.5f, 1.08f, 0.08f, 0.62f, 1.46f, 0.012f, 0.46f, 0.24f),
    "frosted" to Optics(16f, 1.4f, 1.08f, 0.16f, 0.44f, 1.4f, 0.006f, 0.36f, 0.66f),
)

/**
 * OpenGlass 의 WebGL 굴절 셰이더(packages/renderers/src/webgl.ts)를 안드로이드 AGSL 로 옮긴 것.
 * 둥근 사각형의 거리장(SDF)으로 가장자리일수록 뒤 화면을 바깥쪽에서 끌어와 물방울처럼 휘게 하고,
 * 빨강, 초록, 파랑을 조금씩 다르게 휘어 가장자리에 무지개 번짐(분산), 가장자리 빛띠와 프레넬 반사를 더한다.
 * 여기에 왼쪽 위에서 비치는 반사광과 누른 자리의 빛을 더했다
 */
private const val GLASS_SHADER = """
uniform shader bg;
uniform float2 size;
uniform float radius;
uniform float4 radii;
uniform float2 origin;
uniform float inv;
uniform float dens;
uniform float4 optics;
uniform float2 surface;
uniform float4 tint;
uniform float3 touch;
uniform float4 lim;
uniform float4 rim;

float sdRR(float2 p, float2 h, float r) {
    float2 q = abs(p) - h + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

half4 samp(float2 screen, float frost) {
    float2 uv = clamp(screen * inv, lim.xy, lim.zw);
    half4 c = bg.eval(uv);
    if (frost < 0.01) return c;
    float t = mix(0.0, 2.4, frost);
    half4 taps = bg.eval(clamp(uv + float2(t, 0.0), lim.xy, lim.zw)) + bg.eval(clamp(uv - float2(t, 0.0), lim.xy, lim.zw)) + bg.eval(clamp(uv + float2(0.0, t), lim.xy, lim.zw)) + bg.eval(clamp(uv - float2(0.0, t), lim.xy, lim.zw));
    return mix(c, (c * 2.0 + taps) / 6.0, half(frost));
}

half4 main(float2 xy) {
    float2 h = max(size * 0.5, float2(1.0));
    float2 p = xy - h;
    float mh = max(min(h.x, h.y), 1.0);
    // 모서리마다 다른 둥글기 (radii: 왼쪽 위, 오른쪽 위, 오른쪽 아래, 왼쪽 아래). 음수면 radius 하나로
    float rc = radius;
    if (radii.x >= 0.0) rc = p.x < 0.0 ? (p.y < 0.0 ? radii.x : radii.w) : (p.y < 0.0 ? radii.y : radii.z);
    float r = clamp(rc, 0.0, mh);
    float d = sdRR(p, h, r);
    if (d > 1.5) return half4(0.0);
    float mask = 1.0 - smoothstep(-1.0, 1.0, d);
    float depth = clamp(-d / mh, 0.0, 1.0);
    float edge = pow(1.0 - depth, 1.35);
    float s = 0.75;
    float2 g = float2(sdRR(p + float2(s, 0.0), h, r) - sdRR(p - float2(s, 0.0), h, r),
                      sdRR(p + float2(0.0, s), h, r) - sdRR(p - float2(0.0, s), h, r));
    g = g / max(length(g), 0.0001);
    float power = ((optics.y - 1.0) / optics.y) * optics.x;
    float2 disp = g * edge * power * mh * 0.48;
    float spread = optics.z * 7.5;
    float2 at = origin + xy;
    float red = samp(at + disp * (1.0 + spread), surface.y).r;
    float green = samp(at + disp, surface.y).g;
    float blue = samp(at + disp * (1.0 - spread), surface.y).b;
    float3 col = float3(red, green, blue);
    float band = exp(-abs(d) / (2.8 * dens));
    float fresnel = pow(clamp(edge, 0.0, 1.0), 4.0);
    float hi = clamp((band * 0.34 + fresnel * 0.16) * surface.x, 0.0, 0.48);
    // 반사: 왼쪽 위에서 오는 빛이 그쪽 가장자리에 맺히고, 반대쪽에는 약하게 되비친다
    float2 L = normalize(float2(-0.55, -0.85));
    float facing = dot(g, L);
    // 반사: 가장자리 빛띠를 조금 넓게 (얇으면 반사가 거의 안 보인다)
    float wide = exp(-abs(d) / (6.0 * dens));
    hi += (pow(max(facing, 0.0), 2.0) * 0.6 + pow(max(-facing, 0.0), 3.0) * 0.2) * wide * surface.x * 1.4;
    // 위쪽에 비치는 넓고 옅은 하늘빛 (유리 윗면 반사)
    float top = clamp(1.0 - xy.y / max(size.y, 1.0), 0.0, 1.0);
    hi += pow(top, 3.0) * 0.07 * mask;
    // 빛 띠는 칸의 테두리 색을 따른다 (파란 테두리면 파란 빛)
    col += hi * mix(float3(1.0), rim.rgb, rim.a);
    col = mix(col, float3(dot(col, float3(0.2126, 0.7152, 0.0722))), surface.y * 0.08);
    // 색 막 (버튼은 버튼 색)
    col = mix(col, tint.rgb, tint.a);
    // 누른 자리에 모이는 빛
    if (touch.z > 0.001) {
        float rr = clamp(mh * 1.4, 24.0 * dens, 90.0 * dens);
        float k = exp(-dot(xy - touch.xy, xy - touch.xy) / (rr * rr));
        col += k * 0.14 * touch.z;
        col += band * 0.15 * touch.z;
    }
    return half4(half3(col) * half(mask), half(mask));
}
"""

@Volatile private var glassOn = true
@Volatile private var optics = MATERIALS.getValue("regular")
@Volatile private var lastError: String? = null
@Volatile private var frames = 0L

/** 녹화 중에는 유리를 그리지 않는다 (유리가 자기 녹화본을 그리지 않게) */
@Volatile private var capturing = false
private val glassViews: MutableSet<View> = Collections.newSetFromMap(WeakHashMap())
/** 아래 창(시트) 유리. 나머지는 버튼 유리 */
private val sheetGlass: MutableSet<View> = Collections.newSetFromMap(WeakHashMap())
private val controllers = WeakHashMap<View, Controller>()
/** 유리 창 → 그 창의 유리 칸 (누름 반응) */
private val panes = WeakHashMap<View, View>()
private val pl = IntArray(2)
private val gl = IntArray(2)
private var nativeIdKey = 0
/** 지금 손가락이 누르고 있는 유리 */
private var held: WeakReference<View>? = null
private var downX = 0f
private var heldModel: WeakReference<View>? = null
private var downY = 0f

private fun dp(v: View, x: Float) = x * v.resources.displayMetrics.density

/**
 * 유리가 깔린 창 전체 (유리 칸과 그 위 내용): 유리 칸과 크기가 거의 같은 가장 바깥 조상.
 * 녹화에서 이걸 빼야 유리에 창 자신의 글자가 비치지 않는다
 */
private fun paneOf(v: View): View {
    val tol = dp(v, 6f)
    var best: View = v
    var p = v.parent as? View
    var n = 0
    while (p != null && n++ < 12) {
        if (Math.abs(p.width - v.width) > tol || Math.abs(p.height - v.height) > tol) break
        best = p
        p = p.parent as? View
    }
    // 크기가 같은 조상이 없으면 바로 위 부모 (배경 칸과 내용이 형제로 들어 있는 곳)
    return if (best === v) (v.parent as? View ?: v) else best
}

/**
 * root 부터 pane 까지 내려가며 pane 보다 먼저(뒤에) 그려지는 것만 그린다.
 * 각 단계에서 pane 을 품은 자식 앞의 형제들은 통째로 그리고, 그 자식 안으로 들어간다. pane 과 그 뒤(위)는 그리지 않는다.
 * (디스코드의 그림 목록(display list)을 건드리지 않고 새로 그리기만 해서, 실제 화면에는 영향이 없다)
 */
private fun drawBehind(c: Canvas, root: View, pane: View) {
    val chain = ArrayList<View>()
    var v: View? = pane
    while (v != null) {
        chain.add(0, v)
        if (v === root) break
        v = v.parent as? View
    }
    if (chain.firstOrNull() !== root) return
    root.background?.draw(c)
    var i = 0
    while (i < chain.size - 1) {
        val g = chain[i] as? ViewGroup ?: return
        val next = chain[i + 1]
        for (k in 0 until g.childCount) {
            val ch = g.getChildAt(k)
            if (ch === next) break
            if (ch.visibility != View.VISIBLE || ch.alpha <= 0f) continue
            // 창 뒤를 어둡게 덮는 막 (backdrop): 화면을 거의 다 덮는 빈 칸. 이걸 빼야 유리 너머가 밝게 비친다
            if (ch is ViewGroup && ch.childCount == 0 && ch.width >= root.width * 0.9f && ch.height >= root.height * 0.5f) continue
            if (ch !is ViewGroup && ch.background != null && ch.width >= root.width * 0.9f && ch.height >= root.height * 0.5f) continue
            val sc = c.save()
            place(c, g, ch)
            if (ch.alpha < 1f) c.saveLayerAlpha(0f, 0f, ch.width.toFloat(), ch.height.toFloat(), (ch.alpha * 255).toInt())
            ch.draw(c)
            c.restoreToCount(sc)
        }
        if (next === pane) return
        place(c, g, next)
        next.background?.draw(c)
        i++
    }
}

/** 부모 좌표에서 자식 좌표로 */
private fun place(c: Canvas, parent: ViewGroup, ch: View) {
    c.translate((ch.left - parent.scrollX).toFloat(), (ch.top - parent.scrollY).toFloat())
    val m = ch.matrix
    if (!m.isIdentity) c.concat(m)
}

/**
 * 유리 창 안의 넓은 배경 (창 바탕, 카드, 줄) 을 반투명하게 해서 유리가 비치게 한다.
 * 버튼, 아이콘 같은 작은 것은 그대로. 한 번 바꾼 배경은 다시 바꾸지 않는다 (0.5초에 한 번만 훑는다)
 */
private val seen: MutableSet<Drawable> = Collections.newSetFromMap(WeakHashMap())
private val lastScan = WeakHashMap<View, Long>()
@Volatile private var contentAlpha = 0.45f
/** 비침 처리한 배경 수, 창 바탕으로 본 배경의 종류 (테스트 로그용) */
@Volatile private var faded = 0
private val filtered: MutableSet<Drawable> = Collections.newSetFromMap(WeakHashMap())
/** 투명하게 만든 배경을 원래대로 (버튼 색이 바뀌었는지 다시 볼 때) */
private fun unfade(bg: Drawable) {
    try { bg.alpha = 255 } catch (_: Throwable) {}
    if (filtered.remove(bg)) try { bg.colorFilter = null } catch (_: Throwable) {}
}
@Volatile private var surfaceKinds = ""
private fun fade(bg: Drawable, a: Float) {
    val want = (a * 255).toInt()
    // mutate() 는 쓰지 않는다: RN 배경(LayerDrawable)을 mutate 하면 안쪽 그림이 두 주인을 갖게 돼서
    // 그리는 스레드(RenderThread)가 죽는다. 뷰마다 따로 만든 배경이라 그대로 바꿔도 된다
    try {
        bg.alpha = want
    } catch (_: Throwable) {
    }
    // RN 배경처럼 alpha 를 무시하는 것은 색 필터로 알파를 곱한다 (결과 = 원래 색 × a)
    val took = try { bg.alpha == want } catch (_: Throwable) { false }
    if (!took) try {
        bg.colorFilter = android.graphics.PorterDuffColorFilter(Color.argb(want, 0, 0, 0), android.graphics.PorterDuff.Mode.DST_IN)
        filtered.add(bg)
    } catch (_: Throwable) {
    }
    faded++
}

/**
 * 유리 창 안의 배경을 비치게 한다.
 * 창을 거의 다 덮는 바탕 (디스코드 시트의 바탕 판, 여러 겹일 수 있다) 은 아예 투명하게, 그보다 작은 넓은 카드와 줄은 반투명하게.
 * 겹겹이 반투명이면 겹칠수록 다시 진해져서 유리가 안 보인다. 버튼, 아이콘 같은 작은 것은 그대로
 */
@Volatile private var tree = ""
private fun describe(v: View): String {
    val bg = v.background
    return "${v.javaClass.simpleName} ${v.width}x${v.height} a${"%.2f".format(v.alpha)}" +
        (if (v is ViewGroup) " kids${v.childCount}" else "") +
        (if (bg != null) " bg=${bg.javaClass.simpleName}/${try { bg.alpha } catch (_: Throwable) { -1 }}" else "") +
        (if (v.foreground is GlassDrawable) " GLASS" else "")
}

/** 테스트 로그: 루트에서 유리 창까지, 그리고 창 안에서 배경이 있는 칸 */
private fun dumpTree(root: View, pane: View) {
    val sb = StringBuilder()
    val chain = ArrayList<View>()
    var v: View? = pane
    while (v != null) { chain.add(0, v); if (v === root) break; v = v.parent as? View }
    sb.append("root ${root.width}x${root.height}\n")
    for (i in chain.indices) {
        val g = chain[i]
        sb.append("  ".repeat(Math.min(i, 12))).append(if (g === pane) "PANE " else "> ").append(describe(g)).append('\n')
        if (g is ViewGroup && g !== pane && i + 1 < chain.size) for (k in 0 until g.childCount) {
            val ch = g.getChildAt(k)
            if (ch === chain[i + 1]) break
            sb.append("  ".repeat(Math.min(i, 12))).append("  behind: ").append(describe(ch)).append('\n')
        }
    }
    fun walk(x: View, d: Int) {
        if (d > 30 || sb.length > 6000) return
        if (x !== pane && (x.background != null || x.foreground is GlassDrawable)) sb.append("    ".repeat(1)).append("in pane d$d: ").append(describe(x)).append('\n')
        if (x is ViewGroup) for (k in 0 until x.childCount) walk(x.getChildAt(k), d + 1)
    }
    walk(pane, 0)
    tree = sb.toString()
}

private fun seeThrough(pane: View, glass: View) {
    val now = System.currentTimeMillis()
    if (now - (lastScan[pane] ?: 0L) < 500) return
    lastScan[pane] = now
    if (synchronized(glassViews) { glass in sheetGlass }) try { dumpTree(pane.rootView, pane) } catch (t: Throwable) { tree = "dump: $t" }
    val minW = pane.width * 0.6f
    fun walk(v: View, depth: Int) {
        if (depth > 40 || v === glass) return
        val bg = v.background
        if (bg != null && v !== pane && v.width >= minW && bg !in seen) {
            seen.add(bg)
            val surface = v.width >= pane.width * 0.9f && v.height >= pane.height * 0.6f
            if (surface && surfaceKinds.length < 200) surfaceKinds += (if (surfaceKinds.isEmpty()) "" else ", ") + bg.javaClass.simpleName
            // 시트 안의 넓은 바탕 (반응 보기의 머리줄, 목록 바탕 등) 은 다 투명하게: 유리 시트 하나만 보이게
            fade(bg, 0f)
            v.invalidate()
        }
        if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i), depth + 1)
    }
    walk(pane, 0)
}

/**
 * 창(루트 뷰) 하나에 하나: 그리기 직전에 유리 뒤 화면을 작게(1/4) 찍어 그림(Bitmap)으로 만든다.
 * 시트가 열려 있으면 시트 아래만, 아니면 화면 전체.
 * 녹화본(RenderNode)을 유리가 바로 그리면, 녹화본 안에 그 유리가 다시 들어가 RenderThread 가 끝없이 돌다 죽는다.
 * 그래서 따로 된 렌더러(HardwareRenderer)로 그림 한 장에 그려 두고, 유리는 그 그림만 읽는다 (고리가 생기지 않는다)
 */
private class Controller(root: View) : ViewTreeObserver.OnPreDrawListener {
    val root = WeakReference(root)
    val scale = 4f
    val node: RenderNode? = if (Build.VERSION.SDK_INT >= 31) RenderNode("ogui-backdrop") else null
    var w = 0
    var h = 0
    var effectKey: Optics? = null
    var lastCapture = 0L
    var lastRecheck = 0L
    private var pending = false
    private val pendingPos = HashMap<GlassDrawable, FloatArray>()
    private val rl = IntArray(2)
    private val vl = IntArray(2)
    private var renderer: android.graphics.HardwareRenderer? = null
    private var reader: android.media.ImageReader? = null
    private var held: android.media.Image? = null
    private var held2: android.media.Image? = null
    /** 가장 최근에 찍힌 뒤 화면 (1/4 크기) */
    @Volatile var shot: android.graphics.Bitmap? = null
    @Volatile var shotShader: android.graphics.BitmapShader? = null
    /** 시트를 찍은 그림인지 (시트 아래만 찍었는지) */
    @Volatile var shotSheet = false
    /** 새 그림이 와서 유리를 다시 그리게 한 프레임은 다시 찍지 않는다 (끝없이 찍지 않게) */
    private var selfFrame = false

    private fun setup(sw: Int, sh: Int) {
        release()
        val rd = android.media.ImageReader.newInstance(sw, sh, PixelFormat.RGBA_8888, 5,
            android.hardware.HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE or android.hardware.HardwareBuffer.USAGE_GPU_COLOR_OUTPUT)
        rd.setOnImageAvailableListener({ r ->
            try {
                val img = r.acquireLatestImage() ?: return@setOnImageAvailableListener
                val hb = img.hardwareBuffer
                val bmp = if (hb != null) android.graphics.Bitmap.wrapHardwareBuffer(hb, android.graphics.ColorSpace.get(android.graphics.ColorSpace.Named.SRGB)) else null
                hb?.close()
                if (bmp == null) {
                    img.close()
                    return@setOnImageAvailableListener
                }
                // 바로 전 그림은 아직 화면에 그려지는 중일 수 있어서 하나 더 늦게 돌려준다
                // (일찍 돌려주면 그 자리에 다음 그림이 그려지는 도중의 것이 유리에 비쳐 번쩍인다)
                held2?.close()
                held2 = held
                held = img
                shot = bmp
                shotShader = android.graphics.BitmapShader(bmp, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
                shots++
                for ((d, pos) in pendingPos) d.shotPos = pos
                pendingPos.clear()
                pending = false
                selfFrame = true
                val rt = this.root.get()
                synchronized(glassViews) { for (v in glassViews) if (v.rootView === rt) v.foreground?.invalidateSelf() }
            } catch (t: Throwable) {
                lastError = "shot: $t"
            }
        }, android.os.Handler(android.os.Looper.getMainLooper()))
        val hr = android.graphics.HardwareRenderer()
        hr.setSurface(rd.surface)
        hr.setContentRoot(node)
        hr.isOpaque = false
        reader = rd
        renderer = hr
    }

    fun release() {
        try { renderer?.destroy() } catch (_: Throwable) {}
        try { reader?.close() } catch (_: Throwable) {}
        try { held?.close() } catch (_: Throwable) {}
        try { held2?.close() } catch (_: Throwable) {}
        held2 = null
        renderer = null
        reader = null
        held = null
    }

    override fun onPreDraw(): Boolean {
        val r = root.get() ?: return true
        val n = node ?: return true
        if (!glassOn) return true
        if (selfFrame) {
            selfFrame = false
            return true
        }
        val live = synchronized(glassViews) { glassViews.filter { it.isAttachedToWindow && it.rootView === r && it.isShown && it.width > 0 } }
        val now0 = System.currentTimeMillis()
        val rtMode = realtime
        // 버튼 색이 바뀌었는지 (고른 채널이 바뀌면 그 줄에 색이 옮겨 간다) 0.6초마다 화면에 보이는 버튼만 다시 본다
        if (now0 - lastRecheck > 600) {
            lastRecheck = now0
            val ps = synchronized(probes) { probes.filter { it.isAttachedToWindow && it.rootView === r && it.isShown } }
            for (pv in ps.take(60)) try { recheck(pv) } catch (_: Throwable) {}
        }
        if (live.isEmpty()) return true
        // RN 이 버튼 배경을 새로 만들면 (누름, 켜고 끄기 애니메이션) 그 프레임에 바로 다시 투명하게.
        // 0.6초 뒤에 하면 그사이 원래 색이 보였다 사라지며 번쩍인다
        for (v in live) {
            val d = v.foreground as? GlassDrawable ?: continue
            val t = d.target ?: continue
            val bg = t.background ?: continue
            // 같은 배경의 색만 바뀌는 경우 (스위치 켜고 끄기): 배경 안의 색 값을 바로 읽는다
            if (bg === d.fadedBg) {
                val c = readColor(bg)
                if (c != null && c != d.lastColor) {
                    d.lastColor = c
                    // 색이 바뀔 때 디스코드가 바깥 배경은 그대로 두고 안쪽 그림만 새로 끼운다.
                    // 새로 끼운 안쪽은 불투명해서 다시 투명하게 해야 한다 (안 하면 다음에 누를 때까지 원래 색이 그대로 보인다)
                    fade(bg, 0f)
                    t.invalidate()
                    if (Color.alpha(c) < 40) { unfade(bg); if (!d.off) { d.off = true; d.clearBackdrop(); d.invalidateSelf() } }
                    else { d.tint = c; d.off = false; d.invalidateSelf() }
                }
                continue
            }
            if (bg !== d.fadedBg) {
                d.fadedBg = bg
                try {
                    unfade(bg)
                    val smp = sampleBg(t)
                    if (smp != null) {
                        learnColor(bg, smp.first)
                        d.lastColor = readColor(bg)
                        d.tint = smp.first
                        d.off = false
                        d.invalidateSelf()
                    } else { d.off = true; d.clearBackdrop() }
                } catch (_: Throwable) {}
                fade(bg, 0f)
            }
        }
        try {
            val sheet = synchronized(glassViews) { live.lastOrNull { it in sheetGlass } }
            for (v in live) if (v !== sheet) seeThrough(paneOf(v), v)
            if (rtMode) {
                // 실시간이면 찍을 필요가 없다
                if (sheet != null) seeThrough(paneOf(sheet), sheet)
                return true
            }
            val now = System.currentTimeMillis()

            // 시트가 없으면 화면이 바뀌는 동안에도 초당 20번까지만 (배터리)
            if (sheet == null && now - lastCapture < 50) return true
            // 찍은 그림이 아직 안 왔으면 기다린다: 한 번 찍을 때마다 그림 한 장이 와야 그 순간 유리 자리를 맞출 수 있다
            if (pending && now - lastCapture < 250) return true
            lastCapture = now
            val sw = Math.max(1, (r.width / scale).toInt())
            val sh = Math.max(1, (r.height / scale).toInt())
            if (sw != w || sh != h || renderer == null) {
                n.setPosition(0, 0, sw, sh)
                w = sw
                h = sh
                setup(sw, sh)
            }
            val c = n.beginRecording(sw, sh)
            capturing = true
            try {
                c.scale(1f / scale, 1f / scale)
                if (sheet != null) drawBehind(c, r, paneOf(sheet)) else r.draw(c)
            } finally {
                capturing = false
                n.endRecording()
            }
            val o = optics
            if (effectKey !== o) {
                effectKey = o
                val radius = Math.max(0.5f, dp(r, o.blur) / scale)
                val cm = ColorMatrix().apply { setSaturation(o.saturation) }
                val b = o.brightness
                cm.postConcat(ColorMatrix(floatArrayOf(b, 0f, 0f, 0f, 0f, 0f, b, 0f, 0f, 0f, 0f, 0f, b, 0f, 0f, 0f, 0f, 0f, 1f, 0f)))
                n.setRenderEffect(RenderEffect.createColorFilterEffect(ColorMatrixColorFilter(cm), RenderEffect.createBlurEffect(radius, radius, Shader.TileMode.CLAMP)))
            }
            // 찍는 동안만 유리 칸을 투명하게 (syncAndDraw 는 값을 넘겨받을 때까지 기다리니, 끝나면 바로 되돌려도 된다)
            val layers = live.mapNotNull { (it.foreground as? GlassDrawable)?.layer }
            for (l in layers) l.setAlpha(0f)
            try {
                renderer?.createRenderRequest()?.setWaitForPresent(false)?.syncAndDraw()
            } finally {
                for (l in layers) l.setAlpha(1f)
            }
            shotSheet = sheet != null
            // 찍은 순간 각 유리의 자리. 그림이 늦게 오는 동안 목록이 움직여도 유리는 자기 뒤였던 곳을 비춘다
            // (안 그러면 끄는 동안 옆 줄의 글자가 유리 뒤로 미끄러져 들어와 번쩍인다)
            pendingPos.clear()
            r.getLocationInWindow(rl)
            for (v in live) {
                val d = v.foreground as? GlassDrawable ?: continue
                v.getLocationInWindow(vl)
                pendingPos[d] = floatArrayOf((vl[0] - rl[0]).toFloat(), (vl[1] - rl[1]).toFloat())
            }
            pending = true
            frames++
            if (sheet != null) seeThrough(paneOf(sheet), sheet)
        } catch (t: Throwable) {
            capturing = false
            lastError = "capture: $t"
        }
        return true
    }
}

@Volatile private var shots = 0L

/**
 * 배경 그림 안에서 색 값이 들어 있는 곳 (배경 종류마다 한 번 찾아 둔다). 디스코드 코드는 이름이 섞여 있어서
 * 그려서 잰 색과 같은 정수 값을 가진 칸을 찾아 그 길을 기억한다
 */
private val colorPaths = HashMap<Class<*>, List<java.lang.reflect.Field>>()
private val colorMiss = HashSet<Class<*>>()

private fun sameColor(a: Int, b: Int) =
    Math.abs(Color.red(a) - Color.red(b)) <= 2 && Math.abs(Color.green(a) - Color.green(b)) <= 2 &&
        Math.abs(Color.blue(a) - Color.blue(b)) <= 2 && Math.abs(Color.alpha(a) - Color.alpha(b)) <= 4

private fun fieldsOf(c: Class<*>): List<java.lang.reflect.Field> {
    val out = ArrayList<java.lang.reflect.Field>()
    var k: Class<*>? = c
    while (k != null && k != Any::class.java && !k.name.startsWith("android.graphics.drawable.Drawable")) {
        for (f in k.declaredFields) if (!java.lang.reflect.Modifier.isStatic(f.modifiers)) { f.isAccessible = true; out.add(f) }
        k = k.superclass
    }
    return out
}

private fun learnColor(bg: Drawable, color: Int) {
    val cls = bg.javaClass
    if (colorPaths.containsKey(cls) || colorMiss.contains(cls)) return
    fun search(o: Any, depth: Int, path: List<java.lang.reflect.Field>): List<java.lang.reflect.Field>? {
        for (f in fieldsOf(o.javaClass)) {
            try {
                if (f.type == Int::class.javaPrimitiveType) {
                    if (sameColor(f.getInt(o), color)) return path + f
                } else if (depth < 2 && !f.type.isPrimitive && f.type != String::class.java) {
                    val x = f.get(o) ?: continue
                    if (x is Drawable || x.javaClass.name.startsWith("com.facebook") || x.javaClass.`package`?.name?.length ?: 0 <= 2) {
                        search(x, depth + 1, path + f)?.let { return it }
                    }
                    if (x is Array<*>) for (e in x) if (e is Drawable) search(e, depth + 1, path + f)?.let { _ -> }
                }
            } catch (_: Throwable) {}
        }
        return null
    }
    val p = try { search(bg, 0, emptyList()) } catch (_: Throwable) { null }
    if (p != null) colorPaths[cls] = p else colorMiss.add(cls)
}

private fun readColor(bg: Drawable): Int? {
    val p = colorPaths[bg.javaClass] ?: return null
    return try {
        var o: Any = bg
        for (i in 0 until p.size - 1) o = p[i].get(o) ?: return null
        p.last().getInt(o)
    } catch (_: Throwable) { null }
}

/**
 * 모델 단계 유리: 리액트 네이티브가 칸에 배경색과 모서리 둥글기를 넣는 바로 그 함수(ReactViewManager)를 가로챈다.
 * 둥글고 색이 있는 칸이면 배경색은 투명으로 바꿔 넣고, 그 색을 유리 색으로 써서 칸 자체에 실시간 유리를 단다.
 * 화면을 훑거나 그림을 찍어 재지 않는다 (색, 둥글기, 크기가 바뀔 때만 다시 만든다).
 * 디스코드 화면이든 플러그인이 만든 화면이든 리액트 네이티브 칸이면 다 해당된다
 */
private class ModelGlass(v: View) {
    val view = WeakReference(v)
    var color = 0
    /** dp 값: 전체, 왼쪽 위, 오른쪽 위, 오른쪽 아래, 왼쪽 아래 (NaN 은 안 정함) */
    val corner = floatArrayOf(Float.NaN, Float.NaN, Float.NaN, Float.NaN, Float.NaN)
    var on = false
    var border = false
    var opacity = 1f
    var listening = false
    val borderW = FloatArray(5)
    var press = 0f
    var tx = 0f
    var ty = 0f
    var held = false
    var anim: android.animation.ValueAnimator? = null
    private var key: String? = null
    private val sh: android.graphics.RuntimeShader? = try { android.graphics.RuntimeShader(GLASS_SHADER) } catch (t: Throwable) { lastError = "shader: $t"; null }
    // 크기만이 아니라 자리가 바뀌어도 다시 본다: 목록에서 다시 쓰는 칸은 크기는 같고 자리만 바뀐다 (플러그인 목록, 설정 줄)
    val listener = View.OnLayoutChangeListener { x, l, t, r, b, ol, ot, or, ob ->
        if (r - l != or - ol || b - t != ob - ot || l != ol || t != ot) { decide(x); push() }
    }
    var borderColor: Int? = null
    var nested = false
    var why = "?"

    fun radiusPx(i: Int, v: View): Float {
        val c = if (!corner[i].isNaN()) corner[i] else if (!corner[0].isNaN()) corner[0] else 0f
        // -1000 아래는 퍼센트 ("50%" 동그라미): 짧은 변 기준
        if (c <= -1000f) return Math.min(v.width, v.height) * (-(c + 1000f)) / 100f
        return dp(v, c)
    }

    fun push() {
        val v = view.get() ?: return
        if (!on) {
            if (key != null) { if (nodeBackdropMethod == null) setBackdrop(v, null) else nodeBackdrop(null); key = null; v.invalidate() }
            return
        }
        val s = sh ?: return
        val w = v.width.toFloat()
        val h = v.height.toFloat()
        if (w <= 0f || h <= 0f) return
        val o = optics
        val k = "${w.toInt()},${h.toInt()},$color,${(press * 40).toInt()},${(tx / 4).toInt()},${(ty / 4).toInt()},${System.identityHashCode(o)},${corner.joinToString()},$borderColor"
        if (k == key) return
        key = k
        val dens = v.resources.displayMetrics.density
        s.setFloatUniform("size", w, h)
        s.setFloatUniform("radius", radiusPx(0, v))
        s.setFloatUniform("radii", radiusPx(1, v), radiusPx(2, v), radiusPx(3, v), radiusPx(4, v))
        s.setFloatUniform("origin", 0f, 0f)
        s.setFloatUniform("inv", 1f)
        s.setFloatUniform("lim", 0.5f, 0.5f, w - 0.5f, h - 0.5f)
        s.setFloatUniform("dens", dens)
        s.setFloatUniform("optics", o.thickness, o.ior, o.dispersion, 0f)
        s.setFloatUniform("surface", o.edgeStrength, o.frost)
        val dm = v.resources.displayMetrics
        val a = (Color.alpha(color) / 255f) * (tintStrength(color, o, w * h > dm.widthPixels * dm.heightPixels * 0.12f) + if (Math.min(w, h) < dp(v, 40f)) 0.2f else 0f)
        s.setFloatUniform("tint", Color.red(color) / 255f, Color.green(color) / 255f, Color.blue(color) / 255f, a.coerceIn(0f, 0.85f))
        s.setFloatUniform("touch", tx, ty, press)
        val bc = borderColor
        if (bc != null && Color.alpha(bc) > 20) s.setFloatUniform("rim", Color.red(bc) / 255f, Color.green(bc) / 255f, Color.blue(bc) / 255f, 0.85f)
        else s.setFloatUniform("rim", 0f, 0f, 0f, 0f)
        val cm = ColorMatrix().apply { setSaturation(o.saturation) }
        val bb = o.brightness
        cm.postConcat(ColorMatrix(floatArrayOf(bb, 0f, 0f, 0f, 0f, 0f, bb, 0f, 0f, 0f, 0f, 0f, bb, 0f, 0f, 0f, 0f, 0f, 1f, 0f)))
        val br = Math.max(0.5f, o.blur * dens)
        val inner = RenderEffect.createColorFilterEffect(ColorMatrixColorFilter(cm), RenderEffect.createBlurEffect(br, br, Shader.TileMode.CLAMP))
        val first = !hasFx
        node.setPosition(0, 0, w.toInt(), h.toInt())
        if (first || recW != w.toInt() || recH != h.toInt()) {
            // 비어 있지 않게 투명한 사각형 하나 (빈 칸은 그리지 않고 건너뛸 수 있다)
            val c = node.beginRecording(w.toInt(), h.toInt())
            // 완전 투명은 그래픽 엔진이 "그릴 것 없음" 으로 보고 칸째 건너뛴다 (뒤 화면 효과도 같이 빠진다): 거의 안 보이는 점 하나
            c.drawRect(0f, 0f, w, h, dotPaint)
            node.endRecording()
            recW = w.toInt()
            recH = h.toInt()
        }
        val fx = RenderEffect.createChainEffect(RenderEffect.createRuntimeShaderEffect(s, "bg"), inner)
        if (nodeBackdropMethod == null) { setBackdrop(v, fx); return }
        nodeBackdrop(fx)
        // 칸의 그림 목록에 이 유리 칸을 넣으려면 한 번 다시 그려야 한다 (효과만 바뀔 때는 필요 없다)
        if (first) v.invalidate()
    }

    /**
     * 유리는 칸 자신이 아니라 칸 안에 그리는 작은 그림 칸(RenderNode)에 단다. 칸 자신에 달면 칸이 움직일 때(이동, 크기)
     * 유리가 원래 자리에 남지만, 안에 그린 그림 칸은 칸의 움직임을 그대로 따라간다
     */
    val node = RenderNode("ogui-model")
    private val dotPaint = Paint().apply { color = Color.argb(1, 0, 0, 0) }
    private var recW = -1
    private var recH = -1
    var hasFx = false
    fun nodeBackdrop(e: RenderEffect?) {
        hasFx = e != null
        try {
            nodeBackdropMethod?.invoke(node, e)
        } catch (t: Throwable) {
            lastError = "node backdrop: $t"
        }
    }

    fun touch(down: Boolean, x: Float, y: Float) {
        held = down
        tx = x
        ty = y
        anim?.cancel()
        anim = android.animation.ValueAnimator.ofFloat(press, if (down) 1f else 0f).apply {
            duration = if (down) 160 else 420
            addUpdateListener { press = it.animatedValue as Float; push() }
            start()
        }
    }

    fun follow(x: Float, y: Float) {
        tx = x
        ty = y
        push()
    }
}

private val models = WeakHashMap<View, ModelGlass>()

/** 유리 칸 목록 복사 (도는 중에 칸이 생기거나 사라지면 다시: 통화 화면처럼 칸이 자주 바뀌는 곳에서 로그가 깨지던 문제) */
private fun modelEntries(): List<Map.Entry<View, ModelGlass>> {
    repeat(6) {
        try {
            val out = ArrayList<Map.Entry<View, ModelGlass>>()
            synchronized(models) { for (e in models.entries) { val k = e.key ?: continue; out.add(java.util.AbstractMap.SimpleEntry(k, e.value)) } }
            return out
        } catch (_: ConcurrentModificationException) {}
    }
    return emptyList()
}
private val settleRuns = WeakHashMap<View, Runnable>()
private val gradients = WeakHashMap<View, Boolean>()
private val gradientFaded = WeakHashMap<View, Float>()

/** 큰 그라데이션 바탕 (자식 없는 배경 층) 만 반투명하게 */
private fun gradientAlpha(v: View) {
    val dm = v.resources.displayMetrics
    val big = v.width >= dm.widthPixels * 0.6f && v.height >= dm.heightPixels * 0.2f
    val layer = v !is ViewGroup || v.childCount == 0
    // 화면 위, 아래 가장자리에 깔린 어두운 그라데이션 (입력칸이나 안내 막대 뒤, 머리줄 아래) 은 아예 숨겨서 뒤가 비치게
    var edge = false
    if (layer && v.width >= dm.widthPixels * 0.9f && v.isAttachedToWindow) {
        v.getLocationOnScreen(barLoc)
        edge = barLoc[1] + v.height > dm.heightPixels * 0.75f || barLoc[1] < dm.heightPixels * 0.2f
    }
    val want = glassOn && modelOn && (big || edge) && layer
    val was = gradientFaded[v]
    if (want && was == null) {
        gradientFaded[v] = v.alpha
        v.alpha = if (edge && !big) 0f else v.alpha * 0.5f
    } else if (!want && was != null) {
        gradientFaded.remove(v)
        v.alpha = was
    }
}
@Volatile private var modelOn = false
@Volatile private var modelCount = 0
private var setBgMethod: java.lang.reflect.Member? = null
private var bgManager: Any? = null

/** 이 칸을 유리로 할지 정하고, 바뀌면 실제 배경색을 맞춰 넣는다 */
private fun decide(v: View) {
    val m = models[v] ?: return
    if (!m.listening) {
        m.listening = true
        v.addOnLayoutChangeListener(m.listener)
    }
    var anyR = m.corner.any { !it.isNaN() && (it > 0f || it < -1000f) }
    // 모서리를 바깥 감싸개가 깎는 칸 (둥근 감싸개 + 넘침 숨김 안에 색만 칠한 네모 칸: 플러그인 카드 등) 은 감싸개의 모서리를 쓴다
    if (!anyR && v.width > 0) {
        var a = v.parent as? View
        var k = 0
        while (a != null && k++ < 3) {
            if (Math.abs(a.width - v.width) > 3 || Math.abs(a.height - v.height) > 3) break
            val am = models[a]
            if (am != null && am.corner.any { !it.isNaN() && (it > 0f || it < -1000f) }) {
                for (j in 0..4) m.corner[j] = am.corner[j]
                anyR = true
                break
            }
            a = a.parent as? View
        }
    }
    // 둥근 묶음 (설정 카드 묶음) 안의 줄: 줄마다 색이 칠해져 있고 둥근 모서리는 묶음에만 있다.
    // 묶음의 가장자리에 닿은 모서리만 묶음의 둥근 정도를 받는다 (첫 줄은 위, 마지막 줄은 아래), 가운데 줄은 네모 유리
    var grouped = false
    if (!anyR && v.width > 0) {
        var a = v.parent as? View
        var ox = v.left
        var oy = v.top
        var k = 0
        while (a != null && k++ < 3) {
            val am = models[a]
            if (am != null && am.corner.any { !it.isNaN() && (it > 0f || it < -1000f) } && v.width >= a.width - dp(v, 2f)) {
                val tol = dp(v, 2f)
                val top = oy <= tol
                val bottom = oy + v.height >= a.height - tol
                val left = ox <= tol
                val right = ox + v.width >= a.width - tol
                fun cr(j: Int) = if (!am.corner[j].isNaN()) am.corner[j] else if (!am.corner[0].isNaN()) am.corner[0] else 0f
                m.corner[0] = 0f
                m.corner[1] = if (top && left) cr(1) else 0f
                m.corner[2] = if (top && right) cr(2) else 0f
                m.corner[3] = if (bottom && right) cr(3) else 0f
                m.corner[4] = if (bottom && left) cr(4) else 0f
                grouped = true
                break
            }
            ox += a.left
            oy += a.top
            a = a.parent as? View
        }
    }
    // 아직 크기가 없으면 (막 만들어져 자식이 붙기 전) 정하지 않는다: 첫 배치 때 다시 본다
    if (v.width <= 0 && !m.on) return
    // 자식이 없는 색 칸은 버튼이 아니라 그림 위에 덮는 막 (아바타 테두리, 반짝이 자리 등): 유리로 하면 아래 그림이 흐려진다
    val leaf = v is ViewGroup && v.childCount == 0 && !m.border
    // 안 보이게 해 둔 칸 (투명도 0) 은 유리도 안 보여야 한다
    var hidden = m.opacity < 0.05f || v.alpha < 0.05f
    var p = v.parent as? View
    var n = 0
    while (!hidden && p != null && n++ < 8) { if (p.alpha < 0.05f) hidden = true; p = p.parent as? View }
    // 10dp 아래 (상태 점 등) 만 뺀다
    val small = v.width > 0 && (v.width < dp(v, 10f) || v.height < dp(v, 10f))
    // 색이 칠해졌거나, 테두리만 있는 둥근 칸 (라디오 버튼 동그라미, 윤곽선 버튼)
    val moved = isMoved(v)
    // 조상 중 움직이는 중인 칸 (미끄러져 들어오는 카드, 넘기는 미리보기 등) 이 있거나, 화면에 다 보이지 않는 칸
    // (부모가 잘라 숨긴 칸, 화면 밖에 둔 칸) 은 유리를 달지 않는다: 뒤 화면 효과는 자르기와 움직임을 따르지 않아 엉뚱한 곳에 빈 유리가 생긴다
    val ancMoved = false
    // 조금이라도 화면에 보이는지 (스크롤로 반쯤 가려진 줄은 유리 그대로, 숨겨 둔 칸은 0)
    val shown = v.isAttachedToWindow && v.getGlobalVisibleRect(visRect) && visRect.width() > 0 && visRect.height() > 0
    watchScroll(v)
    // 화면 폭만 한 위, 아래 막대 (채널 이름 머리줄, 아래 안내 막대) 는 모서리가 각져도 유리
    val dm = v.resources.displayMetrics
    var bar = false
    if (!anyR && v.width >= dm.widthPixels * 0.95f && v.height in dp(v, 36f).toInt()..dp(v, 140f).toInt() && v.isAttachedToWindow) {
        v.getLocationOnScreen(barLoc)
        bar = barLoc[1] < dm.heightPixels * 0.2f || barLoc[1] + v.height > dm.heightPixels * 0.8f
    }
    // 그림 위에 덮인 칸 (아바타 테두리 고리, 사진 위 막) 은 유리로 하면 아래 그림이 흐려진다
    val overImg = overImage(v)
    val base = glassOn && modelOn && (Color.alpha(m.color) >= 8 || m.border) && (anyR || grouped || (bar && Color.alpha(m.color) >= 30)) && !small && !leaf && !hidden && !overImg
    // 유리 그림 칸이 칸 안에 그려져서 움직임은 그대로 따라간다 (움직여도 유리)
    // 회전한 칸은 뒤 화면 효과가 엉뚱한 모양으로 잘려 나와서 유리를 달지 않는다
    val rotated = v.rotation != 0f || v.rotationX != 0f || v.rotationY != 0f
    // 유리 안의 유리는 만들지 않는다: 이미 유리인 칸이나 유리 시트 안에 있으면 뒤 화면 효과 없이 원래 색을 옅게만
    var inGlass = false
    var q = v.parent as? View
    var qn = 0
    // 열려 있는 유리 시트 안에 든 칸만 (유리 카드 안의 버튼은 따로 유리: 시트처럼 판 전체가 유리인 곳만 겹침을 막는다)
    while (!inGlass && q != null && qn++ < 24) {
        val sg = sheetPanes[q]
        // 시트가 실제로 화면에 떠 있고, 이 칸이 그 시트 자리 안에 있을 때만 (닫혀서 화면 밖에 남은 시트가 화면 전체를 막던 문제)
        if (sg != null && sg.isAttachedToWindow && sg.isShown && sg.getGlobalVisibleRect(sheetRect) && sheetRect.width() > 0 && sheetRect.height() > 0) {
            v.getGlobalVisibleRect(visRect)
            if (sheetRect.contains(visRect.centerX(), visRect.centerY())) inGlass = true
        }
        q = q.parent as? View
    }
    val nest = base && shown && !rotated && inGlass
    if (nest != m.nested) {
        m.nested = nest
        if (nest) realBg(v, Color.argb((Color.alpha(m.color) * 0.3f).toInt(), Color.red(m.color), Color.green(m.color), Color.blue(m.color)))
        else if (!m.on) realBg(v, m.color)
    }
    val want = base && shown && !rotated && !inGlass && (nodeBackdropMethod != null || (!moved && !ancMoved))
    m.why = when {
        want -> ""
        !glassOn || !modelOn -> "off"
        Color.alpha(m.color) < 8 && !m.border -> "nocolor"
        !(anyR || grouped || (bar && Color.alpha(m.color) >= 30)) -> "square"
        small -> "small"
        leaf -> "leaf"
        hidden -> "hidden"
        overImg -> "overimg"
        !shown -> "notshown"
        rotated -> "rotated"
        inGlass -> "insheet"
        else -> "moved"
    }
    if (v.foreground is RimDrawable) v.foreground = null
    if (want == m.on) return
    m.on = want
    if (want) {
        modelCount++
        realBg(v, Color.TRANSPARENT)
    } else if (!m.nested) {
        realBg(v, m.color)
    }
    m.push()
    // 이 칸이 유리가 되거나 풀리면, 안에 든 칸들도 다시 본다 (유리 안의 유리 막기)
    if (v is ViewGroup) redecideInside(v, 0)
}

private fun redecideInside(g: ViewGroup, depth: Int) {
    if (depth > 14) return
    for (i in 0 until g.childCount) {
        val c = g.getChildAt(i)
        if (models.containsKey(c)) decide(c)
        if (c is ViewGroup && models[c]?.on != true) redecideInside(c, depth + 1)
    }
}

private val visRect = android.graphics.Rect()
private val sheetRect = android.graphics.Rect()
private val imgRect = android.graphics.Rect()

/** 같은 부모 안에서 먼저 그려진 그림 (아바타, 사진) 위에 반 넘게 겹쳐 덮인 칸인지 */
private fun overImage(v: View): Boolean {
    val g = v.parent as? ViewGroup ?: return false
    val idx = g.indexOfChild(v)
    if (idx <= 0) return false
    val a = v.width.toLong() * v.height
    if (a <= 0) return false
    fun isImg(c: View) = c is android.widget.ImageView || c.javaClass.name.contains("Image", true)
    for (i in 0 until idx) {
        val c = g.getChildAt(i)
        if (c.visibility != View.VISIBLE) continue
        val cands = ArrayList<View>()
        if (isImg(c)) cands.add(c)
        else if (c is ViewGroup) for (j in 0 until Math.min(c.childCount, 4)) { val d = c.getChildAt(j); if (isImg(d)) cands.add(d) }
        for (img in cands) {
            val l = Math.max(v.left, img.left + (if (img === c) 0 else c.left))
            val t = Math.max(v.top, img.top + (if (img === c) 0 else c.top))
            val r = Math.min(v.right, img.right + (if (img === c) 0 else c.left))
            val b = Math.min(v.bottom, img.bottom + (if (img === c) 0 else c.top))
            if (r > l && b > t && (r - l).toLong() * (b - t) * 2 >= a) return true
        }
    }
    return false
}
private val barLoc = IntArray(2)
/** 유리 시트의 판 (이 안의 칸은 유리 안에 든 것) */
private val sheetPanes = WeakHashMap<View, View>()

/**
 * 유리에 남기는 원래 색의 진하기. 선명한 색 (빨간 신규 알약, 고른 채널, 파란 버튼) 은 옅게 해서 뒤가 비치게,
 * 회색 바탕 (꺼진 스위치 등) 은 진하게 남겨 모양이 사라지지 않게
 */
private fun tintStrength(c: Int, o: Optics, big: Boolean = false): Float {
    // 큰 판 (이모지 고르는 창, 시트 바탕, 큰 카드) 은 색을 옅게 해서 뒤가 보이게. 작은 회색 칸만 진하게
    if (big) return 0.2f + o.alpha * 0.4f
    val hsv = FloatArray(3)
    Color.colorToHSV(c, hsv)
    return 0.22f + 0.18f * (1f - hsv[1]) + o.alpha * 0.4f
}
private val scrollRoots = WeakHashMap<View, Runnable>()

/** 화면 밖에 있다가 스크롤로 들어온 칸: 스크롤이 멈추면 (0.12초) 그 창의 칸들을 다시 본다 */
private fun watchScroll(v: View) {
    if (!v.isAttachedToWindow) return
    val root = v.rootView
    if (scrollRoots.containsKey(root)) return
    val ref = WeakReference(root)
    val run = Runnable {
        val r = ref.get() ?: return@Runnable
        val all = modelEntries().map { it.key }.filter { it.isAttachedToWindow && it.rootView === r }
        for (c in all) { val m = models[c] ?: continue; val was = m.on; decide(c); if (m.on && !was) m.push() }
    }
    scrollRoots[root] = run
    root.viewTreeObserver.addOnScrollChangedListener {
        val r = ref.get() ?: return@addOnScrollChangedListener
        r.removeCallbacks(run)
        r.postDelayed(run, 120)
    }
}

private fun isMoved(v: View) = v.translationX != 0f || v.translationY != 0f || v.scaleX != 1f || v.scaleY != 1f || v.rotation != 0f

/** 움직이는 칸에 얹는 유리 테두리, 윗면 반사 (뒤 화면 효과 없이) */
private class RimDrawable(view: View, private val m: ModelGlass) : Drawable() {
    private val v = WeakReference(view)
    private val p = Paint(Paint.ANTI_ALIAS_FLAG)
    private val path = Path()
    private val r = RectF()
    override fun draw(canvas: Canvas) {
        val view = v.get() ?: return
        val b = bounds
        if (b.width() <= 0) return
        val rr = FloatArray(8) { i -> Math.min(m.radiusPx(i / 2 + 1, view), Math.min(b.width(), b.height()) / 2f) }
        r.set(b)
        path.reset()
        path.addRoundRect(r, rr, Path.Direction.CW)
        canvas.save()
        canvas.clipPath(path)
        p.style = Paint.Style.FILL
        p.shader = LinearGradient(0f, r.top, 0f, r.top + r.height() * 0.6f, Color.argb(46, 255, 255, 255), Color.argb(0, 255, 255, 255), Shader.TileMode.CLAMP)
        canvas.drawRect(r, p)
        canvas.restore()
        p.style = Paint.Style.STROKE
        p.strokeWidth = dp(view, 1f)
        p.shader = LinearGradient(r.left, r.top, r.left + r.width() * 0.6f, r.top + r.height(),
            intArrayOf(Color.argb(170, 255, 255, 255), Color.argb(40, 255, 255, 255), Color.argb(70, 255, 255, 255)), floatArrayOf(0f, 0.55f, 1f), Shader.TileMode.CLAMP)
        val ins = p.strokeWidth / 2
        r.inset(ins, ins)
        path.reset()
        path.addRoundRect(r, rr, Path.Direction.CW)
        canvas.drawPath(path, p)
    }
    override fun setAlpha(alpha: Int) {}
    override fun setColorFilter(colorFilter: android.graphics.ColorFilter?) {}
    @Deprecated("Deprecated in Java")
    override fun getOpacity() = PixelFormat.TRANSLUCENT
}

@Volatile private var prevList = ""
private val history = ArrayList<String>()
@Volatile private var curList = ""
private var snapRun: Runnable? = null
/** 테스트 로그는 설정 화면에서 복사하니, 그 전에 보던 화면 (통화 화면 등) 의 유리 목록을 3초마다 찍어 둔다 */
private fun startSnapshots() {
    if (snapRun != null) return
    val h = android.os.Handler(android.os.Looper.getMainLooper())
    val r = object : Runnable {
        override fun run() {
            try {
                val now = glassList()
                // 칸 자리 목록이 많이 달라졌으면 (다른 화면) 이전 것을 남긴다
                if (now.isNotEmpty() && now != curList) {
                    val a = curList.lines().map { it.substringBefore(" c=") }.toSet()
                    val b = now.lines().map { it.substringBefore(" c=") }.toSet()
                    if (a.isNotEmpty() && (a intersect b).size * 2 < a.size) {
                        // 유리가 하나도 아니라 다 "안 보임" 인 목록 (다른 화면에 가려진 때) 은 남기지 않는다
                        if (curList.lines().count { it.startsWith("G ") || (it.startsWith("- ") && !it.startsWith("- notshown")) } > 2) {
                            history.add(0, curList)
                            while (history.size > 3) history.removeAt(history.size - 1)
                            prevList = history.joinToString("\n=====\n")
                        }
                    }
                    curList = now
                }
            } catch (_: Throwable) {}
            h.postDelayed(this, 3000)
        }
    }
    snapRun = r
    h.postDelayed(r, 3000)
}

/** 테스트 로그용: 화면에 보이는 유리 칸 목록 */
private fun glassList(): String {
    val sb = StringBuilder()
    val ms = modelEntries()
    val loc = IntArray(2)
    for ((v, m) in ms) {
        if (sb.length > 9000) break
        if (!v.isAttachedToWindow || !v.isShown || (Color.alpha(m.color) < 8 && !m.border)) continue
        v.getLocationOnScreen(loc)
        val kids = if (v is ViewGroup) (0 until Math.min(v.childCount, 4)).joinToString("/") { v.getChildAt(it).javaClass.simpleName } else ""
        sb.append(if (m.on) "G " else if (v.foreground is RimDrawable) "R " else "- ${m.why} ")
            .append("${v.width}x${v.height}@${loc[0]},${loc[1]} c=${Integer.toHexString(m.color)} a=${"%.2f".format(v.alpha)} t=${v.translationX.toInt()},${v.translationY.toInt()} kids=$kids\n")
    }
    return sb.toString()
}

/** 가로채지 않은 원래 배경색 넣기 */
private fun realBg(v: View, c: Int) {
    val mth = setBgMethod ?: return
    val mgr = bgManager ?: return
    try {
        XposedBridge.invokeOriginalMethod(mth, mgr, arrayOf(v, c))
    } catch (t: Throwable) {
        lastError = "bg: $t"
    }
}

private fun hookModel(cl: ClassLoader, out: MutableList<XC_MethodHook.Unhook>) {
    val rvm = Class.forName("com.facebook.react.views.view.ReactViewManager", false, cl)
    var k: Class<*>? = rvm
    var bgM: java.lang.reflect.Method? = null
    while (k != null && bgM == null) {
        bgM = k.declaredMethods.firstOrNull { it.name == "setBackgroundColor" && it.parameterTypes.size == 2 && it.parameterTypes[1] == Int::class.javaPrimitiveType }
        k = k.superclass
    }
    val bg = bgM ?: throw NoSuchMethodException("setBackgroundColor")
    setBgMethod = bg
    out += XposedBridge.hookMethod(bg, object : XC_MethodHook() {
        override fun beforeHookedMethod(param: MethodHookParam) {
            if (!rvm.isInstance(param.thisObject)) return
            val v = param.args[0] as? View ?: return
            bgManager = param.thisObject
            val m = models.getOrPut(v) { ModelGlass(v) }
            m.color = param.args[1] as Int
            val was = m.on
            decide(v)
            if (m.on) {
                param.args[1] = Color.TRANSPARENT
                if (was) m.push()
            } else if (m.nested) {
                val c = m.color
                param.args[1] = Color.argb((Color.alpha(c) * 0.3f).toInt(), Color.red(c), Color.green(c), Color.blue(c))
            }
        }
    })
    for (mth in rvm.declaredMethods) {
        if (mth.name != "setBorderRadius" || mth.parameterTypes.size != 3) continue
        out += XposedBridge.hookMethod(mth, object : XC_MethodHook() {
            override fun afterHookedMethod(param: MethodHookParam) {
                val v = param.args[0] as? View ?: return
                val i0 = param.args[1] as? Int ?: return
                // 0 전체, 1~4 네 모서리, 5~12 시작/끝 이름 모서리 (왼쪽에서 오른쪽으로 쓰는 화면 기준으로 바꾼다)
                val i = when (i0) { in 0..4 -> i0; 5, 12 -> 1; 6, 11 -> 2; 8, 9 -> 3; 7, 10 -> 4; else -> return }
                val raw = param.args[2]
                val f: Float = when (raw) {
                    is Float -> raw
                    is Double -> raw.toFloat()
                    null -> Float.NaN
                    else -> try {
                        val isNull = raw.javaClass.getMethod("isNull").invoke(raw) as Boolean
                        if (isNull) Float.NaN else {
                            val type = try { raw.javaClass.getMethod("getType").invoke(raw)?.toString() } catch (_: Throwable) { null }
                            if (type == "String") {
                                val str = raw.javaClass.getMethod("asString").invoke(raw) as String
                                if (str.endsWith("%")) -1000f - (str.dropLast(1).toFloatOrNull() ?: 0f) else str.toFloatOrNull() ?: Float.NaN
                            } else (raw.javaClass.getMethod("asDouble").invoke(raw) as Double).toFloat()
                        }
                    } catch (_: Throwable) { Float.NaN }
                }
                val m = models.getOrPut(v) { ModelGlass(v) }
                m.corner[i] = if (f.isNaN() || (f < 0f && f > -1000f)) Float.NaN else f
                bgManager = param.thisObject
                decide(v)
                if (m.on) m.push()
            }
        })
    }
    var ok: Class<*>? = rvm
    var opM: java.lang.reflect.Method? = null
    while (ok != null && opM == null) {
        opM = ok.declaredMethods.firstOrNull { it.name == "setOpacity" && it.parameterTypes.size == 2 && it.parameterTypes[1] == Float::class.javaPrimitiveType }
        ok = ok.superclass
    }
    // 움직임(이동, 크기, 회전)이 걸린 칸: 안드로이드의 뒤 화면 효과는 칸 자신의 움직임을 따라가지 않아서
    // 유리가 원래 자리에 남는다 (빈 빨간 알약, 글자와 어긋난 말풍선). 움직임이 걸려 있는 동안은 유리를 끈다
    val moveHook = object : XC_MethodHook() {
        override fun afterHookedMethod(param: MethodHookParam) {
            val v = param.args[0] as? View ?: return
            models[v]?.let { m -> decide(v); if (m.on) m.push() }
            // 이 칸 안의 유리 칸들은 움직임이 멈춘 뒤 (0.15초 동안 안 바뀌면) 다시 본다: 화면 밖에서 미끄러져 들어온 칸이 보이게 됐을 수 있다
            val run = settleRuns.getOrPut(v) {
                val ref = WeakReference(v)
                Runnable {
                    val host = ref.get() ?: return@Runnable
                    val all = modelEntries().map { it.key }
                    for (c in all) {
                        if (c === host) continue
                        var a = c.parent as? View
                        var k = 0
                        while (a != null && k++ < 16) {
                            if (a === host) { decide(c); models[c]?.let { if (it.on) it.push() }; break }
                            a = a.parent as? View
                        }
                    }
                }
            }
            v.removeCallbacks(run)
            v.postDelayed(run, 150)
        }
    }
    var tk: Class<*>? = rvm
    while (tk != null) {
        for (mth in tk.declaredMethods) {
            if (mth.parameterTypes.size != 2 || mth.parameterTypes[0] != View::class.java) continue
            if (mth.name in setOf("setTransform", "setTranslateX", "setTranslateY", "setScaleX", "setScaleY", "setRotation")) out += XposedBridge.hookMethod(mth, moveHook)
        }
        tk = tk.superclass
    }
    if (opM != null) out += XposedBridge.hookMethod(opM, object : XC_MethodHook() {
        override fun afterHookedMethod(param: MethodHookParam) {
            val v = param.args[0] as? View ?: return
            val m = models[v] ?: return
            m.opacity = param.args[1] as? Float ?: 1f
            decide(v)
            if (m.on) m.push()
        }
    })
    // 그라데이션 바탕 (꾸민 프로필 색 등): 색은 남기고 반투명하게 해서 뒤의 유리가 보이게
    try {
        val lgm = Class.forName("com.rnlineargradient.LinearGradientManager", false, cl)
        for (mth in lgm.declaredMethods) {
            if (mth.name != "setColors" || mth.parameterTypes.size != 2 || mth.parameterTypes[0] != View::class.java) continue
            out += XposedBridge.hookMethod(mth, object : XC_MethodHook() {
                override fun afterHookedMethod(param: MethodHookParam) {
                    val v = param.args[0] as? View ?: return
                    if (gradients.put(v, true) == null) v.addOnLayoutChangeListener { x, _, _, _, _, _, _, _, _ -> gradientAlpha(x) }
                    gradientAlpha(v)
                }
            })
        }
    } catch (_: Throwable) {}
    for (mth in rvm.declaredMethods) {
        if (mth.name != "setBorderColor" || mth.parameterTypes.size != 3) continue
        out += XposedBridge.hookMethod(mth, object : XC_MethodHook() {
            override fun afterHookedMethod(param: MethodHookParam) {
                val v = param.args[0] as? View ?: return
                val i = param.args[1] as? Int ?: return
                if (i > 4) return
                val m = models.getOrPut(v) { ModelGlass(v) }
                m.borderColor = (param.args[2] as? Number)?.toInt()
                if (m.on) m.push()
            }
        })
    }
    for (mth in rvm.declaredMethods) {
        if (mth.name != "setBorderWidth" || mth.parameterTypes.size != 3) continue
        out += XposedBridge.hookMethod(mth, object : XC_MethodHook() {
            override fun afterHookedMethod(param: MethodHookParam) {
                val v = param.args[0] as? View ?: return
                val i = param.args[1] as? Int ?: return
                if (i !in 0..4) return
                val f = (param.args[2] as? Float) ?: return
                val m = models.getOrPut(v) { ModelGlass(v) }
                m.borderW[i] = if (f.isNaN()) 0f else f
                m.border = m.borderW.any { it > 0f }
                bgManager = param.thisObject
                decide(v)
                if (m.on) m.push()
            }
        })
    }
    // 칸의 자식들을 그리기 직전에 유리 그림 칸을 그린다 (배경 위, 글자, 아이콘 아래)
    out += XposedHelpers.findAndHookMethod(ViewGroup::class.java, "dispatchDraw", Canvas::class.java, object : XC_MethodHook() {
        override fun beforeHookedMethod(param: MethodHookParam) {
            if (!modelOn) return
            val m = models[param.thisObject as View] ?: return
            if (!m.on || !m.hasFx) return
            val c = param.args[0] as Canvas
            if (!c.isHardwareAccelerated) return
            val v = param.thisObject as View
            val sc = c.save()
            // 스크롤된 칸이면 그 만큼 되돌려 칸 자리에 맞춘다
            c.translate(v.scrollX.toFloat(), v.scrollY.toFloat())
            c.drawRenderNode(m.node)
            c.restoreToCount(sc)
        }
    })
    modelOn = true
}

/** 안드로이드의 숨은 View.setBackdropRenderEffect (뒤 화면에 효과). 있으면 실시간 유리 */
private var backdropMethod: java.lang.reflect.Method? = null
private var nodeBackdropMethod: java.lang.reflect.Method? = null
@Volatile private var realtime = false
@Volatile private var backdropNote = ""

private fun findBackdrop() {
    if (Build.VERSION.SDK_INT < 33) { backdropNote = "needs Android 13+"; return }
    try {
        backdropMethod = View::class.java.getDeclaredMethod("setBackdropRenderEffect", RenderEffect::class.java).apply { isAccessible = true }
    } catch (t: Throwable) {
        // 숨은 기능 막힘 풀기 (안드로이드 9+ 숨은 API 제한)
        try {
            val forName = Class::class.java.getDeclaredMethod("forName", String::class.java)
            val getM = Class::class.java.getDeclaredMethod("getDeclaredMethod", String::class.java, arrayOf<Class<*>>()::class.java)
            val vm = forName.invoke(null, "dalvik.system.VMRuntime") as Class<*>
            val getRuntime = getM.invoke(vm, "getRuntime", null) as java.lang.reflect.Method
            val setEx = getM.invoke(vm, "setHiddenApiExemptions", arrayOf<Class<*>>(Array<String>::class.java)) as java.lang.reflect.Method
            setEx.invoke(getRuntime.invoke(null), arrayOf("L") as Any)
            backdropMethod = View::class.java.getDeclaredMethod("setBackdropRenderEffect", RenderEffect::class.java).apply { isAccessible = true }
        } catch (t2: Throwable) {
            backdropNote = "hidden API blocked: ${t.javaClass.simpleName}"
        }
    }
    try {
        nodeBackdropMethod = RenderNode::class.java.getDeclaredMethod("setBackdropRenderEffect", RenderEffect::class.java).apply { isAccessible = true }
    } catch (t: Throwable) {
        backdropNote = "node backdrop missing: ${t.javaClass.simpleName}"
    }
    realtime = backdropMethod != null
    if (realtime) backdropNote = "realtime"
}

private fun setBackdrop(v: View, e: RenderEffect?) {
    try {
        backdropMethod?.invoke(v, e)
    } catch (t: Throwable) {
        lastError = "backdrop: $t"
        realtime = false
    }
}

private class GlassDrawable(view: View, private var radii: FloatArray, @Volatile var tint: Int? = null, target: View? = null) : Drawable() {
    /** 버튼: 색이 칠해져 있던 안쪽 칸. 매번 그 칸의 지금 자리와 크기에 맞춰 그린다 (모양이 바뀌면 따라간다) */
    private var targetRef = target?.let { WeakReference(it) }
    val target: View? get() = targetRef?.get()
    /** 버튼 색이 빠졌을 때 (고른 채널에서 다른 채널로 바뀌었을 때 등) 유리도 끈다 */
    @Volatile var off = false
    /** 지금 뒤 화면 효과를 단 칸, 그 효과를 만든 값 (같으면 다시 만들지 않는다) */
    private var fxView: WeakReference<View>? = null
    private var fxKey: String? = null
    private val fxShader: android.graphics.RuntimeShader? = if (realtime) try { android.graphics.RuntimeShader(GLASS_SHADER) } catch (t: Throwable) { lastError = "shader: $t"; null } else null

    fun clearBackdrop() {
        fxView?.get()?.let { setBackdrop(it, null) }
        fxView = null
        fxKey = null
    }

    fun pushBackdrop(t: View, w: Float, h: Float, r: Float, tint: Int?, x: Float, y: Float) {
        val sh = fxShader ?: return
        val o = optics
        val key = "${w.toInt()},${h.toInt()},${r.toInt()},$tint,${(press * 40).toInt()},${(x / 4).toInt()},${(y / 4).toInt()},${System.identityHashCode(o)}"
        val prev = fxView?.get()
        if (prev === t && key == fxKey) return
        if (prev != null && prev !== t) setBackdrop(prev, null)
        fxView = WeakReference(t)
        fxKey = key
        val dens = t.resources.displayMetrics.density
        sh.setFloatUniform("size", w, h)
        sh.setFloatUniform("radius", r)
        sh.setFloatUniform("radii", -1f, -1f, -1f, -1f)
        sh.setFloatUniform("origin", 0f, 0f)
        sh.setFloatUniform("inv", 1f)
        sh.setFloatUniform("lim", 0.5f, 0.5f, w - 0.5f, h - 0.5f)
        sh.setFloatUniform("dens", dens)
        sh.setFloatUniform("optics", o.thickness, o.ior, o.dispersion, 0f)
        sh.setFloatUniform("surface", o.edgeStrength, o.frost)
        if (tint != null) {
            val a = (Color.alpha(tint) / 255f) * tintStrength(tint, o)
            sh.setFloatUniform("tint", Color.red(tint) / 255f, Color.green(tint) / 255f, Color.blue(tint) / 255f, a.coerceIn(0f, 0.85f))
        } else sh.setFloatUniform("tint", 16f / 255f, 18f / 255f, 24f / 255f, o.alpha)
        sh.setFloatUniform("touch", x, y, press)
        sh.setFloatUniform("rim", 0f, 0f, 0f, 0f)
        val cm = ColorMatrix().apply { setSaturation(o.saturation) }
        val bb = o.brightness
        cm.postConcat(ColorMatrix(floatArrayOf(bb, 0f, 0f, 0f, 0f, 0f, bb, 0f, 0f, 0f, 0f, 0f, bb, 0f, 0f, 0f, 0f, 0f, 1f, 0f)))
        val br = Math.max(0.5f, o.blur * dens)
        val inner = RenderEffect.createColorFilterEffect(ColorMatrixColorFilter(cm), RenderEffect.createBlurEffect(br, br, Shader.TileMode.CLAMP))
        setBackdrop(t, RenderEffect.createChainEffect(RenderEffect.createRuntimeShaderEffect(sh, "bg"), inner))
    }

    /** 마지막으로 투명하게 만든 버튼 배경 */
    var fadedBg: Drawable? = null
    var lastColor: Int? = null
    /** 지금 쓰는 뒤 화면 그림을 찍었을 때 이 유리가 있던 자리 (창 기준) */
    @Volatile var shotPos: FloatArray? = null
    /**
     * 유리 한 장을 따로 된 그림 칸(RenderNode)에 그린다. 뒤 화면을 찍을 때 이 칸만 잠깐 투명하게 해서
     * 찍은 그림에 유리가 다시 들어가지 않게 한다 (들어가면 프레임마다 밝기, 채도가 쌓여 색이 터진다)
     */
    val layer: RenderNode? = if (Build.VERSION.SDK_INT >= 29) RenderNode("ogui-glass") else null

    fun retarget(t: View, color: Int, r: Float) {
        targetRef = WeakReference(t)
        tint = color
        radii = FloatArray(8) { r }
        off = false
        invalidateSelf()
    }
    private val tloc = IntArray(2)
    private val shader: android.graphics.RuntimeShader? = if (Build.VERSION.SDK_INT >= 33) try { android.graphics.RuntimeShader(GLASS_SHADER) } catch (t: Throwable) { lastError = "shader: $t"; null } else null
    private val shaderPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val view = WeakReference(view)
    private val path = Path()
    private val rect = RectF()
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rim = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val glow = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val loc = IntArray(2)
    private val rootLoc = IntArray(2)
    private val touchPaint = Paint(Paint.ANTI_ALIAS_FLAG)

    /** 누르고 있는 정도 (0~1) 와 누른 곳. 누르면 그 자리에 빛이 모이고 테두리가 밝아진다 (liquid 의 반응) */
    var press = 0f
    var tx = 0f
    var ty = 0f
    private var anim: android.animation.ValueAnimator? = null

    /** 손가락이 유리 위에 있는 동안 true */
    var held = false

    fun follow(x: Float, y: Float) {
        tx = x
        ty = y
        invalidateSelf()
    }

    fun touch(down: Boolean, x: Float, y: Float) {
        held = down
        tx = x
        ty = y
        val from = press
        val to = if (down) 1f else 0f
        if (down && from >= 1f) {
            invalidateSelf()
            return
        }
        anim?.cancel()
        anim = android.animation.ValueAnimator.ofFloat(from, to).apply {
            duration = if (down) 160L else 420L
            interpolator = android.view.animation.DecelerateInterpolator()
            addUpdateListener {
                press = it.animatedValue as Float
                invalidateSelf()
            }
            start()
        }
    }

    override fun draw(canvas: Canvas) {
        // 찍는 중에도 그린다: 유리는 그림(Bitmap)만 읽어서 고리가 생기지 않고,
        // 여기서 빼면 그때 다시 그려진 칸의 그림 목록에서 유리가 빠진 채로 화면에 쓰인다
        if (!glassOn) return
        val v = view.get() ?: return
        val b = bounds
        if (b.width() <= 0 || b.height() <= 0) return
        if (off) return
        val tint = this.tint
        rect.set(b)
        val t = target
        var rr = radii
        if (t != null) {
            if (!t.isAttachedToWindow || t.width <= 0) return
            t.getLocationInWindow(tloc)
            v.getLocationInWindow(loc)
            val l = (tloc[0] - loc[0]).toFloat()
            val tp = (tloc[1] - loc[1]).toFloat()
            rect.set(l, tp, l + t.width, tp + t.height)
            val cap = Math.min(t.width, t.height) / 2f
            if (radii[0] > cap) rr = FloatArray(8) { cap }
        }
        val bw = rect.width()
        val bh = rect.height()
        // 실시간 (안드로이드 15+ 숨은 기능): 유리 칸 자체에 "뒤 화면 효과"를 단다. 그 프레임에 이미 그려진 뒤 화면을
        // 그래픽 엔진이 바로 굴절시킨다 (찍어 두는 그림이 없어서 늦지 않고, 모양이 바뀌면 그 칸 크기를 그대로 따른다)
        if (realtime) {
            pushBackdrop(t ?: v, bw, bh, rr[0], tint, tx - rect.left, ty - rect.top)
            return
        }
        // 굴절 셰이더 (안드로이드 13+): 찍어 둔 뒤 화면을 물방울처럼 휘고 반사를 얹는다
        val ctl = controllers[v.rootView]
        val bgShader = ctl?.shotShader
        val sh = shader
        if (sh != null && bgShader != null && canvas.isHardwareAccelerated) {
            v.getLocationInWindow(loc)
            v.rootView.getLocationInWindow(rootLoc)
            val o = optics
            sh.setInputShader("bg", bgShader)
            sh.setFloatUniform("size", bw, bh)
            sh.setFloatUniform("radius", rr[0])
            sh.setFloatUniform("radii", -1f, -1f, -1f, -1f)
            val sp = shotPos
            val ox = sp?.get(0) ?: (loc[0] - rootLoc[0]).toFloat()
            val oy = sp?.get(1) ?: (loc[1] - rootLoc[1]).toFloat()
            sh.setFloatUniform("origin", ox + rect.left, oy + rect.top)
            sh.setFloatUniform("inv", 1f / ctl.scale)
            sh.setFloatUniform("lim", -1e6f, -1e6f, 1e6f, 1e6f)
            sh.setFloatUniform("dens", v.resources.displayMetrics.density)
            sh.setFloatUniform("optics", o.thickness, o.ior, o.dispersion, 0f)
            sh.setFloatUniform("surface", o.edgeStrength, o.frost)
            if (tint != null) {
                val a = (Color.alpha(tint) / 255f) * tintStrength(tint, o)
                sh.setFloatUniform("tint", Color.red(tint) / 255f, Color.green(tint) / 255f, Color.blue(tint) / 255f, a.coerceIn(0f, 0.85f))
            } else {
                sh.setFloatUniform("tint", 16f / 255f, 18f / 255f, 24f / 255f, o.alpha)
            }
            sh.setFloatUniform("touch", tx - rect.left, ty - rect.top, press)
            sh.setFloatUniform("rim", 0f, 0f, 0f, 0f)
            shaderPaint.shader = sh
            val ly = layer
            val outer = canvas
            val cv: Canvas = if (ly != null) {
                ly.setPosition(0, 0, b.width(), b.height())
                ly.beginRecording(b.width(), b.height())
            } else canvas
            cv.save()
            cv.translate(rect.left, rect.top)
            cv.drawRect(0f, 0f, bw, bh, shaderPaint)
            cv.restore()
            // 가장 바깥 얇은 테두리
            rim.strokeWidth = dp(v, 1f)
            rim.shader = LinearGradient(rect.left, rect.top, rect.left + bw * 0.6f, rect.top + Math.min(bh, dp(v, 220f)),
                intArrayOf(Color.argb((150 + 80 * press).toInt(), 255, 255, 255), Color.argb((40 + 60 * press).toInt(), 255, 255, 255), Color.argb((20 + 30 * press).toInt(), 255, 255, 255)), floatArrayOf(0f, 0.45f, 1f), Shader.TileMode.CLAMP)
            val ins = rim.strokeWidth / 2
            rect.inset(ins, ins)
            path.reset()
            path.addRoundRect(rect, rr, Path.Direction.CW)
            cv.drawPath(path, rim)
            if (ly != null) {
                ly.endRecording()
                outer.drawRenderNode(ly)
            }
            return
        }
        path.reset()
        path.addRoundRect(rect, rr, Path.Direction.CW)
        val o = optics
        canvas.save()
        canvas.clipPath(path)
        // 셰이더를 못 쓰면 (안드로이드 12 이하, 아직 찍은 그림이 없을 때): 색 막과 빛만
        if (tint != null) {
            fill.color = Color.argb((Color.alpha(tint) * (0.18f + o.alpha)).toInt().coerceIn(0, 255), Color.red(tint), Color.green(tint), Color.blue(tint))
            canvas.drawRect(rect, fill)
            fill.color = Color.argb(14, 255, 255, 255)
        } else {
            fill.color = Color.argb(235, 16, 18, 24)
        }
        // 2. 색 한 겹
        canvas.drawRect(rect, fill)
        // 3. 안쪽 빛 (edge lensing): 가장자리 안쪽의 옅은 흰 띠
        // 한 줄짜리 띠는 안쪽에 테두리가 하나 더 있는 것처럼 보여서, 넓이를 달리한 옅은 띠를 겹쳐 안쪽으로 부드럽게 사라지게 한다
        for (k in 1..4) {
            glow.strokeWidth = Math.min(dp(v, 6f * k), Math.min(bw, bh) * 0.08f * k)
            glow.color = Color.argb(((0.012f + 0.02f * press) * 255).toInt().coerceAtLeast(1), 255, 255, 255)
            canvas.drawPath(path, glow)
        }
        // 누른 곳에 모이는 빛
        if (press > 0.01f) {
            val rad = Math.min(dp(v, 140f), Math.max(bw, bh) * 0.8f) * (0.7f + 0.3f * press)
            touchPaint.shader = android.graphics.RadialGradient(tx, ty, rad, intArrayOf(Color.argb((0.22f * press * 255).toInt(), 255, 255, 255), Color.argb(0, 255, 255, 255)), null, Shader.TileMode.CLAMP)
            canvas.drawCircle(tx, ty, rad, touchPaint)
        }
        canvas.restore()
        // 4. 빛 받는 쪽 테두리 (rim): 왼쪽 위에서 비치는 빛, 오른쪽 아래로 사라진다
        rim.strokeWidth = dp(v, 1.2f)
        rim.shader = LinearGradient(rect.left, rect.top, rect.left + rect.width() * 0.6f, rect.top + Math.min(rect.height(), dp(v, 220f)),
            intArrayOf(Color.argb((217 + 38 * press).toInt(), 255, 255, 255), Color.argb((60 + 80 * press).toInt(), 255, 255, 255), Color.argb((40 * press).toInt(), 255, 255, 255)), floatArrayOf(0f, 0.45f, 1f), Shader.TileMode.CLAMP)
        val inset = rim.strokeWidth / 2
        rect.inset(inset, inset)
        path.reset()
        path.addRoundRect(rect, rr, Path.Direction.CW)
        canvas.drawPath(path, rim)
    }

    override fun setAlpha(alpha: Int) {}
    override fun setColorFilter(colorFilter: ColorFilter?) {}
    @Deprecated("") override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}

/** nativeID 가 붙은 칸에 유리를 단다 */
private fun attach(v: View, id: String) {
    if (id.startsWith("ogui-glass-probe")) {
        if (modelOn) return
        probesSeen++
        probe(v, 0)
        return
    }
    val tint = id.substringAfter(";c=", "").toLongOrNull()?.toInt()
    val parts = id.substringAfter(':', "").substringBefore(';').split(',').mapNotNull { it.trim().toFloatOrNull() }
    val r = FloatArray(8)
    for (i in 0 until 4) {
        val x = dp(v, parts.getOrNull(i) ?: parts.firstOrNull() ?: 0f)
        r[i * 2] = x
        r[i * 2 + 1] = x
    }
    install(v, GlassDrawable(v, r, tint), !id.startsWith("ogui-glass-btn"))
}

private fun ensureController(v: View) {
    if (!v.isAttachedToWindow) return
    val root = v.rootView
    if (controllers[root] == null) {
        val c = Controller(root)
        controllers[root] = c
        root.viewTreeObserver.addOnPreDrawListener(c)
    }
}

private fun install(v: View, d: GlassDrawable, sheet: Boolean) {
    v.foreground = d
    v.setWillNotDraw(false)
    synchronized(glassViews) {
        glassViews.add(v)
        if (sheet) sheetGlass.add(v)
    }
    if (sheet) v.post {
        try {
            val pane = paneOf(v)
            // 창 전체 크기까지 올라간 판은 시트가 아니다 (그러면 화면의 모든 칸이 "시트 안" 이 돼 버린다)
            if (pane.height < v.rootView.height - 2 || pane.width < v.rootView.width - 2) sheetPanes[pane] = v
        } catch (_: Throwable) {}
    }
    ensureController(v)
    val hook = { root: View -> ensureController(root) }
    if (v.isAttachedToWindow) hook(v.rootView)
    v.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(x: View) = hook(x.rootView)
        override fun onViewDetachedFromWindow(x: View) {}
    })
}

@Volatile private var buttonsFound = 0
@Volatile private var probesSeen = 0
@Volatile private var probesRun = 0

/** 배경을 작게 그려 가운데 색과 모서리 둥글기를 잰다. 둥글고 색이 있으면 (색, 둥글기 px) */
private fun sampleBg(t: View): Pair<Int, Float>? {
    val bg = t.background ?: return null
    val s = 4
    val w = Math.max(2, t.width / s)
    val h = Math.max(2, t.height / s)
    val bmp = android.graphics.Bitmap.createBitmap(w, h, android.graphics.Bitmap.Config.ARGB_8888)
    try {
        val c = Canvas(bmp)
        c.scale(1f / s, 1f / s)
        val old = bg.copyBounds()
        if (old.isEmpty) bg.setBounds(0, 0, t.width, t.height)
        bg.draw(c)
        if (old.isEmpty) bg.bounds = old
        val mid = bmp.getPixel(w / 2, h / 2)
        if (Color.alpha(mid) < 40) return null
        // 왼쪽 위 모서리에서 대각선으로 들어가며 색이 반쯤 찰 때까지
        var d = 0
        val lim = Math.min(w, h) / 2
        while (d < lim && Color.alpha(bmp.getPixel(d, d)) < Color.alpha(mid) / 2) d++
        if (d == 0) return null // 각진 칸 (타일, 목록) 은 버튼이 아니다
        // 네 모서리가 다 둥글어야 버튼 (목록 묶음의 첫 줄, 끝 줄은 한쪽만 둥글다)
        if (Color.alpha(bmp.getPixel(w - 1, h - 1)) >= Color.alpha(mid) / 2 || Color.alpha(bmp.getPixel(w - 1, 0)) >= Color.alpha(mid) / 2 || Color.alpha(bmp.getPixel(0, h - 1)) >= Color.alpha(mid) / 2) return null
        val est = d * s / (1f - 0.7071f)
        // 거의 알약 모양이면 정확히 알약으로 (작은 칸은 재는 값이 조금 모자라서 모서리가 각져 뚱뚱해 보인다)
        val half = Math.min(t.width, t.height) / 2f
        return mid to (if (est >= half * 0.6f) half else est)
    } finally {
        bmp.recycle()
    }
}

/**
 * 버튼 찾기: JS 가 모든 Pressable 안에 빈 칸(probe)을 넣는다.
 * 그 Pressable 이나 안쪽에 크기가 비슷하고 색칠된 둥근 배경이 있으면 그 배경을 투명하게 하고, 그 자리에 유리를 단다.
 * (디스코드 기본 버튼은 색이 Pressable 이 아니라 안쪽 칸에 칠해져 있다)
 */
/** 버튼 표시(probe) 칸들. 처음엔 색이 없다가 나중에 칠해지는 버튼(고른 채널 줄 등)도 있어서 계속 다시 본다 */
private val probes: MutableSet<View> = Collections.newSetFromMap(WeakHashMap())

/** 이 표시 칸의 버튼에서 색칠된 둥근 배경 찾기: (그 칸, 색, 둥글기) */
private fun findButtonBg(v: View): Triple<View, Int, Float>? {
    val pane = v.parent as? ViewGroup ?: return null
    if (pane.width <= 0 || pane.height <= 0) return null
    // 화면 폭만 한 버튼도 있다 (모서리가 네 군데 다 둥근지로 목록 줄과 가른다). 너무 높은 것은 카드
    if (pane.height > dp(v, 160f)) return null
    var best: View? = null
    var bestS: Pair<Int, Float>? = null
    fun walk(x: View, d: Int) {
        if (d > 4 || x === v) return
        if (x.background != null && x.width >= pane.width * 0.6f && x.height >= pane.height * 0.6f &&
            (best == null || x.width * x.height > best!!.width * best!!.height)) {
            val smp = sampleBg(x)
            if (smp != null) {
                best = x
                bestS = smp
            }
        }
        if (x is ViewGroup) for (i in 0 until x.childCount) walk(x.getChildAt(i), d + 1)
    }
    walk(pane, 0)
    val t = best ?: return null
    val (c, r) = bestS!!
    return Triple(t, c, Math.min(r, Math.min(t.width, t.height) / 2f))
}

/**
 * 버튼 상태 다시 보기: 유리가 있으면 그 버튼의 지금 색을 다시 재서 (투명해졌으면 유리를 끄고, 색이 바뀌었으면 바꾼다),
 * 유리가 없으면 그새 색이 칠해졌는지 본다
 */
private fun recheck(v: View) {
    if (!v.isAttachedToWindow || !v.isShown) return
    val d = v.foreground as? GlassDrawable
    if (d != null) {
        val t = d.target ?: return
        val bg = t.background
        if (bg != null) unfade(bg)
        val smp = if (bg != null && t.isAttachedToWindow) sampleBg(t) else null
        if (smp == null) {
            if (!d.off) { d.off = true; d.clearBackdrop(); d.invalidateSelf() }
            // 지금 배경이 투명한지 아직 다른 칸에 칠해졌는지 모르니, 이 버튼 안을 다시 찾는다
            val f = findButtonBg(v)
            if (f != null) {
                d.retarget(f.first, f.second, f.third)
                fade(f.first.background!!, 0f)
                f.first.invalidate()
            }
            return
        }
        d.tint = smp.first
        d.off = false
        fade(bg!!, 0f)
        t.invalidate()
        d.invalidateSelf()
        return
    }
    val f = findButtonBg(v) ?: return
    fade(f.first.background!!, 0f)
    seen.add(f.first.background!!)
    f.first.invalidate()
    install(v, GlassDrawable(v, FloatArray(8) { f.third }, f.second, f.first), false)
    buttonsFound++
}

private fun probe(v: View, tries: Int) {
    probes.add(v)
    v.postDelayed({
        try {
            if (!glassOn || !v.isAttachedToWindow || v.foreground is GlassDrawable) return@postDelayed
            val pane = v.parent as? ViewGroup ?: return@postDelayed
            if (pane.width <= 0 || pane.height <= 0) {
                if (tries < 5) probe(v, tries + 1)
                return@postDelayed
            }
            probesRun++
            ensureController(v)
            recheck(v)
        } catch (e: Throwable) {
            lastError = "probe: $e"
        }
    }, if (tries == 0) 120L else 400L)
}

val liquidGlassPlugin = plugin {
    var unhooks = mutableListOf<XC_MethodHook.Unhook>()

    start {
        try { findBackdrop() } catch (t: Throwable) { backdropNote = "detect: $t" }
        if (realtime) try {
            hookModel(classLoader, unhooks)
            startSnapshots()
        } catch (t: Throwable) {
            lastError = "model: $t"
        }
        try {
            // RN 은 nativeID 를 view.setTag(R.id.view_tag_native_id, 값) 으로 단다
            unhooks += XposedHelpers.findAndHookMethod(View::class.java, "setTag", Int::class.javaPrimitiveType, Any::class.java, object : XC_MethodHook() {
                override fun afterHookedMethod(param: MethodHookParam) {
                    val tag = param.args[1] as? String ?: return
                    if (!tag.startsWith("ogui-glass")) return
                    val v = param.thisObject as View
                    try {
                        if (nativeIdKey == 0) nativeIdKey = v.resources.getIdentifier("view_tag_native_id", "id", v.context.packageName)
                        if (nativeIdKey != 0 && param.args[0] != nativeIdKey) return
                        if (v.foreground !is GlassDrawable) attach(v, tag)
                    } catch (t: Throwable) {
                        lastError = "attach: $t"
                    }
                }
            })
            // 손가락을 따라 빛이 움직인다: 창의 맨 위 뷰(DecorView)가 받는 모든 터치를 본다 (가로채지 않는다).
            // 시트 안의 스크롤이나 버튼이 터치를 가져가도 맨 위에서는 계속 보인다
            unhooks += XposedHelpers.findAndHookMethod(ViewGroup::class.java, "dispatchTouchEvent", android.view.MotionEvent::class.java, object : XC_MethodHook() {
                override fun beforeHookedMethod(param: MethodHookParam) {
                    if (!glassOn) return
                    val root = param.thisObject as View
                    if (root.parent is View) return
                    val e = param.args[0] as android.view.MotionEvent
                    when (e.actionMasked) {
                        android.view.MotionEvent.ACTION_DOWN -> {
                            // 손가락 아래의 유리 중 가장 작은 것 (시트 위의 버튼이면 버튼)
                            var best: View? = null
                            val live = synchronized(glassViews) { glassViews.filter { it.isAttachedToWindow && it.rootView === root && it.isShown && it.width > 0 } }
                            for (g in live) {
                                g.getLocationOnScreen(gl)
                                val x = e.rawX - gl[0]
                                val y = e.rawY - gl[1]
                                if (x < 0 || y < 0 || x > g.width || y > g.height) continue
                                if (best == null || g.width * g.height < best.width * best.height) best = g
                            }
                            // 모델 유리 (모든 둥근 칸) 중 손가락 아래 가장 작은 것
                            var bestM: View? = null
                            val ms = modelEntries().filter { it.value.on && it.key.isAttachedToWindow && it.key.rootView === root && it.key.isShown }.associate { it.key to it.value }
                            for ((mv, _) in ms) {
                                mv.getLocationOnScreen(gl)
                                val x = e.rawX - gl[0]
                                val y = e.rawY - gl[1]
                                if (x < 0 || y < 0 || x > mv.width || y > mv.height) continue
                                if (bestM == null || mv.width * mv.height < bestM.width * bestM.height) bestM = mv
                            }
                            if (bestM != null && (best == null || bestM.width * bestM.height < best.width * best.height)) {
                                val mv: View = bestM
                                mv.getLocationOnScreen(gl)
                                heldModel = WeakReference(mv)
                                downX = e.rawX
                                downY = e.rawY
                                val x0 = e.rawX - gl[0]
                                val y0 = e.rawY - gl[1]
                                mv.postDelayed({ if (heldModel?.get() === mv) models[mv]?.touch(true, x0, y0) }, 90L)
                                return
                            }
                            val g = best ?: return
                            g.getLocationOnScreen(gl)
                            held = WeakReference(g)
                            downX = e.rawX
                            downY = e.rawY
                            val x0 = e.rawX - gl[0]
                            val y0 = e.rawY - gl[1]
                            if (synchronized(glassViews) { g in sheetGlass }) (g.foreground as? GlassDrawable)?.touch(true, x0, y0)
                            // 버튼은 잠깐 기다렸다가 (끌려고 누른 거면 그새 움직여서 취소된다)
                            else g.postDelayed({
                                if (held?.get() === g) (g.foreground as? GlassDrawable)?.let { it.touch(true, it.tx.takeIf { _ -> it.held } ?: x0, it.ty.takeIf { _ -> it.held } ?: y0) }
                            }, 90L)
                        }
                        android.view.MotionEvent.ACTION_MOVE -> {
                            heldModel?.get()?.let { mv ->
                                val m = models[mv] ?: return
                                mv.getLocationOnScreen(gl)
                                if (Math.hypot((e.rawX - downX).toDouble(), (e.rawY - downY).toDouble()) > android.view.ViewConfiguration.get(mv.context).scaledTouchSlop) {
                                    heldModel = null
                                    if (m.held) m.touch(false, e.rawX - gl[0], e.rawY - gl[1])
                                    return
                                }
                                if (m.held) m.follow(e.rawX - gl[0], e.rawY - gl[1])
                                return
                            }
                            val g = held?.get() ?: return
                            g.getLocationOnScreen(gl)
                            val d = g.foreground as? GlassDrawable ?: return
                            // 버튼 위에서 손가락이 움직이면 목록을 끄는 중이다: 빛을 끈다 (끌 때마다 번쩍이지 않게)
                            val slop = android.view.ViewConfiguration.get(g.context).scaledTouchSlop
                            if (synchronized(glassViews) { g !in sheetGlass } && Math.hypot((e.rawX - downX).toDouble(), (e.rawY - downY).toDouble()) > slop) {
                                held = null
                                d.touch(false, e.rawX - gl[0], e.rawY - gl[1])
                                return
                            }
                            d.follow(e.rawX - gl[0], e.rawY - gl[1])
                        }
                        android.view.MotionEvent.ACTION_UP, android.view.MotionEvent.ACTION_CANCEL -> {
                            heldModel?.get()?.let { mv ->
                                heldModel = null
                                mv.getLocationOnScreen(gl)
                                val m = models[mv] ?: return
                                if (m.held) m.touch(false, e.rawX - gl[0], e.rawY - gl[1])
                                else { m.touch(true, e.rawX - gl[0], e.rawY - gl[1]); mv.postDelayed({ m.touch(false, m.tx, m.ty) }, 120L) }
                                return
                            }
                            val g = held?.get() ?: return
                            held = null
                            g.getLocationOnScreen(gl)
                            (g.foreground as? GlassDrawable)?.touch(false, e.rawX - gl[0], e.rawY - gl[1])
                        }
                    }
                }
            })
        } catch (t: Throwable) {
            lastError = "hook: $t"
        }

        registerNativeMethod("${manifest.id}.config") { args ->
            try {
                val o = JSONObject(args.getOrNull(0) as? String ?: "{}")
                glassOn = o.optBoolean("enabled", true)
                optics = MATERIALS[o.optString("material")] ?: MATERIALS.getValue("regular")
                contentAlpha = when (o.optString("material")) { "clear" -> 0.12f; "frosted" -> 0.32f; else -> 0.2f }
                synchronized(glassViews) { for (v in glassViews) v.post { v.invalidate() } }
                val ms = modelEntries().map { it.key }
                for (v in ms) v.post { decide(v); models[v]?.push() }
                for (v in synchronized(gradients) { gradients.keys.toList() }) v.post { gradientAlpha(v) }
                true
            } catch (t: Throwable) {
                lastError = "config: $t"
                false
            }
        }
        registerNativeMethod("${manifest.id}.status") {
            JSONObject()
                .put("sdk", Build.VERSION.SDK_INT)
                .put("blur", Build.VERSION.SDK_INT >= 31)
                .put("views", synchronized(glassViews) { glassViews.count { it.isAttachedToWindow } })
                .put("frames", frames)
                .put("faded", faded)
                .put("shots", shots)
                .put("mode", if (modelOn) (if (nodeBackdropMethod != null) "model+node" else "model") else backdropNote)
                .put("model", modelOn)
                .put("modelGlass", modelCount)
                .put("glass", try { glassList() } catch (t: Throwable) { "list: $t" })
                .put("glassBefore", prevList)
                .put("buttons", buttonsFound)
                .put("probes", probesSeen)
                .put("probed", probesRun)
                .put("surfaces", surfaceKinds)
                .put("tree", tree)
                .put("hooks", unhooks.size)
                .put("error", lastError ?: JSONObject.NULL)
                .toString()
        }
    }

    stop {
        for (u in unhooks) try {
            u.unhook()
        } catch (_: Throwable) {
        }
        unhooks.clear()
        for ((root, c) in controllers) try {
            root.viewTreeObserver.removeOnPreDrawListener(c)
            c.release()
        } catch (_: Throwable) {
        }
        controllers.clear()
        modelOn = false
        val ms = modelEntries().map { it.key }
        for (v in ms) v.post { decide(v) }
        for (v in synchronized(gradients) { gradients.keys.toList() }) v.post { gradientAlpha(v) }
        synchronized(glassViews) {
            for (v in glassViews) (v.foreground as? GlassDrawable)?.let { d -> v.post { d.clearBackdrop(); v.foreground = null } }
            glassViews.clear()
        }
    }
}
