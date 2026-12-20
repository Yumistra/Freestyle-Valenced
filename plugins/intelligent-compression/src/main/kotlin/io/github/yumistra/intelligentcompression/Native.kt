package io.github.yumistra.intelligentcompression

import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer

/**
 * Rust library (libiccore.so, plugins/intelligent-compression/rust).
 * Extracts native/<ABI>/libiccore.so from plugin.jar into the app folder and loads it.
 * If it can't be loaded (unsupported device etc.), ready=false and images/videos use the old Kotlin path.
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

    /** Pixels (RGBA direct buffer) under target. First byte 0=JPEG, 1=WebP, followed by the file contents. null if too large */
    @JvmStatic external fun compress(pixels: ByteBuffer, w: Int, h: Int, target: Long): ByteArray?

    /** Moves the MP4 moov to the front. Path of the fixed file */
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
            // Overwriting a file with the same name could mix with an already loaded library, so the name includes the content size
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
