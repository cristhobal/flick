plugins {
    id("com.android.application")
}

// VICIO for phones. The UI is the same web app the TV loads from the PC; this
// module adds what a page can't do with the screen off: VICIO Cast's session,
// shared clock and the phone-side audio player (picture on the TV, sound here).
android {
    namespace = "dev.flick.mobile"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.flick.mobile"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.webkit:webkit:1.14.0")
    // The phone's half of a cast: plays only the title's audio track (AAC from
    // the PC's /api/local-audio), with a media session for the lock screen.
    implementation("androidx.media3:media3-exoplayer:1.9.0")
    implementation("androidx.media3:media3-session:1.9.0")
    // The session channel to the hub on the PC (WebSocket).
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
