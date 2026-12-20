@file:JvmName("BetterFontScalePlugin")

package io.github.yumistra.betterfontscale

import android.app.Activity
import android.app.AndroidAppHelper
import android.content.Context
import android.content.res.Configuration
import android.content.res.Resources
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedHelpers
import org.json.JSONObject
import java.util.WeakHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Better Font Scale (Aliucord's RazerTexz/BetterFontScale, ported to Valenced).
 * Recognizes Android text views (TextView) in Discord's chat screen by ID name and changes them to the chosen text size (sp).
 * Like the original it intercepts TextView.setRawTextSize, and also re-applies on attach and on settings change (no restart).
 */

private val main = Handler(Looper.getMainLooper())

/** Kind → text size (sp). 0 means Discord's default */
private val sizes = ConcurrentHashMap<String, Float>()

/** Resource ID → name (so it isn't looked up every time) */
private val names = ConcurrentHashMap<Int, String>()

/** Size Discord originally set (px). Used when resetting to 0 */
private val original = WeakHashMap<TextView, Float>()

/** We're changing it (so it isn't recorded as the original size) */
private var applying = false

/** Global Discord text scale (multiplied with the phone's text size). 1 leaves it unchanged */
@Volatile private var allScale = 1f
private const val PREFS = "yumistra.better-font-scale"

/** Text scale from phone settings */
private fun systemFontScale() = Resources.getSystem().configuration.fontScale

/** The context this screen (Activity) will use, with only the font scale changed */
private fun scaled(base: Context): Context {
    if (allScale == 1f) return base
    val cfg = Configuration(base.resources.configuration)
    cfg.fontScale = systemFontScale() * allScale
    return base.createConfigurationContext(cfg)
}

/** Font scale of the app-wide resources (React Native reads the font scale from here) */
@Suppress("DEPRECATION")
private fun scaleResources(res: Resources?) {
    if (res == null) return
    val cfg = Configuration(res.configuration)
    val want = systemFontScale() * allScale
    if (cfg.fontScale == want) return
    cfg.fontScale = want
    res.updateConfiguration(cfg, res.displayMetrics)
}

@Volatile private var lastError = ""
@Volatile private var hits = 0

private fun nameOf(v: View): String {
    val id = v.id
    if (id == View.NO_ID || id == 0) return ""
    return names.getOrPut(id) {
        try {
            v.resources.getResourceEntryName(id)
        } catch (e: Throwable) {
            ""
        }
    }
}

/** Whether the view is inside a message (walks up looking for the message view) */
private fun inMessage(v: View): Boolean {
    var p = v.parent
    var i = 0
    while (p is View && i < 16) {
        val n = nameOf(p)
        if (n == "message_view" || n == "content_container") return true
        if (p.javaClass.name.contains("MessageView")) return true
        p = p.parent
        i++
    }
    return false
}

/** Whether any ancestor's name or type contains the word */
private fun underAny(v: View, vararg words: String): Boolean {
    var p = v.parent
    var i = 0
    while (p is View && i < 16) {
        val n = nameOf(p).lowercase()
        val c = p.javaClass.name.lowercase()
        if (words.any { n.contains(it) || c.contains(it) }) return true
        p = p.parent
        i++
    }
    return false
}

/** Which kind this text view is. null if unknown */
private fun categoryOf(tv: TextView): String? {
    when (nameOf(tv)) {
        "author_name", "username_text", "userName", "chat_list_adapter_item_text_name" -> return "username"
        "timestamp_view", "chat_list_adapter_item_text_timestamp" -> return "timestamp"
        "reply_text", "reply_author_name" -> return "reply"
        "chat_input_edit_text", "text_input" -> return "chatbox"
        "message_tag_view", "reply_message_tag_view" -> return "tags"
        "chat_list_adapter_item_text", "message_content" -> return "messages"
    }
    // The rest are determined by what they're inside (unknown before attaching)
    if (tv.parent == null || !inMessage(tv)) return null
    if (underAny(tv, "embed")) return "embeds"
    if (underAny(tv, "reaction")) return "reactions"
    if (nameOf(tv) == "content") return "messages"
    return "chatOther"
}

private fun spToPx(tv: TextView, sp: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp, tv.resources.displayMetrics)

/**
 * Kinds that need the global scale (All text) multiplied in separately.
 * Discord computes message body sizes itself, so they don't follow Android's font scale.
 */
private val FOLLOW_ALL = setOf("messages", "embeds")

/** Applies the current settings (on attach and on settings change) */
private fun fit(tv: TextView) {
    val cat = categoryOf(tv) ?: return
    val sp = sizes[cat] ?: 0f
    val base = synchronized(original) { original[tv] ?: tv.textSize.also { original[tv] = it } }
    val want = when {
        sp > 0f -> spToPx(tv, sp)
        cat in FOLLOW_ALL -> base * allScale
        else -> base
    }
    if (tv.textSize == want) return
    applying = true
    try {
        tv.setTextSize(TypedValue.COMPLEX_UNIT_PX, want)
    } finally {
        applying = false
    }
}

/** Root views of every window on screen */
private fun rootViews(): List<View> =
    try {
        val wmg = Class.forName("android.view.WindowManagerGlobal")
        val inst = wmg.getMethod("getInstance").invoke(null)
        val f = wmg.getDeclaredField("mViews").apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        (f.get(inst) as? List<View>)?.toList() ?: emptyList()
    } catch (e: Throwable) {
        lastError = "roots: $e"
        emptyList()
    }

private fun walk(v: View, each: (View) -> Unit) {
    each(v)
    if (v is ViewGroup) for (i in 0 until v.childCount) walk(v.getChildAt(i), each)
}

private fun fitAll() {
    for (r in rootViews()) walk(r) { if (it is TextView) fit(it) }
}

/** Text views visible on screen (used to discover new kinds) */
private fun scan(): String {
    val out = StringBuilder()
    var n = 0
    for (r in rootViews()) walk(r) { v ->
        if (v is TextView && v.isShown && n < 200) {
            val dm = v.resources.displayMetrics
            val sp = v.textSize / (TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 1f, dm))
            val text = v.text?.toString().orEmpty().replace('\n', ' ').take(24)
            out.append(nameOf(v).ifEmpty { "-" }).append(" | ").append(v.javaClass.simpleName)
                .append(" | ").append("%.1f".format(sp)).append("sp | ").append(categoryOf(v) ?: "-")
                .append(" | ").append(text).append('\n')
            n++
        }
    }
    return out.toString()
}

val betterFontScalePlugin = plugin {
    var unhooks = emptyList<XC_MethodHook.Unhook>()

    start {
        val hooks = mutableListOf<XC_MethodHook.Unhook>()
        // Global Discord font scale: apply the saved value to app resources and newly created screens (a restart is needed for everything to match after changing)
        try {
            val app = AndroidAppHelper.currentApplication()
            allScale = app?.getSharedPreferences(PREFS, Context.MODE_PRIVATE)?.getFloat("all", 1f) ?: 1f
            scaleResources(app?.resources)
        } catch (e: Throwable) {
            lastError = "scale: $e"
        }
        try {
            hooks += XposedHelpers.findAndHookMethod(
                Activity::class.java,
                "attachBaseContext",
                Context::class.java,
                object : XC_MethodHook() {
                    override fun beforeHookedMethod(param: MethodHookParam) {
                        val base = param.args[0] as? Context ?: return
                        try {
                            param.args[0] = scaled(base)
                        } catch (e: Throwable) {
                            lastError = "activity scale: $e"
                        }
                    }
                },
            )
        } catch (e: Throwable) {
            lastError = "attachBaseContext: $e"
        }
        // Same place as the original: swap in our size when the text size is set
        try {
            hooks += XposedHelpers.findAndHookMethod(
                TextView::class.java,
                "setRawTextSize",
                Float::class.javaPrimitiveType,
                Boolean::class.javaPrimitiveType,
                object : XC_MethodHook() {
                    override fun beforeHookedMethod(param: MethodHookParam) {
                        val tv = param.thisObject as? TextView ?: return
                        val cat = categoryOf(tv) ?: return
                        if (!applying) synchronized(original) { original[tv] = param.args[0] as Float }
                        val sp = sizes[cat] ?: 0f
                        if (sp > 0f) {
                            param.args[0] = spToPx(tv, sp)
                            hits++
                        } else if (cat in FOLLOW_ALL && allScale != 1f) {
                            param.args[0] = (param.args[0] as Float) * allScale
                            hits++
                        }
                    }
                },
            )
        } catch (e: Throwable) {
            lastError = "setRawTextSize: $e"
        }
        // On attaching to the screen (only then can we tell whether it's inside a message)
        try {
            hooks += XposedHelpers.findAndHookMethod(
                View::class.java,
                "onAttachedToWindow",
                object : XC_MethodHook() {
                    override fun afterHookedMethod(param: MethodHookParam) {
                        val tv = param.thisObject as? TextView ?: return
                        if (sizes.isEmpty() && allScale == 1f) return
                        try {
                            fit(tv)
                        } catch (e: Throwable) {
                        }
                    }
                },
            )
        } catch (e: Throwable) {
            lastError = "attach: $e"
        }
        unhooks = hooks

        registerNativeMethod("${manifest.id}.config") { args ->
            try {
                val o = JSONObject(args.getOrNull(0) as? String ?: "{}")
                // The global scale (%) is separate: saved and used from the start on the next launch
                val all = (o.optDouble("all", 100.0).toFloat() / 100f).let { if (it <= 0f) 1f else it.coerceIn(0.5f, 3f) }
                o.remove("all")
                if (all != allScale) {
                    allScale = all
                    try {
                        AndroidAppHelper.currentApplication()?.getSharedPreferences(PREFS, Context.MODE_PRIVATE)?.edit()?.putFloat("all", all)?.apply()
                    } catch (e: Throwable) {
                        lastError = "save: $e"
                    }
                }
                for (k in o.keys()) {
                    val v = o.optDouble(k, 0.0).toFloat()
                    if (v > 0f) sizes[k] = v.coerceIn(4f, 80f) else sizes.remove(k)
                }
                main.post {
                    try {
                        fitAll()
                    } catch (e: Throwable) {
                        lastError = "apply: $e"
                    }
                }
                true
            } catch (e: Throwable) {
                lastError = "config: $e"
                false
            }
        }
        registerNativeMethod("${manifest.id}.scan") {
            var result = ""
            val done = CountDownLatch(1)
            main.post {
                try {
                    result = scan()
                } catch (e: Throwable) {
                    result = "scan failed: $e"
                }
                done.countDown()
            }
            done.await(3, TimeUnit.SECONDS)
            result
        }
        registerNativeMethod("${manifest.id}.status") {
            mapOf("sizes" to sizes.toString(), "changed" to hits, "all" to allScale, "systemFontScale" to systemFontScale(), "error" to lastError)
        }
    }

    stop {
        for (u in unhooks) try {
            u.unhook()
        } catch (e: Throwable) {
        }
        unhooks = emptyList()
        sizes.clear()
        main.post {
            try {
                fitAll()
            } catch (e: Throwable) {
            }
        }
    }
}
