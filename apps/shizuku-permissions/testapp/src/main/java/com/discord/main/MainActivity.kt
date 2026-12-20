package com.discord.main

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle

/** Does the same as the plugin's Linking.openURL('freestyleperms://open') (once on launch; not again when returning, like real Discord) */
class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Revoking a permission makes Android restart the app, so state is kept in a file
        val prefs = getSharedPreferences("test", MODE_PRIVATE)
        if (prefs.getBoolean("opened", false)) return
        prefs.edit().putBoolean("opened", true).commit()
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("freestyleperms://open")))
    }
}
