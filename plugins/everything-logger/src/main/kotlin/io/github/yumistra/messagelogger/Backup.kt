package io.github.yumistra.messagelogger

import java.io.File

/**
 * 로그 저장본의 예비 사본.
 * 디스코드가 저장하는 도중에 꺼지면 저장소 파일이 반쯤 쓰인 채 남아, 다음에 켤 때 못 읽고 로그가 다 사라질 수 있다.
 * 그래서 따로 한 벌을 더 둔다: 임시 파일에 다 쓴 뒤 이름을 바꿔서 (반쯤 쓰인 파일이 남지 않게), 바로 앞의 것도 하나 남긴다.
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
            // 너무 짧은 것 (빈 저장본) 으로 좋은 사본을 덮지 않는다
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

    /** 읽을 수 있는 사본 (최신 것이 깨졌으면 그 앞의 것) */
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
