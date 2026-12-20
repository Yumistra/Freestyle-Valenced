package io.github.yumistra.messagelogger

import de.robv.android.xposed.XC_MethodHook
import org.json.JSONObject
import java.io.File

/**
 * Writes messages that arrive as Discord push notifications to a file (receiving a notification starts the process even when the app is closed).
 * Discord doesn't push deletes/edits, so JS later compares these with the messages the server returns to detect deletions and edits.
 *
 * Hooked at: com.discord.notifications.client.NotificationClient.onNotificationReceived(Context, Map<String, String>, long)
 * (where FCM NotificationService.onMessageReceived converts the data to a Map and passes it on)
 */
internal object Pushes {
    @Volatile
    var file: File? = null

    /** One message (JSON) per line. Beyond this size the oldest part is dropped so it doesn't grow too large */
    private const val MAX_BYTES = 2L * 1024 * 1024

    private val lock = Any()
    private val recent = ArrayList<String>()

    fun record(data: Map<*, *>) {
        val type = data["type"]?.toString()
        if (type != null && type != "MESSAGE_CREATE") return
        val id = data["message_id"]?.toString() ?: return
        val channel = data["channel_id"]?.toString() ?: return
        synchronized(lock) {
            if (recent.contains(id)) return
            recent.add(id)
            if (recent.size > 300) recent.removeAt(0)
        }
        val o = JSONObject()
        o.put("id", id)
        o.put("channel_id", channel)
        for (key in KEYS) {
            val v = data[key]?.toString() ?: continue
            o.put(key, v)
        }
        o.put("received_at", System.currentTimeMillis())
        append(o.toString())
    }

    private fun append(line: String) {
        val f = file ?: return
        synchronized(lock) {
            try {
                if (f.exists() && f.length() > MAX_BYTES) {
                    // Keep only the latter half (at a line boundary)
                    val text = read(f)
                    var cut = text.length / 2
                    while (cut < text.length && text[cut] != '\n') cut++
                    write(f, if (cut < text.length) text.substring(cut + 1) else "", false)
                }
                write(f, line + "\n", true)
            } catch (_: Throwable) {
            }
        }
    }

    /** Cleared once JS takes it */
    fun take(): String {
        val f = file ?: return ""
        synchronized(lock) {
            return try {
                if (!f.exists()) return ""
                val text = read(f)
                write(f, "", false)
                text
            } catch (_: Throwable) {
                ""
            }
        }
    }

    private fun read(f: File): String {
        val input = java.io.FileInputStream(f)
        try {
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(8192)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
            }
            return String(out.toByteArray(), java.nio.charset.StandardCharsets.UTF_8)
        } finally {
            input.close()
        }
    }

    private fun write(f: File, text: String, append: Boolean) {
        val output = java.io.FileOutputStream(f, append)
        try {
            output.write(text.toByteArray(java.nio.charset.StandardCharsets.UTF_8))
        } finally {
            output.close()
        }
    }

    private val KEYS = arrayOf(
        "message_content", "message_flags", "message_type_", "guild_id", "channel_type", "channel_name", "parent_id",
        "user_id", "user_username", "user_global_name", "user_discriminator", "user_avatar",
        "sent_at_ms", "image_url", "image_count", "video_count", "message_reference_type", "is_from_current_user",
    )
}

internal class OnPush(private val mapAt: Int) : XC_MethodHook() {
    override fun beforeHookedMethod(param: MethodHookParam) {
        try {
            val arg = param.args[mapAt] ?: return
            // Old: the Map as is. New Discord: FirebaseMessagingService.onMessageReceived(RemoteMessage) → getData()
            val data = (arg as? Map<*, *>) ?: (arg.javaClass.getMethod("getData").invoke(arg) as? Map<*, *>) ?: return
            Pushes.record(data)
        } catch (t: Throwable) {
            Diag.error = t.toString()
        }
    }
}
