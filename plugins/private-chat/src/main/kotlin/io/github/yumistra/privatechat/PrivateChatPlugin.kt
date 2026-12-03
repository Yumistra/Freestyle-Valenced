@file:JvmName("PrivateChatPlugin")
package io.github.yumistra.privatechat

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.TextView
import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeAsyncMethod
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.coroutines.resume

/**
 * Private Chat 의 안드로이드 쪽.
 * - 내 신원 열쇠 (X25519 비밀키 32 바이트): 폰의 키스토어 열쇠로 암호화해서 저장한다 (파일만 빼 가서는 못 쓴다)
 * - 안드로이드 SecureRandom 난수 (자바스크립트에는 안전한 난수가 없다)
 * - 비밀 대화 화면: 스크린샷, 화면 녹화, 최근 앱 미리보기를 막는다 (FLAG_SECURE)
 * - 비밀 입력칸: 키보드 앱이 입력을 배우거나 저장하지 않게 (IME_FLAG_NO_PERSONALIZED_LEARNING, 추천 끔)
 */

/** 자바스크립트가 비밀 입력칸에 다는 표시 (accessibilityLabel) */
private const val SECURE_INPUT = "Private message (encrypted)"

private val random = SecureRandom()
@Volatile private var hooked = false
@Volatile private var lastError: String? = null
@Volatile private var secureInputs = 0L

private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
private fun unhex(s: String) = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

private object Identity {
    private const val ALIAS = "yumistra.private-chat.identity-wrap"

    private fun wrapKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return gen.generateKey()
    }

    /** 계정마다 신원 비밀키 (없으면 새로 만든다) */
    fun secret(dir: File, account: String): String {
        require(account.matches(Regex("[0-9]{15,21}"))) { "bad account" }
        val f = File(dir, "identity-$account.bin")
        val aad = "yumistra.private-chat identity $account".toByteArray()
        if (f.isFile) {
            val data = f.readBytes()
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, wrapKey(), GCMParameterSpec(128, data, 0, 12))
            c.updateAAD(aad)
            val key = c.doFinal(data, 12, data.size - 12)
            try { return hex(key) } finally { key.fill(0) }
        }
        val key = ByteArray(32).also { random.nextBytes(it) }
        try {
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.ENCRYPT_MODE, wrapKey())
            c.updateAAD(aad)
            val enc = c.doFinal(key)
            val tmp = File(dir, "identity-$account.tmp")
            tmp.writeBytes(c.iv + enc)
            if (!tmp.renameTo(f)) { tmp.copyTo(f, overwrite = true); tmp.delete() }
            return hex(key)
        } finally { key.fill(0) }
    }

    /** 신원 열쇠를 지운다 (새 열쇠로 다시 시작) */
    fun reset(dir: File, account: String): Boolean {
        require(account.matches(Regex("[0-9]{15,21}"))) { "bad account" }
        return File(dir, "identity-$account.bin").delete()
    }
}

/** 비밀 입력칸에만: 키보드가 배우지 않게, 추천도 끈다 */
private object SecureIme : XC_MethodHook() {
    override fun afterHookedMethod(param: MethodHookParam) {
        try {
            val v = param.thisObject as? TextView ?: return
            if (v.contentDescription?.toString() != SECURE_INPUT) return
            val info = param.args[0] as? EditorInfo ?: return
            info.imeOptions = info.imeOptions or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            info.inputType = info.inputType or android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            secureInputs++
        } catch (t: Throwable) {
            lastError = "ime: $t"
        }
    }
}

val privateChatPlugin = plugin {
    var unhooks = emptySet<XC_MethodHook.Unhook>()

    start {
        try {
            unhooks = XposedBridge.hookAllMethods(TextView::class.java, "onCreateInputConnection", SecureIme)
            hooked = unhooks.isNotEmpty()
        } catch (t: Throwable) {
            lastError = "hook: $t"
        }

        registerNativeMethod("${manifest.id}.identity") { args ->
            Identity.secret(storageDir, args.getOrNull(0) as? String ?: "")
        }
        registerNativeMethod("${manifest.id}.resetIdentity") { args ->
            Identity.reset(storageDir, args.getOrNull(0) as? String ?: "")
        }
        registerNativeMethod("${manifest.id}.random") { args ->
            val n = ((args.getOrNull(0) as? Number)?.toInt() ?: 32).coerceIn(1, 4096)
            hex(ByteArray(n).also { random.nextBytes(it) })
        }
        // 비밀 대화 화면이 열려 있는 동안 화면 캡처를 막는다
        registerNativeAsyncMethod("${manifest.id}.secure") { args ->
            val on = args.getOrNull(0) == true
            val activity = withTimeoutOrNull(300L) {
                suspendCancellableCoroutine<android.app.Activity> { cont -> withAppActivity { if (cont.isActive) cont.resume(it) } }
            } ?: return@registerNativeAsyncMethod "noactivity"
            withContext(Dispatchers.Main) {
                if (on) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
            "ok"
        }
        registerNativeMethod("${manifest.id}.status") {
            JSONObject()
                .put("imeHook", hooked)
                .put("secureInputs", secureInputs)
                .put("error", lastError ?: JSONObject.NULL)
                .toString()
        }
    }

    stop {
        unhooks.forEach { it.unhook() }
        unhooks = emptySet()
        hooked = false
    }
}
