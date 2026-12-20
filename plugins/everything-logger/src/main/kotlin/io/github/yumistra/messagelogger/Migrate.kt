package io.github.yumistra.messagelogger

import java.io.File

/**
 * Migrating from Message Logger (old ID yumistra.message-logger).
 * Valenced storage location: files/valenced/plugins/storage/<slot>/<plugin ID>/
 * Looks for the old plugin folder in the same slot, then other slots, and
 *  - moves native files (notification records, companion records) to this folder
 *  - returns the contents of JS storage files (.json, logs and settings) (JS merges them)
 */
internal object Migrate {
    const val OLD = "yumistra.message-logger"

    @Volatile
    var dir: File? = null

    fun run(): String {
        val mine = dir ?: return ""
        val slot = mine.parentFile ?: return ""
        val cands = ArrayList<File>()
        cands.add(File(slot, OLD))
        val slots = slot.parentFile?.listFiles()
        if (slots != null) {
            var i = 0
            while (i < slots.size) {
                val s = slots[i++]
                if (s.isDirectory && s != slot) cands.add(File(s, OLD))
            }
        }
        var i = 0
        while (i < cands.size) {
            val d = cands[i++]
            if (!d.isDirectory) continue
            moveNative(d, mine)
            val text = findJson(d, 0)
            if (text.isNotEmpty()) return text
        }
        return ""
    }

    private fun moveNative(from: File, to: File) {
        val names = arrayOf("pushed.jsonl", "companion.jsonl")
        var i = 0
        while (i < names.size) {
            val f = File(from, names[i++])
            if (!f.isFile) continue
            try {
                to.mkdirs()
                File(to, f.name).appendText(f.readText(Charsets.UTF_8), Charsets.UTF_8)
                f.delete()
            } catch (_: Throwable) {
            }
        }
    }

    /** The JSON file holding logs or settings (the largest one) */
    private fun findJson(d: File, depth: Int): String {
        val files = d.listFiles() ?: return ""
        var best = ""
        var i = 0
        while (i < files.size) {
            val f = files[i++]
            val t = if (f.isDirectory && depth < 2) findJson(f, depth + 1) else if (f.isFile && f.name.endsWith(".json") && f.length() < 64L * 1024 * 1024) {
                try {
                    f.readText(Charsets.UTF_8)
                } catch (_: Throwable) {
                    ""
                }
            } else ""
            val js = t as java.lang.String
            if ((js.indexOf("\"logs\"") >= 0 || js.indexOf("\"settings\"") >= 0) && t.length > best.length) best = t
        }
        return best
    }
}

internal object RunMigrate : Function1<List<Any?>, Any?> {
    override fun invoke(args: List<Any?>): Any? = try {
        Migrate.run()
    } catch (t: Throwable) {
        "error: $t"
    }
}
