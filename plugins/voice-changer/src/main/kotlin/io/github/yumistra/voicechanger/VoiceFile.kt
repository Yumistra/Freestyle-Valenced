package io.github.yumistra.voicechanger

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.os.SystemClock
import java.io.File
import java.nio.ByteOrder

/** 마지막 음성 메시지 처리 결과 (테스트 로그용) */
@Volatile internal var lastFileResult: String? = null

/**
 * 음성 메시지 파일 (디스코드가 녹음해 둔 ogg/opus, m4a 등) 을 풀어서 목소리를 바꾸고 같은 형식으로 다시 묶어 같은 자리에 덮어쓴다.
 * 녹음이 자바 마이크(이미 바뀐 소리)로 됐으면 다시 바꾸지 않는다
 */
internal fun processVoiceFile(path0: String, kind: String): String {
    val r = try { run(path0, kind) } catch (t: Throwable) { "error: $t" }
    lastFileResult = r
    return r
}

private fun run(path0: String, kind: String): String {
    if (kind == "off") return "off"
    if (SystemClock.uptimeMillis() - lastProcessedAt < 2500) return "already changed (mic)"
    val path = path0.removePrefix("file://")
    val src = File(path)
    if (!src.isFile) return "no file: $path"

    val ex = MediaExtractor()
    ex.setDataSource(path)
    var track = -1
    var inFmt: MediaFormat? = null
    for (i in 0 until ex.trackCount) {
        val f = ex.getTrackFormat(i)
        if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) { track = i; inFmt = f; break }
    }
    if (track < 0 || inFmt == null) { ex.release(); return "no audio track" }
    ex.selectTrack(track)
    val mime = inFmt.getString(MediaFormat.KEY_MIME)!!
    val sr = inFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
    val ch = inFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)

    // 1) 풀기 → 16 비트 PCM
    val dec = MediaCodec.createDecoderByType(mime)
    dec.configure(inFmt, null, null, 0)
    dec.start()
    val pcm = java.io.ByteArrayOutputStream()
    val info = MediaCodec.BufferInfo()
    var inDone = false
    var outDone = false
    var floatOut = false
    while (!outDone) {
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
            floatOut = of.containsKey(MediaFormat.KEY_PCM_ENCODING) && of.getInteger(MediaFormat.KEY_PCM_ENCODING) == android.media.AudioFormat.ENCODING_PCM_FLOAT
        } else if (oi >= 0) {
            val b = dec.getOutputBuffer(oi)!!
            b.position(info.offset); b.limit(info.offset + info.size)
            val arr = ByteArray(info.size); b.get(arr)
            if (floatOut) {
                val fb = java.nio.ByteBuffer.wrap(arr).order(ByteOrder.nativeOrder()).asFloatBuffer()
                val out = java.nio.ByteBuffer.allocate(fb.remaining() * 2).order(ByteOrder.LITTLE_ENDIAN)
                while (fb.hasRemaining()) out.putShort((fb.get().coerceIn(-1f, 1f) * 32767f).toInt().toShort())
                pcm.write(out.array())
            } else pcm.write(arr)
            dec.releaseOutputBuffer(oi, false)
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outDone = true
        }
    }
    dec.stop(); dec.release(); ex.release()

    // 2) 목소리 바꾸기
    val bytes = pcm.toByteArray()
    val sb = java.nio.ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    val chains = Array(Math.max(1, ch)) { Chain(kind, sr) }
    var i = 0
    var c = 0
    while (i + 1 < bytes.size) {
        val x = sb.getShort(i) / 32768f
        val y = chains[c].run(x).coerceIn(-1f, 1f)
        sb.putShort(i, (y * 32767f).toInt().toShort())
        c = (c + 1) % chains.size
        i += 2
    }

    // 3) 같은 형식으로 다시 묶기
    val opus = mime == MediaFormat.MIMETYPE_AUDIO_OPUS
    val outMime = if (opus) MediaFormat.MIMETYPE_AUDIO_OPUS else MediaFormat.MIMETYPE_AUDIO_AAC
    val bitrate = if (inFmt.containsKey(MediaFormat.KEY_BIT_RATE)) inFmt.getInteger(MediaFormat.KEY_BIT_RATE) else if (opus) 64000 else 96000
    val encFmt = MediaFormat.createAudioFormat(outMime, sr, ch).apply {
        setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
        if (!opus) setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
        setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384)
    }
    val tmp = File(src.parentFile, src.name + ".vc.tmp")
    val enc = MediaCodec.createEncoderByType(outMime)
    enc.configure(encFmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
    enc.start()
    val mux = MediaMuxer(tmp.path, if (opus) MediaMuxer.OutputFormat.MUXER_OUTPUT_OGG else MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
    var mt = -1
    var pos = 0
    val frameBytes = 2 * ch
    inDone = false
    outDone = false
    while (!outDone) {
        if (!inDone) {
            val ii = enc.dequeueInputBuffer(10_000)
            if (ii >= 0) {
                val b = enc.getInputBuffer(ii)!!
                val n = Math.min(b.capacity() / frameBytes * frameBytes, Math.min(bytes.size - pos, 3840 * ch))
                val pts = pos.toLong() / frameBytes * 1_000_000L / sr
                if (n <= 0) { enc.queueInputBuffer(ii, 0, 0, pts, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inDone = true }
                else { b.clear(); b.put(bytes, pos, n); enc.queueInputBuffer(ii, 0, n, pts, 0); pos += n }
            }
        }
        val oi = enc.dequeueOutputBuffer(info, 10_000)
        if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            mt = mux.addTrack(enc.outputFormat)
            mux.start()
        } else if (oi >= 0) {
            val b = enc.getOutputBuffer(oi)!!
            if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0 && info.size > 0 && mt >= 0) {
                b.position(info.offset); b.limit(info.offset + info.size)
                mux.writeSampleData(mt, b, info)
            }
            enc.releaseOutputBuffer(oi, false)
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outDone = true
        }
    }
    enc.stop(); enc.release()
    try { mux.stop() } catch (_: Throwable) {}
    mux.release()
    if (!tmp.isFile || tmp.length() < 64) { tmp.delete(); return "encode failed" }
    // 원래 이름 (확장자) 그대로 덮어쓴다: 디스코드가 그 경로를 올린다
    if (!tmp.renameTo(src)) { tmp.copyTo(src, overwrite = true); tmp.delete() }
    return "ok $mime ${sr}Hz ${ch}ch ${bytes.size / frameBytes * 1000L / sr}ms"
}
