plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.yumistra.shizukuperms"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.yumistra.shizukuperms"
        minSdk = 24
        targetSdk = 35
        versionCode = 6
        versionName = "1.0.5"
    }

    // Always sign with the same key so updates install over the old version.
    // The key is not in the repo: CI writes it from secrets and passes the path and password here.
    // Without them (local builds, test jobs) release falls back to the debug key.
    val releaseStore = System.getenv("SIGNING_STORE_FILE")
    signingConfigs {
        if (releaseStore != null) {
            create("fixed") {
                storeFile = file(releaseStore)
                storePassword = System.getenv("SIGNING_STORE_PASSWORD")
                keyAlias = "perms"
                keyPassword = System.getenv("SIGNING_STORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("fixed") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("dev.rikka.shizuku:api:13.1.5")
    implementation("dev.rikka.shizuku:provider:13.1.5")
}
