pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "FlickTV"
include(":app")
// VICIO for phones: the same UI, plus VICIO Cast (picture on the TV, sound on the phone).
include(":mobile")
