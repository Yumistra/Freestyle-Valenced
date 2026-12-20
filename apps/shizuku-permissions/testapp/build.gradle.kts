plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Fake Discord for testing: package com.discord, activity com.discord.main.MainActivity.
// When launched it opens freestyleperms://open like the plugin does
android {
    namespace = "com.discord"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.discord"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "test"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}
