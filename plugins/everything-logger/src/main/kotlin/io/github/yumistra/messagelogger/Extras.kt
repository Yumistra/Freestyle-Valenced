package io.github.yumistra.messagelogger

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore

/**
 * Things JS calls:
 *  - notify: phone notification for deleted messages (tapping goes to that message in Discord)
 *  - export: save log JSON to Download/EverythingLogger
 *  - takeCompanion: fetch records left by the companion app (which logs while Discord is closed)
 */
internal object Extras {
    const val CHANNEL = "message-logger-deleted"
    const val COMPANION_PACKAGE = "io.github.yumistra.discordwatch"
    const val COMPANION_ACTION = "io.github.yumistra.discordwatch.LOGS"

    @Volatile
    var companionFile: java.io.File? = null

    @Volatile
    var receiver: BroadcastReceiver? = null

    private var nextId = 0x4d4c0000

    fun notify(args: List<Any?>): Any? {
        val ctx = Tray.context ?: return "error: no context"
        val title = args.getOrNull(0)?.toString() ?: "Message deleted"
        val text = args.getOrNull(1)?.toString() ?: ""
        val url = args.getOrNull(2)?.toString() ?: ""
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Deleted messages", NotificationManager.IMPORTANCE_HIGH))
        }
        val open = Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(ctx.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
        val id = nextId++
        val pi = PendingIntent.getActivity(ctx, id, open, flags)
        val icon = ctx.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_dialog_info
        @Suppress("DEPRECATION")
        val b = if (Build.VERSION.SDK_INT >= 26) android.app.Notification.Builder(ctx, CHANNEL) else android.app.Notification.Builder(ctx)
        b.setSmallIcon(icon).setContentTitle(title).setContentText(text).setStyle(android.app.Notification.BigTextStyle().bigText(text)).setAutoCancel(true).setContentIntent(pi)
        return try {
            nm.notify("message-logger", id, b.build())
            "ok"
        } catch (t: Throwable) {
            "error: $t"
        }
    }

    fun export(args: List<Any?>): Any? {
        val ctx = Tray.context ?: return "error: no context"
        val name = args.getOrNull(0)?.toString() ?: "everything-logger.json"
        val json = args.getOrNull(1)?.toString() ?: return "error: empty"
        if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues()
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            values.put(MediaStore.MediaColumns.MIME_TYPE, "application/json")
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/EverythingLogger")
            val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return "error: could not create the file"
            val out = ctx.contentResolver.openOutputStream(uri) ?: return "error: could not write the file"
            try {
                out.write(json.toByteArray(Charsets.UTF_8))
            } finally {
                out.close()
            }
            return "Download/EverythingLogger/$name"
        }
        @Suppress("DEPRECATION")
        val dir = java.io.File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "EverythingLogger")
        dir.mkdirs()
        val f = java.io.File(dir, name)
        f.writeText(json, Charsets.UTF_8)
        return f.absolutePath
    }

    /** Opens a message link in this Discord (like tapping a notification, Discord goes to that message) */
    fun openLink(args: List<Any?>): Any? {
        val ctx = Tray.context ?: return "error: no context"
        val url = args.getOrNull(0)?.toString() ?: return "error: no url"
        if (!url.startsWith("https://discord.com/channels/")) return "error: not a message link"
        return try {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(ctx.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            "ok"
        } catch (t: Throwable) {
            "error: $t"
        }
    }

    fun takeCompanion(): Any? {
        val f = companionFile ?: return ""
        synchronized(this) {
            if (!f.exists()) return ""
            val text = f.readText(Charsets.UTF_8)
            f.delete()
            return text
        }
    }

    /** Appends records sent by the companion app to a file (JS takes them later) */
    fun append(lines: String) {
        val f = companionFile ?: return
        synchronized(this) {
            f.appendText(if (lines.endsWith("\n")) lines else lines + "\n", Charsets.UTF_8)
        }
    }

    fun register(ctx: Context) {
        if (receiver != null) return
        val r = CompanionReceiver()
        val filter = IntentFilter(COMPANION_ACTION)
        filter.addAction(Companion.ACTION_STATUS)
        try {
            if (Build.VERSION.SDK_INT >= 33) ctx.registerReceiver(r, filter, Context.RECEIVER_EXPORTED) else ctx.registerReceiver(r, filter)
            receiver = r
        } catch (t: Throwable) {
            Diag.error = t.toString()
        }
    }

    fun unregister(ctx: Context?) {
        val r = receiver ?: return
        receiver = null
        try {
            ctx?.unregisterReceiver(r)
        } catch (_: Throwable) {
        }
    }
}

/** Only accepts the companion app (since Android 14 the sending app can be verified) */
internal class CompanionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (Build.VERSION.SDK_INT >= 34) {
            val from = sentFromPackage
            if (from != null && from != Extras.COMPANION_PACKAGE) return
        }
        if (intent.action == Companion.ACTION_STATUS) {
            val json = intent.getStringExtra("json") ?: return
            if (json.length < 100_000) Companion.status = json
            return
        }
        val lines = intent.getStringExtra("lines") ?: return
        if (lines.length > 4_000_000) return
        Extras.append(lines)
    }
}

internal object Notify : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Extras.notify(args)
}

internal object Export : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Extras.export(args)
}

internal object OpenLink : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Extras.openLink(args)
}

internal object TakeCompanion : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Extras.takeCompanion()
}
