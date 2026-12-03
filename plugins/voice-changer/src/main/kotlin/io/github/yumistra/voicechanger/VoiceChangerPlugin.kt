@file:JvmName("VoiceChangerPlugin")

package io.github.yumistra.voicechanger

import android.media.AudioFormat
import android.media.AudioRecord
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.WeakHashMap

/**
 * Voice Changer 의 네이티브 부분.
 * 디스코드(WebRTC JavaAudioDeviceModule)는 마이크를 android.media.AudioRecord.read 로 읽는다.
 * read 가 끝난 직후, 디스코드가 그 소리를 쓰기 전에 버퍼 안의 소리를 그 자리에서 바꾼다.
 *  - girl / baby: 목소리를 높인다 (+ 저음을 깎는다)
 *  - mommy: 조금 높이고 따뜻하고 부드럽게
 *  - deep: 목소리를 낮춘다 (+ 저음을 키운다)
 *  - bad: 싸구려 마이크처럼 저음, 고음을 깎고 중간만 남겨 크게 키우고 찢어지게 (BAD VOICE)
 */

@Volatile private var voice = "off"
/** 직접 맞춤: 음높이, 목소리 결 (반음) */
@Volatile internal var customPitch = 0.0
@Volatile internal var customFormant = 0.0
@Volatile private var hooked = false
@Volatile private var reads = 0L
@Volatile private var processed = 0L
/** 마지막으로 마이크 소리를 바꾼 때 (음성 메시지 파일을 두 번 바꾸지 않게) */
@Volatile internal var lastProcessedAt = 0L
@Volatile private var rate = 0
@Volatile private var channels = 0
@Volatile private var format = 0
@Volatile private var lastError: String? = null
@Volatile private var javaInputHook = false
/** 디스코드가 실제로 물어봐서 자바 입력으로 바꿨는지 (음성 엔진이 만들어질 때) */
@Volatile private var javaInputForced = false

// ── 소리 처리 ──────────────────────────────────────────────────────────

/** RBJ 바이쿼드 필터 */
private class Biquad(kind: Int, sr: Float, f: Float, q: Float = 0.707f, gainDb: Float = 0f) {
    private var b0 = 1f
    private var b1 = 0f
    private var b2 = 0f
    private var a1 = 0f
    private var a2 = 0f
    private var z1 = 0f
    private var z2 = 0f

    init {
        val w = (2.0 * Math.PI * Math.min(f.toDouble(), sr * 0.45) / sr)
        val cos = Math.cos(w)
        val alpha = Math.sin(w) / (2 * q)
        val a = Math.pow(10.0, gainDb / 40.0)
        var nb0: Double
        var nb1: Double
        var nb2: Double
        var na0: Double
        var na1: Double
        var na2: Double
        when (kind) {
            LP -> {
                nb0 = (1 - cos) / 2; nb1 = 1 - cos; nb2 = (1 - cos) / 2
                na0 = 1 + alpha; na1 = -2 * cos; na2 = 1 - alpha
            }
            HP -> {
                nb0 = (1 + cos) / 2; nb1 = -(1 + cos); nb2 = (1 + cos) / 2
                na0 = 1 + alpha; na1 = -2 * cos; na2 = 1 - alpha
            }
            PEAK -> {
                nb0 = 1 + alpha * a; nb1 = -2 * cos; nb2 = 1 - alpha * a
                na0 = 1 + alpha / a; na1 = -2 * cos; na2 = 1 - alpha / a
            }
            else -> { // LOW_SHELF
                val s = 2 * Math.sqrt(a) * alpha
                nb0 = a * ((a + 1) - (a - 1) * cos + s)
                nb1 = 2 * a * ((a - 1) - (a + 1) * cos)
                nb2 = a * ((a + 1) - (a - 1) * cos - s)
                na0 = (a + 1) + (a - 1) * cos + s
                na1 = -2 * ((a - 1) + (a + 1) * cos)
                na2 = (a + 1) + (a - 1) * cos - s
            }
        }
        b0 = (nb0 / na0).toFloat(); b1 = (nb1 / na0).toFloat(); b2 = (nb2 / na0).toFloat()
        a1 = (na1 / na0).toFloat(); a2 = (na2 / na0).toFloat()
    }

    fun run(x: Float): Float {
        val y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        return y
    }

    companion object {
        const val LP = 0
        const val HP = 1
        const val PEAK = 2
        const val LOW_SHELF = 3
    }
}

/** 채널 하나의 처리 사슬 */
internal class Chain(val kind: String, sr: Int) {
    // 음높이 배율, 목소리 결 배율 (사람 목소리 결은 음높이만큼 다 옮기지 않아야 자연스럽다: 여자 목소리는 결이 약 1.15~1.2 배)
    private val pitch: Vocoder? = when (kind) {
        "girl" -> Vocoder(sr, 1.5f, 1.2f)
        "deep" -> Vocoder(sr, 0.7f, 0.82f)
        "baby" -> Vocoder(sr, 1.75f, 1.32f)
        "mommy" -> Vocoder(sr, 1.38f, 1.14f)
        // L (데스노트) 의 음성 변조기: 아주 낮고 결이 큰, 기계로 바꾼 목소리
        "l" -> Vocoder(sr, 0.66f, 0.78f)
        "custom" -> Vocoder(sr, Math.pow(2.0, customPitch / 12.0).toFloat(), Math.pow(2.0, customFormant / 12.0).toFloat())
        "learned" -> learnedVocoder(sr)
        else -> null
    }
    private var t = 0.0
    private val ringStep = 2.0 * Math.PI * 62.0 / sr
    private val filters: Array<Biquad> = when (kind) {
        "girl" -> arrayOf(Biquad(Biquad.HP, sr.toFloat(), 150f), Biquad(Biquad.PEAK, sr.toFloat(), 3000f, 1f, 2f))
        "deep" -> arrayOf(Biquad(Biquad.LOW_SHELF, sr.toFloat(), 200f, 0.707f, 4f), Biquad(Biquad.LP, sr.toFloat(), 7000f))
        "baby" -> arrayOf(Biquad(Biquad.HP, sr.toFloat(), 250f), Biquad(Biquad.LP, sr.toFloat(), 7000f))
        "l" -> arrayOf(Biquad(Biquad.HP, sr.toFloat(), 110f), Biquad(Biquad.PEAK, sr.toFloat(), 1800f, 1.2f, 4f), Biquad(Biquad.LP, sr.toFloat(), 4200f))
        // 엄마 목소리: 조금만 높이고, 따뜻하게(400 Hz 언저리), 부드럽게(높은 쪽을 살짝 깎는다)
        "mommy" -> arrayOf(Biquad(Biquad.HP, sr.toFloat(), 120f), Biquad(Biquad.PEAK, sr.toFloat(), 400f, 0.9f, 2f), Biquad(Biquad.LP, sr.toFloat(), 8000f))
        // BAD VOICE (받은 샘플 소리 분석): 낮은 소리가 가장 크고 높은 소리로 갈수록 고르게 줄어드는, 저음이 터지는 찢어진 마이크.
        // 찢기 전에는 아주 낮은 웅웅거림만 깎는다 (말소리는 다 남겨서 찢어져도 말이 들린다)
        "bad" -> arrayOf(Biquad(Biquad.HP, sr.toFloat(), 80f))
        else -> emptyArray()
    }
    /** 찢은 뒤에 저음을 키우고 높은 쪽을 부드럽게 (샘플의 소리 모양) */
    private val post: Array<Biquad> = if (kind == "bad") arrayOf(
        Biquad(Biquad.LOW_SHELF, sr.toFloat(), 250f, 0.707f, 6f),
        Biquad(Biquad.PEAK, sr.toFloat(), 500f, 0.8f, 4f),
        Biquad(Biquad.LP, sr.toFloat(), 7000f),
    ) else emptyArray()
    private var hold = 0f
    private var holdLeft = 0
    private var env = 0f

    fun run(x0: Float): Float {
        var x = pitch?.run(x0) ?: x0
        for (f in filters) x = f.run(x)
        if (kind == "l") {
            // 쇠 울림 (링 변조를 반쯤 섞는다) 과 살짝 눌러 기계 소리처럼
            t += ringStep
            if (t > 2 * Math.PI) t -= 2 * Math.PI
            x *= (0.6 + 0.4 * Math.sin(t)).toFloat()
            x = Math.tanh((x * 1.8f).toDouble()).toFloat() * 0.8f
        }
        if (kind == "bad") {
            // 말할 때만 키운다: 조용할 때 키우면 잡음만 커진다 (노이즈 게이트)
            val ax = Math.abs(x)
            env = if (ax > env) env + (ax - env) * 0.02f else env * 0.9995f
            val gate = Math.min(1f, Math.max(0f, (env - 0.006f) / 0.015f))
            // 아주 세게 키워서 찢어지게 (거의 모든 소리가 최대 크기로 눌린다)
            x = Math.tanh((x * 18f).toDouble()).toFloat()
            for (f in post) x = f.run(x)
            // 저음을 키워서 넘친 것을 다시 부드럽게 눌러 시끄럽지만 깨지지는 않게
            x = Math.tanh(x.toDouble()).toFloat() * 0.85f * gate
        }
        return x
    }
}

private class State(val kind: String, val sr: Int, val ch: Int) {
    val chains = Array(Math.max(1, ch)) { Chain(kind, sr) }
}

private val states = WeakHashMap<AudioRecord, State>()

private fun stateOf(rec: AudioRecord): State? {
    val kind = voice
    if (kind == "off") return null
    // 내 목소리를 배우려고 녹음하는 중이면 바꾸지 않는다
    if (rec === learnRec) return null
    val sr = try { rec.sampleRate } catch (_: Throwable) { 48000 }
    val ch = try { rec.channelCount } catch (_: Throwable) { 1 }
    synchronized(states) {
        val s = states[rec]
        if (s != null && s.kind == kind && s.sr == sr && s.ch == ch) return s
        val n = State(kind, sr, ch)
        states[rec] = n
        return n
    }
}

private fun clamp(v: Float) = if (v > 1f) 1f else if (v < -1f) -1f else v

/** 16 비트 소리 (ByteBuffer) */
private fun runBytes16(st: State, buf: ByteBuffer, start: Int, bytes: Int) {
    val b = buf.duplicate().order(ByteOrder.LITTLE_ENDIAN)
    var i = start
    var c = 0
    val end = Math.min(start + bytes, b.limit()) - 1
    while (i < end) {
        val x = b.getShort(i) / 32768f
        val y = clamp(st.chains[c].run(x))
        b.putShort(i, (y * 32767f).toInt().toShort())
        c = (c + 1) % st.chains.size
        i += 2
    }
}

private fun runBytesFloat(st: State, buf: ByteBuffer, start: Int, bytes: Int) {
    val b = buf.duplicate().order(ByteOrder.nativeOrder())
    var i = start
    var c = 0
    val end = Math.min(start + bytes, b.limit()) - 3
    while (i < end) {
        b.putFloat(i, clamp(st.chains[c].run(b.getFloat(i))))
        c = (c + 1) % st.chains.size
        i += 4
    }
}

private fun runShorts(st: State, a: ShortArray, off: Int, n: Int) {
    var c = 0
    for (i in off until Math.min(a.size, off + n)) {
        a[i] = (clamp(st.chains[c].run(a[i] / 32768f)) * 32767f).toInt().toShort()
        c = (c + 1) % st.chains.size
    }
}

private fun runFloats(st: State, a: FloatArray, off: Int, n: Int) {
    var c = 0
    for (i in off until Math.min(a.size, off + n)) {
        a[i] = clamp(st.chains[c].run(a[i]))
        c = (c + 1) % st.chains.size
    }
}

private fun runByteArray16(st: State, a: ByteArray, off: Int, n: Int) {
    var c = 0
    var i = off
    val end = Math.min(a.size, off + n) - 1
    while (i < end) {
        val s = ((a[i].toInt() and 0xff) or (a[i + 1].toInt() shl 8)).toShort()
        val y = (clamp(st.chains[c].run(s / 32768f)) * 32767f).toInt()
        a[i] = (y and 0xff).toByte()
        a[i + 1] = ((y shr 8) and 0xff).toByte()
        c = (c + 1) % st.chains.size
        i += 2
    }
}

/** AudioRecord.read 의 모든 모양 뒤 */
private object AfterRead : XC_MethodHook() {
    /**
     * read(buf, size) 는 안에서 read(buf, size, READ_BLOCKING) 을 다시 부른다. 둘 다 걸려 있어서
     * 그냥 두면 같은 소리를 두 번 처리한다 (음높이 처리가 시간을 두 배로 먹어 지지직 소리만 남는다).
     * 그래서 가장 바깥 read 가 끝났을 때 한 번만 처리한다
     */
    private val depth = ThreadLocal<IntArray>()

    override fun beforeHookedMethod(param: MethodHookParam) {
        val d = depth.get() ?: IntArray(1).also { depth.set(it) }
        d[0]++
    }

    override fun afterHookedMethod(param: MethodHookParam) {
        val d = depth.get()
        if (d != null) {
            d[0]--
            if (d[0] > 0) return
        }
        try {
            val n = (param.result as? Int) ?: return
            if (n <= 0) return
            reads++
            val rec = param.thisObject as? AudioRecord ?: return
            val st = stateOf(rec) ?: return
            rate = st.sr
            channels = st.ch
            val fmt = try { rec.audioFormat } catch (_: Throwable) { AudioFormat.ENCODING_PCM_16BIT }
            format = fmt
            val a = param.args
            when (val target = a.getOrNull(0)) {
                is ByteBuffer -> {
                    val start = target.position()
                    if (fmt == AudioFormat.ENCODING_PCM_FLOAT) runBytesFloat(st, target, start, n) else runBytes16(st, target, start, n)
                }
                is ShortArray -> runShorts(st, target, a[1] as Int, n)
                is FloatArray -> runFloats(st, target, a[1] as Int, n)
                is ByteArray -> if (fmt != AudioFormat.ENCODING_PCM_8BIT) runByteArray16(st, target, a[1] as Int, n) else return
                else -> return
            }
            processed++
            lastProcessedAt = android.os.SystemClock.uptimeMillis()
        } catch (t: Throwable) {
            lastError = t.toString()
        }
    }
}

val voiceChangerPlugin = plugin {
    var unhooks = emptySet<XC_MethodHook.Unhook>()

    start {
        try {
            unhooks = XposedBridge.hookAllMethods(AudioRecord::class.java, "read", AfterRead)
            hooked = unhooks.isNotEmpty()
        } catch (t: Throwable) {
            lastError = "hook: $t"
        }
        // 디스코드는 보통 마이크를 OpenSL ES (네이티브) 로 읽어서 위의 AudioRecord.read 를 거치지 않는다.
        // WebRTC 는 "저지연 입력을 지원하지 않는 폰" 이면 마이크만 자바 AudioRecord 로 읽는다
        // (kAndroidJavaInputAndOpenSLESOutputAudio). 그래서 지원하지 않는다고 답한다.
        // 디스코드가 음성 엔진을 만들 때 한 번 묻기 때문에, 플러그인을 켠 뒤 디스코드를 다시 켜야 적용된다
        try {
            val mgr = Class.forName("org.webrtc.audio.WebRtcAudioManager", false, classLoader)
            val u = XposedBridge.hookAllMethods(mgr, "isLowLatencyInputSupported", object : XC_MethodHook() {
                override fun beforeHookedMethod(param: MethodHookParam) {
                    javaInputForced = true
                    param.result = false
                }
            })
            unhooks = unhooks + u
            javaInputHook = u.isNotEmpty()
        } catch (t: Throwable) {
            lastError = "java input: $t"
        }

        registerNativeMethod("${manifest.id}.set") { args ->
            val v = (args.getOrNull(0) as? String)?.takeIf { it in setOf("off", "girl", "deep", "baby", "mommy", "l", "bad", "custom", "learned") } ?: "off"
            customPitch = ((args.getOrNull(1) as? Number)?.toDouble() ?: 0.0).coerceIn(-12.0, 12.0)
            customFormant = ((args.getOrNull(2) as? Number)?.toDouble() ?: 0.0).coerceIn(-12.0, 12.0)
            voice = v
            synchronized(states) { states.clear() }
            true
        }
        // 음성 메시지: 녹음이 끝난 파일을 고른 목소리로 다시 만든다
        registerNativeMethod("${manifest.id}.processFile") { args ->
            val path = args.getOrNull(0) as? String ?: return@registerNativeMethod "no path"
            val kind = (args.getOrNull(1) as? String) ?: voice
            processVoiceFile(path, kind)
        }
        // 목소리 배우기: 바꾸고 싶은 목소리 파일, 내 목소리 녹음
        Learn.dir = storageDir
        registerNativeMethod("${manifest.id}.learnTarget") { args -> Learn.target(args.getOrNull(0) as? String ?: "") }
        registerNativeMethod("${manifest.id}.learnMe") { args -> Learn.me(((args.getOrNull(0) as? Number)?.toInt() ?: 6).coerceIn(3, 15)) }
        registerNativeMethod("${manifest.id}.learnInfo") { Learn.info() }
        registerNativeMethod("${manifest.id}.status") {
            JSONObject()
                .put("voice", voice)
                .put("custom", "$customPitch, $customFormant")
                .put("hooked", hooked)
                .put("hooks", unhooks.size)
                .put("javaInputHook", javaInputHook)
                .put("javaInputForced", javaInputForced)
                .put("reads", reads)
                .put("processed", processed)
                .put("rate", rate)
                .put("channels", channels)
                .put("format", format)
                .put("error", lastError ?: JSONObject.NULL)
                .put("voiceMessage", lastFileResult ?: JSONObject.NULL)
                .toString()
        }
    }

    stop {
        for (u in unhooks) try {
            u.unhook()
        } catch (_: Throwable) {
        }
        unhooks = emptySet()
        hooked = false
        voice = "off"
    }
}
