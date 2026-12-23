plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

val releaseTasksRequested = gradle.startParameter.taskNames.any {
    it.contains("release", ignoreCase = true)
}
val releaseKeystorePath = System.getenv("OMP_REMOTE_KEYSTORE")
val releaseKeyPassword = System.getenv("OMP_REMOTE_KEY_PASSWORD")
if (releaseTasksRequested &&
    (releaseKeystorePath.isNullOrBlank() || releaseKeyPassword.isNullOrEmpty())
) {
    throw GradleException(
        "Release signing requires OMP_REMOTE_KEYSTORE and OMP_REMOTE_KEY_PASSWORD.",
    )
}

configurations.configureEach {
    // flutter_secure_storage already supplies Tink's Android artifact; the
    // UnifiedPush connector also requests the overlapping pure-Java artifact.
    exclude(group = "com.google.crypto.tink", module = "tink")
}

android {
    namespace = "dev.ohmypi.omp_remote"
    compileSdk = 37
    ndkVersion = flutter.ndkVersion

    compileOptions {
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "dev.ohmypi.omp_remote"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        create("release") {
            storeFile = releaseKeystorePath?.let { file(it) }
            storePassword = releaseKeyPassword
            keyAlias = "omp-remote"
            keyPassword = releaseKeyPassword
            storeType = "PKCS12"
        }
    }

    buildTypes {
        getByName("release") {
            signingConfig = signingConfigs.getByName("release")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    implementation("androidx.core:core:1.16.0")
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")
}
