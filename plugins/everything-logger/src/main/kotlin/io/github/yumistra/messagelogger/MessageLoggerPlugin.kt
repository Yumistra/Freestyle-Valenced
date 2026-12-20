@file:JvmName("MessageLoggerPlugin")

package io.github.yumistra.messagelogger

import android.text.SpannableStringBuilder
import app.valenced.plugins.PluginBuilder
import app.valenced.plugins.PluginScope
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge

/**
 * Right before message text goes on screen (SimpleDraweeSpanTextView.setDraweeSpanStringBuilder),
 * the markers JS inserted are turned into the same look as Discord's "(edited)" and timestamp text (Markers.kt).
 * (Written as objects instead of lambdas so it doesn't depend on kotlin.jvm.internal.Lambda)
 */
private object Hooks {
    var unhook: XC_MethodHook.Unhook? = null
    var decoUnhook: XC_MethodHook.Unhook? = null
    var bgUnhook: XC_MethodHook.Unhook? = null
    val pushUnhooks = ArrayList<XC_MethodHook.Unhook>()

    fun start(scope: PluginScope) {
        // Record messages that arrive as notifications (doesn't need a screen, so first)
        try {
            Pushes.file = java.io.File(scope.storageDir, "pushed.jsonl")
            scope.registerNativeMethod("yumistra.everything-logger.takePushed", TakePushed)
            scope.registerNativeMethod("yumistra.everything-logger.tray", ReadTray)
            scope.registerNativeMethod("yumistra.everything-logger.status", Status)
            scope.registerNativeMethod("yumistra.everything-logger.notify", Notify)
            scope.registerNativeMethod("yumistra.everything-logger.export", Export)
            scope.registerNativeMethod("yumistra.everything-logger.takeCompanion", TakeCompanion)
            scope.registerNativeMethod("yumistra.everything-logger.companion", CompanionSend)
            scope.registerNativeMethod("yumistra.everything-logger.openLink", OpenLink)
            scope.registerNativeMethod("yumistra.everything-logger.companionStatus", CompanionRead)
            Backup.dir = scope.storageDir
            scope.registerNativeMethod("yumistra.everything-logger.backupWrite", BackupWrite)
            scope.registerNativeMethod("yumistra.everything-logger.backupRead", BackupRead)
            scope.registerNativeMethod("yumistra.everything-logger.backupInfo", BackupInfo)
            Migrate.dir = scope.storageDir
            scope.registerNativeMethod("yumistra.everything-logger.migrate", RunMigrate)
            Extras.companionFile = java.io.File(scope.storageDir, "companion.jsonl")
            scope.withAppContext(KeepContext)
            val client = scope.classLoader.loadClass("com.discord.notifications.client.NotificationClient")
            val ms = client.declaredMethods
            var k = 0
            val names = StringBuilder()
            while (k < ms.size) {
                val m = ms[k++]
                // Every place that receives notification data (Map): push (onNotificationReceived), app-posted notifications (showLocalNotification), shared (showNotification)
                if (m.name != "onNotificationReceived" && m.name != "showNotification" && m.name != "showLocalNotification") continue
                val p = m.parameterTypes
                var mapAt = -1
                var q = 0
                while (q < p.size) {
                    if (Map::class.java.isAssignableFrom(p[q]) && mapAt < 0) mapAt = q
                    q++
                }
                if (mapAt < 0) continue
                pushUnhooks.add(XposedBridge.hookMethod(m, OnPush(mapAt)))
                if (names.length > 0) names.append(", ")
                names.append(m.name)
            }
            Diag.hooked = names.toString()
        } catch (t: Throwable) {
            Diag.error = t.toString()
        }
        // New Discord versions have no NotificationClient → hook the push service (onMessageReceived) directly
        if (pushUnhooks.isEmpty()) {
            try {
                val svc = scope.classLoader.loadClass("com.discord.notifications.service.NotificationService")
                val ms = svc.declaredMethods
                var k = 0
                while (k < ms.size) {
                    val m = ms[k++]
                    if (m.name == "onMessageReceived" && m.parameterTypes.size == 1) {
                        pushUnhooks.add(XposedBridge.hookMethod(m, OnPush(0)))
                        Diag.hooked = "NotificationService.onMessageReceived"
                        Diag.error = ""
                    }
                }
            } catch (t: Throwable) {
                Diag.error = t.toString()
            }
        }
        val view = scope.classLoader.loadClass("com.facebook.drawee.span.SimpleDraweeSpanTextView")
        val methods = view.declaredMethods
        var set: java.lang.reflect.Method? = null
        var i = 0
        while (i < methods.size) {
            val m = methods[i++]
            if (m.name == "setDraweeSpanStringBuilder" && m.parameterTypes.size == 1) set = m
        }
        try {
            RowBackground.listClass = scope.classLoader.loadClass("androidx.recyclerview.widget.RecyclerView")
            // When Discord sets a different background on a row that has our background (RowBackground.OnSetBackground)
            bgUnhook = XposedBridge.hookMethod(android.view.View::class.java.getDeclaredMethod("setBackgroundDrawable", android.graphics.drawable.Drawable::class.java), OnSetBackground)
        } catch (t: Throwable) {
            Diag.error = t.toString()
        }
        // The red (n) on reaction buttons below chat messages
        try {
            Pills.start(scope.classLoader)
        } catch (t: Throwable) {
            Diag.error = t.toString()
        }
        unhook = XposedBridge.hookMethod(set ?: return, Before)
    }

    fun stop() {
        Extras.unregister(Tray.context)
        unhook?.unhook()
        unhook = null
        Pills.stop()
        decoUnhook?.unhook()
        decoUnhook = null
        bgUnhook?.unhook()
        bgUnhook = null
        var i = 0
        while (i < pushUnhooks.size) pushUnhooks[i++].unhook()
        pushUnhooks.clear()
    }
}

private object Before : XC_MethodHook() {
    override fun beforeHookedMethod(param: MethodHookParam) {
        val text = param.args[0] as? SpannableStringBuilder ?: return
        try {
            styleMarkers(text, param.thisObject as? android.view.View)
        } catch (_: Throwable) {
        }
        try {
            RowBackground.update(param.thisObject as? android.view.View, text)
        } catch (_: Throwable) {
        }
    }
}

private object TakePushed : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Pushes.take()
}

private object ReadTray : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Tray.read()
}

private object Status : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Diag.json()
}

private object KeepContext : Function1<android.content.Context, Unit> {
    override fun invoke(ctx: android.content.Context) {
        Tray.context = ctx.applicationContext ?: ctx
        // Receiving records from the companion app only while Discord is in the foreground (JS toggles it with listen / mute).
        // Discord sometimes starts headless because of a notification; if receiving were on then, a broadcast arriving while frozen would kill it
    }
}

private object OnStart : Function1<PluginScope, Unit> {
    override fun invoke(scope: PluginScope) = Hooks.start(scope)
}

private object OnStop : Function1<PluginScope, Unit> {
    override fun invoke(scope: PluginScope) = Hooks.stop()
}

private object Build : Function1<PluginBuilder, Unit> {
    override fun invoke(b: PluginBuilder) {
        b.start(OnStart)
        b.stop(OnStop)
    }
}

@Suppress("UNUSED")
val messageLoggerPlugin = plugin(Build)
