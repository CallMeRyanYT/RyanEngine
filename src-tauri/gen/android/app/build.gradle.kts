import java.util.Properties
import java.security.KeyStore
import java.security.MessageDigest
import groovy.json.JsonSlurper
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// Preserve Tauri's shipped 1,005,xxx series across both ABI flavors.
val appVersion = (JsonSlurper().parse(file("../../../tauri.conf.json")) as Map<*, *>)["version"] as String
val parts = appVersion.split(".").map { it.toInt() }
require(parts.size == 3 && parts.all { it >= 0 } && parts[1] < 1000 && parts[2] < 1000)
val appCode = parts.fold(0L) { code, part -> code * 1000 + part }
require(appCode in 1005006L..2100000000L)
val keyFile = file(System.getenv("RYANENGINE_KEYSTORE") ?: System.getProperty("user.home") + "/.android/ryanengine-release.p12")
val password = System.getenv("RYANENGINE_STORE_PASSWORD")
val releaseCert = "e93c5a2f03638ffec6b9fdfd234baaefaa2b13cdc813c1377f0b3381cec5526b"

android {
    compileSdk = 36
    namespace = "com.ryanengine.app"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "true"
        applicationId = "com.ryanengine.app"
        // Only Android 9+ understands v3 proof of rotation. Keep a separate
        // v2 release for Android 7 and 8, signed with the same release key.
        minSdk = if (providers.gradleProperty("ryanRotation").orNull == "true") 28 else 24
        targetSdk = 36
        versionCode = appCode.toInt()
        versionName = appVersion
    }
    signingConfigs {
        create("ryanRelease") {
            storeFile = keyFile
            storeType = "PKCS12"
            storePassword = password
            keyAlias = "ryanengine"
            keyPassword = password
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = signingConfigs.getByName("ryanRelease")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

val verifyReleaseIdentity = tasks.register("verifyReleaseIdentity") {
    doLast {
        require(tauriProperties.getProperty("tauri.android.versionName") == appVersion &&
            tauriProperties.getProperty("tauri.android.versionCode") == appCode.toString()) {
            "Tauri version mismatch. Regenerate tauri.properties with tauri android build."
        }
        require(!password.isNullOrBlank() && keyFile.isFile) { "Missing RyanEngine release keystore or RYANENGINE_STORE_PASSWORD" }
        val store = KeyStore.getInstance("PKCS12")
        keyFile.inputStream().use { store.load(it, password!!.toCharArray()) }
        require(store.isKeyEntry("ryanengine"))
        val digest = MessageDigest.getInstance("SHA-256").digest(store.getCertificate("ryanengine").encoded)
            .joinToString("") { "%02x".format(it) }
        require(digest == releaseCert) { "Unexpected RyanEngine signing certificate" }
        logger.lifecycle("RyanEngine $appVersion ($appCode) signing certificate SHA-256 $digest")
    }
}
tasks.matching { (it.name.startsWith("pre") && it.name.endsWith("ReleaseBuild")) ||
    (it.name.startsWith("validateSigning") && it.name.endsWith("Release")) }.configureEach {
    dependsOn(verifyReleaseIdentity)
}

apply(from = file("tauri.build.gradle.kts"))
