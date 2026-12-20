package io.github.yumistra.discordwatch

import android.Manifest
import android.app.Activity
import android.app.BroadcastOptions
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import org.json.JSONObject

/**
 * Headless app. The Message Logger plugin (inside Discord) opens this transparent Activity to send commands.
 *  cmd = status | setup | deliver | clearToken | battery | uninstall
 *  setup only changes whichever of token, notify, enabled were sent.
 * Checks that the opening app is Discord and makes it the destination for records (no hard-coded package name).
 * Does the work, sends the status back to Discord and closes immediately.
 */
class ControlActivity : Activity() {
    private var handled = false
    private var waitingPermission = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 34) overrideActivityTransition(OVERRIDE_TRANSITION_OPEN, 0, 0)
    }

    override fun onResume() {
        super.onResume()
        if (handled) {
            if (!waitingPermission) close()
            return
        }
        handled = true
        try {
            handle()
        } catch (_: Throwable) {
        }
        if (!waitingPermission) close()
    }

    private fun handle() {
        val from = caller() ?: return
        Store.setTarget(this, from)
        val i = intent
        when (i.getStringExtra("cmd")) {
            "setup" -> {
                var newToken = false
                i.getStringExtra("token")?.trim()?.takeIf { it.length >= 20 }?.let {
                    if (Store.token(this) != it) {
                        Store.saveToken(this, it)
                        newToken = true
                        Status.user = ""
                        Status.userId = ""
                    }
                }
                if (i.hasExtra("notify")) Store.setNotify(this, i.getBooleanExtra("notify", true))
                if (i.hasExtra("enabled")) {
                    val on = i.getBooleanExtra("enabled", false) && Store.hasToken(this)
                    Store.setEnabled(this, on)
                    if (on) {
                        // Reconnect if switched to another account's token
                        if (newToken && Status.running) WatchService.stop(this)
                        WatchService.start(this)
                    } else {
                        WatchService.stop(this)
                        Status.state = "Off"
                    }
                }
                if (Store.enabled(this) && Store.notify(this)) askNotifications()
            }
            "clearToken" -> {
                Store.setEnabled(this, false)
                WatchService.stop(this)
                Store.clearToken(this)
                Status.state = "Off"
                Status.user = ""
                Status.userId = ""
            }
            "deliver" -> WatchService.deliver(this)
            "uninstall" -> {
                // Clear the account and records first, then open Android's uninstall dialog
                Store.setEnabled(this, false)
                WatchService.stop(this)
                Store.clearToken(this)
                Status.state = "Off"
                Status.user = ""
                Status.userId = ""
                Control.report(this)
                try {
                    startActivity(Intent(Intent.ACTION_DELETE, Uri.parse("package:$packageName")))
                } catch (_: Throwable) {
                    try {
                        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                    } catch (_: Throwable) {
                    }
                }
                return
            }
            "battery" -> askBattery()
            else -> {
                // If it's supposed to be on but stopped (e.g. the phone killed it), restart it
                if (Store.enabled(this) && Store.hasToken(this) && !Status.running) WatchService.start(this)
            }
        }
        Control.report(this)
    }

    /** Package name of the opening app. null if it isn't Discord */
    private fun caller(): String? {
        var pkg: String? = null
        if (Build.VERSION.SDK_INT >= 34) pkg = launchedFromPackage
        if (pkg == null) {
            val r = referrer
            if (r != null && r.scheme == "android-app") pkg = r.host
        }
        if (pkg == null || pkg == packageName) return null
        return if (Control.isDiscord(this, pkg)) pkg else null
    }

    private fun askNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            waitingPermission = true
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        waitingPermission = false
        Control.report(this)
        close()
    }

    private fun askBattery() {
        val pm = getSystemService(PowerManager::class.java)
        if (pm.isIgnoringBatteryOptimizations(packageName)) return
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: Throwable) {
            try {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } catch (_: Throwable) {
            }
        }
    }

    private fun close() {
        finish()
        if (Build.VERSION.SDK_INT >= 34) overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
        else @Suppress("DEPRECATION") overridePendingTransition(0, 0)
    }
}

/** Sends the status to Discord (Message Logger) */
object Control {
    const val ACTION_STATUS = "io.github.yumistra.discordwatch.STATUS"
    private var lastReport = 0L

    fun isDiscord(ctx: Context, pkg: String): Boolean = try {
        @Suppress("DEPRECATION")
        val info = ctx.packageManager.getPackageInfo(pkg, PackageManager.GET_ACTIVITIES)
        info.activities?.any { it.name.startsWith("com.discord.") } == true
    } catch (_: Throwable) {
        false
    }

    fun status(ctx: Context): JSONObject {
        val pm = ctx.getSystemService(PowerManager::class.java)
        val notif = Build.VERSION.SDK_INT < 33 || ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        val version = try {
            ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: ""
        } catch (_: Throwable) {
            ""
        }
        return JSONObject()
            .put("version", version)
            .put("enabled", Store.enabled(ctx))
            .put("hasToken", Store.hasToken(ctx))
            .put("notify", Store.notify(ctx))
            .put("running", Status.running)
            .put("state", Status.state)
            .put("user", Status.user)
            .put("userId", Status.userId)
            .put("discordOpen", Status.discordOpen)
            .put("remembered", Store.cacheSize(ctx))
            .put("queued", Store.queueSize(ctx))
            .put("deleted", Status.deleted)
            .put("edited", Status.edited)
            .put("lastSent", Status.lastSent)
            .put("notifPermission", notif)
            .put("battery", pm.isIgnoringBatteryOptimizations(ctx.packageName))
            .put("at", System.currentTimeMillis())
    }

    fun report(ctx: Context) {
        lastReport = System.currentTimeMillis()
        val i = Intent(ACTION_STATUS).setPackage(Store.target(ctx)).putExtra("json", status(ctx).toString())
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                ctx.sendBroadcast(i, null, BroadcastOptions.makeBasic().setShareIdentityEnabled(true).toBundle())
            } else ctx.sendBroadcast(i)
        } catch (_: Throwable) {
        }
    }

    private val main = android.os.Handler(android.os.Looper.getMainLooper())
    private var pending = false

    /** Frequently changing status is sent at most every 2 seconds. Changes in between are sent once more with the latest status after 2 seconds */
    fun reportSoon(ctx: Context) {
        val app = ctx.applicationContext ?: ctx
        val wait = 2000 - (System.currentTimeMillis() - lastReport)
        if (wait <= 0) return report(app)
        synchronized(this) {
            if (pending) return
            pending = true
        }
        main.postDelayed({
            synchronized(this) { pending = false }
            report(app)
        }, wait)
    }
}

/** Restart after the phone boots or the app updates (only if it was on) */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (Store.enabled(context) && Store.hasToken(context)) {
            try {
                WatchService.start(context)
            } catch (_: Throwable) {
            }
        }
    }
}

/**
 * "Send me the queued records", sent when Discord returns to the foreground (headless).
 * Discord doesn't receive records while in the background (sending to a frozen app makes Android kill it)
 */
class DeliverReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try {
            WatchService.deliver(context, drain = true)
            Control.report(context)
        } catch (_: Throwable) {
        }
    }
}
