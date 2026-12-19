package io.github.yumistra.intelligentcompression

import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer

/**
 * Rust 라이브러리(libiccore.so, plugins/intelligent-compression/rust).
 * plugin.jar 안 native/<ABI>/libiccore.so 를 앱 폴더로 꺼내 불러온다.
 * 못 불러오면(지원하지 않는 기기 등) ready=false 이고, 사진·영상 처리는 예전 Kotlin 방식으로 한다.
 */
internal object Native {
    @Volatile
    var ready = false
        private set

    @Volatile
    var status = "not loaded"
        private set

    private var tried = false

    @JvmStatic external fun version(): String

    /** 픽셀(RGBA 직접 버퍼)을 target 이하로. 앞 1바이트 0=JPEG, 1=WebP, 그 뒤가 파일 내용. 너무 크면 null */
    @JvmStatic external fun compress(pixels: ByteBuffer, w: Int, h: Int, target: Long): ByteArray?

    /** MP4 moov 를 앞으로. 고친 파일 경로 */
    @JvmStatic external fun fastStart(path: String): String?

    @Synchronized
    fun load(): Boolean {
        if (tried) return ready
        tried = true
        try {
            val abis = android.os.Build.SUPPORTED_ABIS
            val cl = Native::class.java.classLoader ?: throw IllegalStateException("no class loader")
            var abi: String? = null
            var i = 0
            while (abi == null && i < abis.size) {
                if (cl.getResource("native/" + abis[i] + "/libiccore.so") != null) abi = abis[i]
                i++
            }
            if (abi == null) throw IllegalStateException("no library for " + java.util.Arrays.toString(abis))
            val base = Ctx.context?.codeCacheDir ?: File(System.getProperty("java.io.tmpdir") ?: "/data/local/tmp")
            val dir = File(base, "intelligent-compression")
            dir.mkdirs()
            // 같은 이름 파일을 덮어쓰면 이미 불러온 라이브러리와 섞일 수 있어서, 내용 크기로 이름을 나눈다
            val input = cl.getResourceAsStream("native/$abi/libiccore.so") ?: throw IllegalStateException("cannot read library")
            val tmp = File(dir, "libiccore.tmp")
            val out = FileOutputStream(tmp)
            val buf = ByteArray(1 shl 16)
            var total = 0L
            try {
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    total += n
                }
            } finally {
                out.close()
                input.close()
            }
            val so = File(dir, "libiccore-$total.so")
            if (!so.exists() || so.length() != total) {
                so.delete()
                if (!tmp.renameTo(so)) throw IllegalStateException("cannot place library")
            } else {
                tmp.delete()
            }
            System.load(so.absolutePath)
            status = version() + " (" + abi + ")"
            ready = true
        } catch (t: Throwable) {
            status = "kotlin fallback: " + (t.message ?: t.toString())
            ready = false
        }
        return ready
    }
}
