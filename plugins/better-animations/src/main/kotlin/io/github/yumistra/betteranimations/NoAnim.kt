package io.github.yumistra.betteranimations

import de.robv.android.xposed.XC_MethodHook
import org.json.JSONObject
import java.io.File

/**
 * "No animations": acts as if the phone's "Remove animations" were on, only inside Discord.
 *  - Native code only turns off message effects, shifting and bounce (BetterAnimationsPlugin.loadConfig)
 * Reads "noAnimations" from the JS settings in storage.json.
 */
internal object NoAnim {
    @Volatile
    var on = false
        private set

    fun read(dir: File): Boolean = try {
        val file = File(dir, "storage.json")
        file.isFile && JSONObject(file.readText()).optBoolean("noAnimations", false)
    } catch (e: Throwable) {
        false
    }

    // The global Android animator scale (ValueAnimator durationScale) is left alone.
    // Setting it to 0 sometimes kept back navigation (including predictive back) from finishing, leaving a blank gray screen.
    fun set(value: Boolean) {
        on = value
    }

    /**
     * The hook that shrank screen transitions (View animations) to 0 was removed. Fragment transitions sometimes didn't finish,
     * leaving a blank gray screen after going back. Screen transitions are reduced via "reduce motion" on the JS side instead.
     */
    @Suppress("UNUSED_PARAMETER")
    fun hook(): List<XC_MethodHook.Unhook> = emptyList()
}
