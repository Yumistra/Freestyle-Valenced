package io.github.yumistra.messagelogger

import android.app.ActivityOptions
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import org.json.JSONObject

/**
 * Controls the companion app (Discord Watch). The app has no UI, so commands are sent by opening a transparent Activity
 * (an Activity can be opened even when Discord can't see the app). The app replies with its status via broadcast (CompanionReceiver).
 *  companion(cmd, json): cmd = status | setup | deliver | clearToken | battery | uninstall | appInfo (app info screen, opened here), json = only the ones to send of {"token","enabled","notify"}
 *  Returns: "ok" | "missing" (app not installed) | "error: ..."
 *  companionStatus(): the status JSON the app last sent ("" if none)
 */
internal object Companion {
    const val ACTIVITY = "io.github.yumistra.discordwatch.ControlActivity"
    const val ACTION_STATUS = "io.github.yumistra.discordwatch.STATUS"
    const val DELIVER = "io.github.yumistra.discordwatch.DELIVER"

    @Volatile
    var status: String = ""

    fun send(args: List<Any?>): Any? {
        val ctx = Tray.context ?: return "error: no context"
        val cmd = args.getOrNull(0)?.toString() ?: "status"
        // Stop receiving when Discord goes to the background.
        // Android force-kills a frozen background app if it can't deliver a broadcast to it
        // ("Can't deliver broadcast"). Records and status the app sends every few seconds were crashing Discord
        if (cmd == "mute") {
            Extras.unregister(ctx)
            return "ok"
        }
        if (cmd == "listen") {
            Extras.register(ctx)
            // Ask for the records accumulated meanwhile (since 1.1.5; a broadcast that doesn't open any UI)
            try {
                ctx.sendBroadcast(Intent(DELIVER).setPackage(Extras.COMPANION_PACKAGE))
            } catch (_: Throwable) {
            }
            return "ok"
        }
        // App info screen (for uninstalling the old app: Discord has no permission to open the uninstall dialog itself)
        if (cmd == "appInfo") {
            return try {
                ctx.startActivity(
                    Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:${Extras.COMPANION_PACKAGE}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
                "ok"
            } catch (t: Throwable) {
                "error: $t"
            }
        }
        val i = Intent()
            .setClassName(Extras.COMPANION_PACKAGE, ACTIVITY)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
            .putExtra("cmd", cmd)
        val raw = args.getOrNull(1)?.toString()
        if (!raw.isNullOrBlank()) {
            try {
                val o = JSONObject(raw)
                if (o.has("token")) i.putExtra("token", o.optString("token"))
                if (o.has("enabled")) i.putExtra("enabled", o.optBoolean("enabled"))
                if (o.has("notify")) i.putExtra("notify", o.optBoolean("notify"))
            } catch (t: Throwable) {
                return "error: $t"
            }
        }
        return try {
            // So the app can verify the opener is this Discord (Android 14+)
            if (Build.VERSION.SDK_INT >= 34) ctx.startActivity(i, ActivityOptions.makeBasic().setShareIdentityEnabled(true).toBundle())
            else ctx.startActivity(i)
            "ok"
        } catch (_: ActivityNotFoundException) {
            if (installed(ctx)) "outdated" else "missing"
        } catch (t: Throwable) {
            "error: $t"
        }
    }
}

/** Whether the app is installed (may be false if Discord can't see it) */
private fun installed(ctx: android.content.Context): Boolean = try {
    ctx.packageManager.getPackageInfo(Extras.COMPANION_PACKAGE, 0)
    true
} catch (_: Throwable) {
    false
}

internal object CompanionSend : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Companion.send(args)
}

internal object CompanionRead : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Companion.status
}
