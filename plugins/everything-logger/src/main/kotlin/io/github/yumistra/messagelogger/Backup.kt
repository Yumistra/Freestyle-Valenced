package io.github.yumistra.messagelogger

import java.io.File

/**
 * Backup copy of the saved logs.
 * If Discord is killed mid-save, the storage file may be left half-written, unreadable on next launch, and all logs could be lost.
 * So one more copy is kept: written fully to a temp file and then renamed (so no half-written file remains), keeping the previous one too.
 */
internal object Backup {
    @Volatile var dir: File? = null
    @Volatile var lastWrite = 0L
    @Volatile var lastBytes = 0
    @Volatile var lastError: String? = null

    private fun main() = File(dir, "backup.json")
    private fun prev() = File(dir, "backup.prev.json")

    fun write(json: String): Any? {
        val d = dir ?: return "no dir"
        return try {
            // Don't overwrite a good copy with one that's too short (an empty save)
            if (json.length < 20) return "skip"
            val tmp = File(d, "backup.tmp")
            tmp.writeText(json)
            val m = main()
            if (m.isFile && m.length() > 20) {
                prev().delete()
                m.renameTo(prev())
            }
            if (!tmp.renameTo(m)) { tmp.copyTo(m, overwrite = true); tmp.delete() }
            lastWrite = System.currentTimeMillis()
            lastBytes = json.length
            "ok"
        } catch (t: Throwable) {
            lastError = t.toString()
            "error: $t"
        }
    }

    /** A readable copy (the previous one if the latest is corrupt) */
    fun read(): Any? {
        if (dir == null) return ""
        for (f in arrayOf(main(), prev())) {
            try {
                if (!f.isFile) continue
                val t = f.readText()
                if (t.length < 20) continue
                org.json.JSONObject(t)
                return t
            } catch (_: Throwable) {}
        }
        return ""
    }

    fun info(): Any? = org.json.JSONObject()
        .put("dir", dir?.path ?: "")
        .put("main", try { main().length() } catch (_: Throwable) { -1L })
        .put("prev", try { prev().length() } catch (_: Throwable) { -1L })
        .put("lastWrite", lastWrite)
        .put("lastBytes", lastBytes)
        .put("error", lastError ?: "")
        .toString()
}

internal object BackupWrite : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Backup.write(args.getOrNull(0) as? String ?: "")
}

internal object BackupRead : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Backup.read()
}

internal object BackupInfo : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = Backup.info()
}
