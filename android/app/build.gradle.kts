plugins {
    id("com.android.application")
}

android {
    namespace = "dev.flick.tv"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.flick.tv"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        // TV boxes are ARM; drops the FFmpeg decoder's x86 builds from the APK.
        ndk { abiFilters += listOf("armeabi-v7a", "arm64-v8a") }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Signed with the debug key so `assembleRelease` installs out of
            // the box; replace with a real signing config before publishing.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    androidResources {
        // The default pattern drops `_*` directories, which would strip
        // Astro's `_astro/` (all JS/CSS) from the bundled UI.
        ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!picasa.ini:!*~"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.webkit:webkit:1.14.0")
    // Native playback of local files (NativePlayer). The FFmpeg audio decoder is
    // Jellyfin's prebuilt Media3 extension, built against this exact Media3.
    implementation("androidx.media3:media3-exoplayer:1.9.0")
    implementation("org.jellyfin.media3:media3-ffmpeg-decoder:1.9.0+1")
}
