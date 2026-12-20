pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "ShizukuPermissions"
include(":app")
// Fake Discord for testing (built only in the CI emulator test)
include(":testapp")
