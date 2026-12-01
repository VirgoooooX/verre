plugins {
    id("com.android.application") version "9.0.1"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
}

android {
    namespace = "io.github.virgooooox.verre"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.virgooooox.verre"
        minSdk = 24
        targetSdk = 36
        val version = file("../../../Cargo.toml").readLines().first { it.startsWith("version = ") }
            .substringAfter('"').substringBefore('"')
        val (major, minor, patch) = version.split(".").map(String::toInt)
        versionCode = major * 10000 + minor * 100 + patch
        versionName = version
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets.named("main") {
        res.directories.add("../../desktop/src-tauri/icons/android")
    }
}
