package io.github.yumistra.voicechanger

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaRecorder
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.ByteOrder

/** 내 목소리를 배우려고 녹음하는 마이크 (이건 바꾸지 않는다) */
@Volatile internal var learnRec: AudioRecord? = null

/**
 * 목소리 배우기 (인공지능 목소리 복제가 아니라, 신호 처리로 하는 고전적인 목소리 변환):
 * 1) 바꾸고 싶은 목소리 파일과 2) 내 목소리 녹음에서 각각
 *    - 평소 음높이 (말하는 부분의 기본 주파수 가운데 값)
 *    - 평균 소리 모양 (켑스트럼으로 구한 겉모양을 64 칸 로그 주파수 눈금에 평균)
 * 을 구한다. 그리고
 *    - 음높이 배율 = 목표 / 나
 *    - 목소리 결 배율 = 내 소리 모양을 늘이거나 줄여서 목표 모양에 가장 잘 맞는 배율
 *    - 남는 차이는 주파수마다 소리 크기를 맞추는 곡선 (±8 dB)
 * 으로 위상 보코더를 돌린다.
 */
internal object Learn {
    @Volatile var dir: File? = null
    private const val BANDS = 64
    private const val LO = 80.0
    private const val HI = 8000.0
    private fun bandHz(b: Int) = LO * Math.pow(HI / LO, b / (BANDS - 1.0))

    class Voice(val f0: Double, val env: DoubleArray, val seconds: Double)

    private fun save(name: String, v: Voice) {
        val o = JSONObject().put("f0", v.f0).put("seconds", v.seconds).put("env", JSONArray(v.env.toList()))
        File(dir, name).writeText(o.toString())
    }

    fun load(name: String): Voice? = try {
        val o = JSONObject(File(dir, name).readText())
        val a = o.getJSONArray("env")
        Voice(o.getDouble("f0"), DoubleArray(a.length()) { a.getDouble(it) }, o.optDouble("seconds", 0.0))
    } catch (_: Throwable) { null }

    fun target(path0: String): String = try {
        val path = path0.removePrefix("file://").let { java.net.URLDecoder.decode(it, "UTF-8") }
        val (pcm, sr) = decodeMono(path, 90)
        val v = analyze(pcm, sr) ?: throw Exception("no voice found in this file")
        save("target.json", v)
        learnedCache = null
        info()
    } catch (t: Throwable) { JSONObject().put("error", t.message ?: t.toString()).toString() }

    fun me(seconds: Int): String = try {
        val sr = 48000
        val min = AudioRecord.getMinBufferSize(sr, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val rec = AudioRecord(MediaRecorder.AudioSource.MIC, sr, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, 8192))
        learnRec = rec
        val total = sr * seconds
        val buf = ShortArray(total)
        try {
            rec.startRecording()
            var got = 0
            while (got < total) {
                val n = rec.read(buf, got, Math.min(4096, total - got))
                if (n <= 0) break
                got += n
            }
        } finally {
            try { rec.stop() } catch (_: Throwable) {}
            rec.release()
            learnRec = null
        }
        val pcm = FloatArray(total) { buf[it] / 32768f }
        val v = analyze(pcm, sr) ?: throw Exception("could not hear your voice, speak a bit louder")
        save("me.json", v)
        learnedCache = null
        info()
    } catch (t: Throwable) { JSONObject().put("error", t.message ?: t.toString()).toString() }

    fun info(): String {
        val t = load("target.json")
        val m = load("me.json")
        val o = JSONObject()
        if (t != null) o.put("targetHz", Math.round(t.f0)).put("targetSeconds", Math.round(t.seconds))
        if (m != null) o.put("meHz", Math.round(m.f0))
        val p = params()
        if (p != null) o.put("pitch", p.pitch).put("tone", p.formant)
        return o.toString()
    }

    class Params(val pitch: Float, val formant: Float, val eq: DoubleArray?)

    fun params(): Params? {
        val t = load("target.json") ?: return null
        val m = load("me.json")
        if (m == null) {
            // 내 목소리를 아직 안 배웠으면 보통 남자 목소리 (125 Hz) 로 치고, 결은 음높이를 조금만 따라가게
            val p = (t.f0 / 125.0).coerceIn(0.5, 2.0)
            return Params(p.toFloat(), Math.pow(p, 0.4).toFloat(), null)
        }
        val pitch = (t.f0 / m.f0).coerceIn(0.5, 2.0)
        // 목소리 결: 내 모양을 a 배로 늘였을 때 목표 모양과 가장 비슷한 a (전체 크기 차이는 빼고 비교)
        var best = 1.0
        var bestErr = Double.MAX_VALUE
        var a = 0.7
        while (a <= 1.45) {
            var sum = 0.0
            var cnt = 0
            val diffs = DoubleArray(BANDS)
            for (b in 0 until BANDS) {
                val f = bandHz(b)
                if (f < 150 || f > 5000) continue
                diffs[b] = t.env[b] - envAt(m.env, f / a)
                sum += diffs[b]; cnt++
            }
            val mean = sum / cnt
            var err = 0.0
            for (b in 0 until BANDS) {
                val f = bandHz(b)
                if (f < 150 || f > 5000) continue
                val d = diffs[b] - mean
                err += d * d
            }
            if (err < bestErr) { bestErr = err; best = a }
            a += 0.01
        }
        // 남은 차이 (dB) 를 부드럽게 해서 ±8 dB 안으로
        val raw = DoubleArray(BANDS) { b -> t.env[b] - envAt(m.env, bandHz(b) / best) }
        val mean = raw.filterIndexed { b, _ -> bandHz(b) in 150.0..5000.0 }.average()
        val eq = DoubleArray(BANDS) { b ->
            var s = 0.0
            var c = 0
            for (j in Math.max(0, b - 2)..Math.min(BANDS - 1, b + 2)) { s += raw[j]; c++ }
            (s / c - mean).coerceIn(-8.0, 8.0)
        }
        return Params(pitch.toFloat(), best.toFloat(), eq)
    }

    /** 로그 주파수 눈금 위 값 (dB) 을 아무 주파수에서 */
    fun envAt(env: DoubleArray, f: Double): Double {
        val x = Math.log(f.coerceIn(LO, HI) / LO) / Math.log(HI / LO) * (BANDS - 1)
        val i = Math.min(BANDS - 2, x.toInt())
        val fr = x - i
        return env[i] + (env[i + 1] - env[i]) * fr
    }

    /** 말하는 부분만 골라 음높이 가운데 값과 평균 소리 모양 */
    fun analyze(pcm: FloatArray, sr: Int): Voice? {
        val n = 1024
        val hop = 512
        val frames = (pcm.size - n) / hop
        if (frames < 10) return null
        val energy = DoubleArray(frames) { f -> var e = 0.0; for (k in 0 until n) { val v = pcm[f * hop + k]; e += v * v }; e / n }
        val sorted = energy.sorted()
        val thr = Math.max(sorted[(frames * 0.4).toInt()], 1e-6)
        val win = DoubleArray(n) { 0.5 - 0.5 * Math.cos(2 * Math.PI * it / n) }
        val re = FloatArray(n)
        val im = FloatArray(n)
        val sum = DoubleArray(BANDS)
        var used = 0
        val f0s = ArrayList<Double>()
        val lifter = Math.max(20, (sr * 0.0012).toInt())
        for (f in 0 until frames) {
            if (energy[f] < thr) continue
            val o = f * hop
            // 음높이: 4 배로 줄인 소리에서 정규화한 자기상관이 가장 큰 지연 (빠르게)
            val m = n / 4
            val d = DoubleArray(m) { k -> (pcm[o + 4 * k] + pcm[o + 4 * k + 1] + pcm[o + 4 * k + 2] + pcm[o + 4 * k + 3]) / 4.0 }
            var bestLag = -1
            var bestR = 0.0
            val dsr = sr / 4.0
            val lo = (dsr / 500).toInt()
            val hi = Math.min(m - 8, (dsr / 60).toInt())
            for (lag in lo..hi) {
                var r = 0.0
                var e0 = 0.0
                var e1 = 0.0
                for (k in 0 until m - lag) { r += d[k] * d[k + lag]; e0 += d[k] * d[k]; e1 += d[k + lag] * d[k + lag] }
                val nr = r / Math.sqrt(e0 * e1 + 1e-12)
                if (nr > bestR) { bestR = nr; bestLag = lag }
            }
            if (bestLag <= 0 || bestR < 0.5) continue
            f0s.add(dsr / bestLag)
            // 겉모양
            for (k in 0 until n) { re[k] = (pcm[o + k] * win[k]).toFloat(); im[k] = 0f }
            Vocoder.fft(re, im, false)
            val logm = FloatArray(n) { k -> Math.log(Math.hypot(re[k].toDouble(), im[k].toDouble()) + 1e-6).toFloat() }
            for (k in 0 until n) { re[k] = logm[k]; im[k] = 0f }
            Vocoder.fft(re, im, true)
            for (k in 0 until n) if (!(k < lifter || k > n - lifter)) { re[k] = 0f; im[k] = 0f }
            Vocoder.fft(re, im, false)
            for (b in 0 until BANDS) {
                val bin = (bandHz(b) / sr * n).coerceIn(0.0, n / 2 - 1.0)
                val i = bin.toInt()
                val v = re[i] + (re[i + 1] - re[i]) * (bin - i)
                sum[b] += v * 20.0 / Math.log(10.0)
            }
            used++
        }
        if (used < 8) return null
        f0s.sort()
        return Voice(f0s[f0s.size / 2], DoubleArray(BANDS) { sum[it] / used }, pcm.size.toDouble() / sr)
    }

    /** 아무 소리 파일 (영상 안의 소리도) 을 한 줄 소리로 풀기, 처음 maxSec 초까지 */
    fun decodeMono(path: String, maxSec: Int): Pair<FloatArray, Int> {
        val ex = MediaExtractor()
        ex.setDataSource(path)
        var fmt: MediaFormat? = null
        for (i in 0 until ex.trackCount) {
            val f = ex.getTrackFormat(i)
            if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) { ex.selectTrack(i); fmt = f; break }
        }
        if (fmt == null) { ex.release(); throw Exception("no audio in this file") }
        val sr = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var ch = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
        val dec = MediaCodec.createDecoderByType(fmt.getString(MediaFormat.KEY_MIME)!!)
        dec.configure(fmt, null, null, 0)
        dec.start()
        val out = ArrayList<Float>()
        val limit = sr * maxSec
        val info = MediaCodec.BufferInfo()
        var inDone = false
        var floatOut = false
        loop@ while (out.size < limit) {
            if (!inDone) {
                val ii = dec.dequeueInputBuffer(10_000)
                if (ii >= 0) {
                    val b = dec.getInputBuffer(ii)!!
                    val n = ex.readSampleData(b, 0)
                    if (n < 0) { dec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inDone = true }
                    else { dec.queueInputBuffer(ii, 0, n, ex.sampleTime, 0); ex.advance() }
                }
            }
            val oi = dec.dequeueOutputBuffer(info, 10_000)
            if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                val of = dec.outputFormat
                floatOut = of.containsKey(MediaFormat.KEY_PCM_ENCODING) && of.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
                if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) ch = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            } else if (oi >= 0) {
                val b = dec.getOutputBuffer(oi)!!.order(ByteOrder.nativeOrder())
                b.position(info.offset); b.limit(info.offset + info.size)
                if (floatOut) {
                    val fb = b.asFloatBuffer()
                    while (fb.remaining() >= ch) { var s = 0f; repeat(ch) { s += fb.get() }; out.add(s / ch) }
                } else {
                    val sb = b.asShortBuffer()
                    while (sb.remaining() >= ch) { var s = 0f; repeat(ch) { s += sb.get() / 32768f }; out.add(s / ch) }
                }
                dec.releaseOutputBuffer(oi, false)
                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break@loop
            }
        }
        dec.stop(); dec.release(); ex.release()
        return Pair(FloatArray(out.size) { out[it] }, sr)
    }
}

@Volatile private var learnedCache: Learn.Params? = null

/** 배운 목소리로 도는 보코더 (아직 안 배웠으면 그대로) */
internal fun learnedVocoder(sr: Int): Vocoder? {
    val p = learnedCache ?: Learn.params()?.also { learnedCache = it } ?: return null
    val eq = p.eq
    return Vocoder(sr, p.pitch, p.formant, if (eq == null) null else { f: Float -> Learn.envAt(eq, f.toDouble()).toFloat() })
}
