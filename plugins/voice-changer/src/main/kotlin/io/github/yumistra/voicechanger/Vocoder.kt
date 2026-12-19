package io.github.yumistra.voicechanger

/**
 * 음높이와 목소리 결(포먼트)을 따로 바꾸는 위상 보코더.
 *
 * 오픈소스 음성 변조기들이 쓰는 방식을 따른다:
 * - 음높이: Stephan Bernsee 의 smbPitchShift (단시간 푸리에 변환 위상 보코더, 널리 쓰이는 공개 알고리즘)
 * - 목소리 결: 켑스트럼으로 소리의 겉모양(포먼트 덩어리)을 떼어 내고, 음높이만 옮긴 뒤 겉모양을 따로 늘이거나 줄여서 다시 입힌다
 *   (Rubber Band, Audacity 의 "포먼트 보존" 과 같은 생각). 그래야 높여도 다람쥐 소리가 아니라 사람 목소리처럼 들린다.
 *
 * 프레임 1024, 4 배 겹침: 지연은 약 16 ms (48 kHz).
 */
internal class Vocoder(private val sr: Int, private val pitch: Float, private val formant: Float, eqDb: ((Float) -> Float)? = null) {
    private val n = 1024
    private val hop = n / 4
    private val half = n / 2
    private val lifter = Math.max(20, (sr * 0.0012f).toInt())

    private val window = FloatArray(n) { (0.5 - 0.5 * Math.cos(2.0 * Math.PI * it / n)).toFloat() }
    private val inFifo = FloatArray(n)
    private val outFifo = FloatArray(n)
    private val accum = FloatArray(2 * n)
    private var rover = n - hop

    private val re = FloatArray(n)
    private val im = FloatArray(n)
    private val cre = FloatArray(n)
    private val cim = FloatArray(n)
    private val lastPhase = FloatArray(half + 1)
    private val sumPhase = FloatArray(half + 1)
    private val mag = FloatArray(half + 1)
    private val freq = FloatArray(half + 1)
    private val env = FloatArray(half + 1)
    private val sMag = FloatArray(half + 1)
    private val sFreq = FloatArray(half + 1)

    private val osamp = n / hop
    /** 1.5 로 나누기 (한닝 창 두 번, 4 배 겹침의 합) 에, 옮기면 프레임끼리 위상이 덜 맞아 작아지는 만큼 (시험으로 잰 값) 을 곱한다 */
    private val makeup = (if (pitch == 1f && formant == 1f) 1f else 1.6f) / 1.5f
    private val expct = (2.0 * Math.PI * hop / n).toFloat()
    private val binHz = sr.toFloat() / n
    /** 배운 목소리의 소리 모양 차이 (칸마다 곱할 값) */
    private val eq: FloatArray? = eqDb?.let { f -> FloatArray(half + 1) { k -> Math.pow(10.0, f(k * binHz) / 20.0).toFloat() } }

    fun run(x: Float): Float {
        inFifo[rover] = x
        val y = outFifo[rover - (n - hop)]
        rover++
        if (rover >= n) {
            rover = n - hop
            frame()
        }
        return y
    }

    private fun frame() {
        for (k in 0 until n) { re[k] = inFifo[k] * window[k]; im[k] = 0f }
        fft(re, im, false)

        // 분석: 크기와 실제 주파수
        for (k in 0..half) {
            val r = re[k]; val i = im[k]
            mag[k] = 2f * Math.sqrt((r * r + i * i).toDouble()).toFloat()
            val ph = Math.atan2(i.toDouble(), r.toDouble()).toFloat()
            var d = ph - lastPhase[k]
            lastPhase[k] = ph
            d -= k * expct
            var qpd = (d / Math.PI).toInt()
            if (qpd >= 0) qpd += qpd and 1 else qpd -= qpd and 1
            d -= (Math.PI * qpd).toFloat()
            d = (osamp * d / (2.0 * Math.PI)).toFloat()
            freq[k] = k * binHz + d * binHz
        }

        // 겉모양 (켑스트럼): 로그 크기 → 뒤집기 → 앞쪽만 남기기 → 되돌리기
        for (k in 0 until n) {
            val m = if (k <= half) mag[k] else mag[n - k]
            cre[k] = Math.log(m + 1e-6).toFloat(); cim[k] = 0f
        }
        fft(cre, cim, true)
        for (k in 0 until n) {
            val keep = k < lifter || k > n - lifter
            if (!keep) { cre[k] = 0f; cim[k] = 0f }
        }
        fft(cre, cim, false)
        for (k in 0..half) env[k] = Math.exp(cre[k].toDouble()).toFloat()

        // 합성: 결(겉모양을 뺀 떨림) 만 음높이만큼 옮기고, 겉모양은 목소리 결 배율로 늘여 다시 입힌다
        java.util.Arrays.fill(sMag, 0f)
        java.util.Arrays.fill(sFreq, 0f)
        for (k in 0..half) {
            val t = Math.round(k * pitch)
            if (t in 0..half) {
                val e = mag[k] / (env[k] + 1e-9f)
                if (e > sMag[t]) { sMag[t] = e; sFreq[t] = freq[k] * pitch }
            }
        }
        // 옮긴 뒤 소리 크기가 달라지지 않게 (높이면 칸이 벌어져 작아진다) 원래 세기에 맞춘다
        var eIn = 0.0
        var eOut = 0.0
        for (k in 0..half) {
            eIn += mag[k].toDouble() * mag[k]
            val src = k / formant
            val i0 = src.toInt()
            val e = if (i0 >= half) env[half] else env[i0] + (env[i0 + 1] - env[i0]) * (src - i0)
            val m = sMag[k] * e * (eq?.get(k) ?: 1f)
            eOut += m.toDouble() * m
        }
        val gain = if (eOut > 1e-12) Math.sqrt(eIn / eOut).toFloat().coerceIn(0.25f, 4f) else 1f
        for (k in 0..half) {
            val src = k / formant
            val i0 = src.toInt()
            val e = if (i0 >= half) env[half] else env[i0] + (env[i0 + 1] - env[i0]) * (src - i0)
            val m = sMag[k] * e * gain * (eq?.get(k) ?: 1f)
            var d = sFreq[k] - k * binHz
            d /= binHz
            d = (2.0 * Math.PI * d / osamp).toFloat()
            d += k * expct
            sumPhase[k] += d
            val ph = sumPhase[k]
            re[k] = (m * Math.cos(ph.toDouble())).toFloat()
            im[k] = (m * Math.sin(ph.toDouble())).toFloat()
        }
        for (k in half + 1 until n) { re[k] = 0f; im[k] = 0f }
        fft(re, im, true)

        // 겹쳐 더하기 (4 배 겹침 한 창의 합에 맞춘 크기)
        // 한닝 창을 두 번 (분석, 합성) 4 배 겹치면 합이 1.5 라서 나눈다
        for (k in 0 until n) accum[k] += window[k] * re[k] * makeup
        System.arraycopy(accum, 0, outFifo, 0, hop)
        System.arraycopy(accum, hop, accum, 0, n)
        java.util.Arrays.fill(accum, n, 2 * n, 0f)
        System.arraycopy(inFifo, hop, inFifo, 0, n - hop)
    }

    companion object {
        /** 제자리 기수 2 FFT. inverse 면 1/n 을 곱한다 */
        fun fft(re: FloatArray, im: FloatArray, inverse: Boolean) {
            val n = re.size
            var j = 0
            for (i in 1 until n) {
                var bit = n shr 1
                while (j and bit != 0) { j = j xor bit; bit = bit shr 1 }
                j = j xor bit
                if (i < j) {
                    var t = re[i]; re[i] = re[j]; re[j] = t
                    t = im[i]; im[i] = im[j]; im[j] = t
                }
            }
            var len = 2
            while (len <= n) {
                val ang = 2.0 * Math.PI / len * (if (inverse) 1 else -1)
                val wr = Math.cos(ang).toFloat()
                val wi = Math.sin(ang).toFloat()
                var i = 0
                while (i < n) {
                    var cr = 1f
                    var ci = 0f
                    for (k in 0 until len / 2) {
                        val a = i + k
                        val b = a + len / 2
                        val xr = re[b] * cr - im[b] * ci
                        val xi = re[b] * ci + im[b] * cr
                        re[b] = re[a] - xr; im[b] = im[a] - xi
                        re[a] += xr; im[a] += xi
                        val ncr = cr * wr - ci * wi
                        ci = cr * wi + ci * wr
                        cr = ncr
                    }
                    i += len
                }
                len = len shl 1
            }
            if (inverse) for (i in 0 until n) { re[i] /= n; im[i] /= n }
        }
    }
}
