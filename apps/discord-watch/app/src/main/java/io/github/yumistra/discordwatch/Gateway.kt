package io.github.yumistra.discordwatch

import android.os.Handler
import android.os.HandlerThread
import org.json.JSONArray
import org.json.JSONObject

/**
 * A single Discord gateway connection (read-only: nothing is sent besides the heartbeat, identify and resume needed to stay connected).
 * Received events are passed to [onDispatch].
 */
class Gateway(
    private val token: String,
    private val onDispatch: (type: String, d: Any?) -> Unit,
    private val onState: (String) -> Unit,
    /** When the token is wrong and retrying is pointless */
    private val onFatal: (String) -> Unit,
) {
    private val thread = HandlerThread("gateway").apply { start() }
    private val handler = Handler(thread.looper)
    private var ws: Ws? = null
    private var seq: Long? = null
    private var sessionId: String? = null
    private var resumeUrl: String? = null
    private var interval = 41250L
    private var acked = true
    private var backoff = 2000L
    private var stopped = false
    private var generation = 0

    var userId: String? = null
        private set
    var mySession: String? = null
        private set

    fun start() = handler.post { connect() }

    fun stop() {
        handler.post {
            stopped = true
            generation++
            ws?.close(1000)
            ws = null
            handler.removeCallbacksAndMessages(null)
            thread.quitSafely()
        }
    }

    private fun connect() {
        if (stopped) return
        val gen = ++generation
        acked = true
        val base = resumeUrl?.takeIf { sessionId != null } ?: "wss://gateway.discord.gg"
        onState("Connecting")
        ws = Ws("$base/?v=10&encoding=json", Listener(gen)).also { it.connect() }
    }

    private fun reconnect(resume: Boolean, delay: Long = backoff) {
        if (stopped) return
        generation++
        ws?.cancel()
        ws = null
        handler.removeCallbacksAndMessages(null)
        if (!resume) {
            sessionId = null
            seq = null
            resumeUrl = null
        }
        onState("Reconnecting in ${delay / 1000}s")
        handler.postDelayed({ connect() }, delay)
        backoff = (backoff * 2).coerceAtMost(60_000L)
    }

    private fun send(op: Int, d: Any?) {
        val o = JSONObject().put("op", op).put("d", d ?: JSONObject.NULL)
        ws?.send(o.toString())
    }

    private val beat = object : Runnable {
        override fun run() {
            if (stopped) return
            if (!acked) {
                // No reply means the connection is dead
                reconnect(resume = true, delay = 1000)
                return
            }
            acked = false
            send(1, seq)
            handler.postDelayed(this, interval)
        }
    }

    private fun identify() {
        val sid = sessionId
        if (sid != null && seq != null) {
            send(6, JSONObject().put("token", token).put("session_id", sid).put("seq", seq))
            return
        }
        val props = JSONObject()
            .put("os", "Android")
            .put("browser", "Discord Android")
            .put("device", android.os.Build.MODEL ?: "Android")
            .put("system_locale", java.util.Locale.getDefault().toLanguageTag())
        val presence = JSONObject().put("status", "unknown").put("since", 0).put("activities", JSONArray()).put("afk", true)
        // 16: dedupe user objects, 512: settings as one compressed blob (makes READY lighter)
        send(2, JSONObject().put("token", token).put("capabilities", 16 or 512).put("properties", props).put("presence", presence).put("compress", false))
    }

    private inner class Listener(private val gen: Int) : Ws.Listener {
        private fun current() = gen == generation && !stopped

        override fun onText(text: String) {
            handler.post {
                if (!current()) return@post
                val o = try {
                    JSONObject(text)
                } catch (_: Throwable) {
                    return@post
                }
                if (!o.isNull("s")) seq = o.optLong("s")
                when (o.optInt("op")) {
                    10 -> {
                        interval = o.optJSONObject("d")?.optLong("heartbeat_interval") ?: interval
                        handler.removeCallbacks(beat)
                        // Wait a little before the first heartbeat (as Discord recommends)
                        handler.postDelayed(beat, (interval * Math.random()).toLong())
                        identify()
                    }
                    11 -> acked = true
                    1 -> send(1, seq)
                    7 -> reconnect(resume = true, delay = 500)
                    9 -> reconnect(resume = o.optBoolean("d"), delay = 1000 + (Math.random() * 4000).toLong())
                    0 -> {
                        val type = o.optString("t")
                        val d = o.optJSONObject("d")
                        if (type == "READY" && d != null) {
                            sessionId = d.optString("session_id")
                            resumeUrl = d.optString("resume_gateway_url").ifBlank { null }
                            userId = d.optJSONObject("user")?.optString("id")
                            mySession = sessionId
                            backoff = 2000L
                            onState("Connected")
                        } else if (type == "RESUMED") {
                            backoff = 2000L
                            onState("Connected")
                        }
                        try {
                            onDispatch(type, o.opt("d"))
                        } catch (_: Throwable) {
                        }
                    }
                }
            }
        }

        override fun onClosed(code: Int, reason: String) = closed(code)

        override fun onFailure(t: Throwable) {
            handler.post {
                if (current()) reconnect(resume = true)
            }
        }

        private fun closed(code: Int) {
            handler.post {
                if (!current()) return@post
                when (code) {
                    // Wrong token; retrying won't help
                    4004 -> {
                        stopped = true
                        onFatal("Invalid token (4004)")
                    }
                    4007, 4009 -> reconnect(resume = false)
                    else -> reconnect(resume = true)
                }
            }
        }
    }
}
