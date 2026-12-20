@file:JvmName("IntelligentCompressionPlugin")

package io.github.yumistra.intelligentcompression

import android.content.Context
import app.valenced.plugins.PluginBuilder
import app.valenced.plugins.PluginScope
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod

/**
 * Native part of Intelligent Compression.
 *  - info(uri): file size, type and name (JSON)
 *  - image(uri, targetBytes): turns an image into the largest (= best) JPEG at or under targetBytes. Runs in the background and returns a job id
 *  - job(id): status of that job (JSON)
 *  - audio(uri, bitrate) / audioJob(id): re-encodes only a video's audio at that bitrate (Audio.kt)
 * (Written as objects instead of lambdas so it doesn't depend on Kotlin stdlib lambda classes)
 */
internal object Ctx {
    @Volatile
    var context: Context? = null
}

private object Info : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Files.info(args[0].toString())
}

private object Image : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? {
        val target = (args[1] as Number).toLong()
        return Images.start(args[0].toString(), target)
    }
}

private object Job : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Images.job(args[0].toString())
}

private object AudioStart : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Audio.start(args[0].toString(), (args[1] as Number).toInt())
}

private object AudioJob : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Audio.job(args[0].toString())
}

/** config(limit, images, videos): JS reports the current channel's upload limit and settings */
private object SetConfig : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? {
        val limit = (args[0] as Number).toLong()
        if (limit > 0) Config.limit = limit
        if (args.size > 1) Config.images = args[1] == true
        if (args.size > 2) Config.videos = args[2] == true
        if (args.size > 3 && args[3] is String) Config.codec = args[3] as String
        // Load the Rust library up front (so the settings screen shows right away whether it works, and the first compression is faster)
        if (!Native.ready && Native.status == "not loaded") {
            val t = Thread(LoadNative, "intelligent-compression-load")
            t.priority = Thread.MIN_PRIORITY
            t.start()
        }
        return Diag.json(hooked)
    }
}

private object LoadNative : Runnable {
    override fun run() {
        Native.load()
    }
}

@Volatile
private var hooked = ""
private val unhooks = java.util.ArrayList<de.robv.android.xposed.XC_MethodHook.Unhook>()

private object TakeToasts : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Resolve.takeToasts()
}

private object KeepContext : Function1<Context, Unit> {
    override fun invoke(ctx: Context) {
        Ctx.context = ctx.applicationContext ?: ctx
    }
}

private object OnStart : Function1<PluginScope, Unit> {
    override fun invoke(scope: PluginScope) {
        scope.withAppContext(KeepContext)
        scope.registerNativeMethod("yumistra.intelligent-compression.info", Info)
        scope.registerNativeMethod("yumistra.intelligent-compression.image", Image)
        scope.registerNativeMethod("yumistra.intelligent-compression.job", Job)
        scope.registerNativeMethod("yumistra.intelligent-compression.audio", AudioStart)
        scope.registerNativeMethod("yumistra.intelligent-compression.audioJob", AudioJob)
        scope.registerNativeMethod("yumistra.intelligent-compression.config", SetConfig)
        scope.registerNativeMethod("yumistra.intelligent-compression.toasts", TakeToasts)
        // Where Discord prepares files (Resolve.kt)
        try {
            Resolve.loader = scope.classLoader
            val c = scope.classLoader.loadClass("com.discord.media.MediaManagerModule")
            val ms = c.declaredMethods
            var resolve: java.lang.reflect.Method? = null
            var i = 0
            while (i < ms.size) {
                val m = ms[i++]
                if (m.name == "resolveToMediaFilePath" && m.parameterTypes.size == 3) resolve = m
            }
            if (resolve != null) {
                Resolve.resolveMethod = resolve
                unhooks.add(de.robv.android.xposed.XposedBridge.hookMethod(resolve, OnResolve))
                val names = StringBuilder("resolveToMediaFilePath")
                i = 0
                while (i < ms.size) {
                    val m = ms[i++]
                    // compressVideo, which only rejects on Android, is handled the same way (when Discord calls it for file:// videos)
                    if (m.name == "compressVideo" && m.parameterTypes.size == 3) {
                        unhooks.add(de.robv.android.xposed.XposedBridge.hookMethod(m, OnResolve))
                        names.append(", compressVideo")
                    }
                }
                hooked = names.toString()
            } else {
                hooked = "resolveToMediaFilePath not found"
            }
        } catch (t: Throwable) {
            hooked = "error: " + t
        }
    }
}

private object OnStop : Function1<PluginScope, Unit> {
    override fun invoke(scope: PluginScope) {
        var i = 0
        while (i < unhooks.size) unhooks[i++].unhook()
        unhooks.clear()
    }
}

private object Build : Function1<PluginBuilder, Unit> {
    override fun invoke(b: PluginBuilder) {
        b.start(OnStart)
        b.stop(OnStop)
    }
}

@Suppress("UNUSED")
val intelligentCompressionPlugin = plugin(Build)
