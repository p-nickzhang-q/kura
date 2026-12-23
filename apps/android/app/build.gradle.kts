import java.io.File
import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// release 签名密钥在仓库外(/home/nickzhang/.local/share/kura-android/),
// 密码等配置只存在本机 apps/android/keystore.properties(已 gitignore)。
// 该文件缺失时 release 以未签名方式构建, 不阻断 debug/测试。
val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.isFile) {
        keystorePropsFile.inputStream().use { load(it) }
    }
}

fun keystoreProp(name: String): String? =
    keystoreProps.getProperty(name)?.trim()?.takeIf { it.isNotEmpty() }

val releaseStoreFile: File? = keystoreProp("storeFile")?.let { raw ->
    if (File(raw).isAbsolute) File(raw) else rootProject.file(raw)
}

val hasReleaseSigning: Boolean =
    releaseStoreFile != null &&
        listOf("storePassword", "keyAlias", "keyPassword").all { keystoreProp(it) != null }

// 配置齐全但 keystore 本体不见了(没备份/路径写错)时, 只在真要做 release 时清晰报错,
// 避免 debug/单测被连带阻断。
if (hasReleaseSigning && !releaseStoreFile!!.isFile) {
    val wantsRelease = gradle.startParameter.taskNames.any {
        it.contains("Release", ignoreCase = true)
    }
    val message =
        "Release keystore 不存在: ${releaseStoreFile.path}。" +
            "请从备份恢复 kura-release.jks 或修正 apps/android/keystore.properties(该文件不入库)。"
    if (wantsRelease) {
        throw GradleException(message)
    } else {
        logger.warn("Kura: $message")
    }
}

android {
    namespace = "com.kura.remote"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.kura.remote"
        minSdk = 26
        targetSdk = 35
        versionCode = 681
        versionName = "0.6.81"

        // libVLC 只带手机常见 ARM ABI (排除 x86/x86_64, 避免 APK 无谓膨胀)。
        ndk {
            abiFilters.addAll(listOf("arm64-v8a", "armeabi-v7a"))
        }
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = releaseStoreFile
                storePassword = keystoreProp("storePassword")
                keyAlias = keystoreProp("keyAlias")
                keyPassword = keystoreProp("keyPassword")
                // minSdk 26 → v2 即可安装; 显式开 v3 给将来密钥轮换留余地。
                // v1(JAR) 仅 API<24 需要, AGP 在 minSdk 26 下会自动略过。
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            // 有 keystore.properties 且 keystore 本体存在才挂 release 签名; 否则仍可
            // assembleRelease 出未签名包, 不影响 debug/单测构建。
            if (hasReleaseSigning && releaseStoreFile!!.isFile) {
                signingConfig = signingConfigs.getByName("release")
            }
            // 不开 R8/资源压缩: Compose + Media3 反射面大, 混淆收益低、崩溃风险高。
            isMinifyEnabled = false
            isShrinkResources = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        // 版本更新检查显示当前版本 (BuildConfig.VERSION_NAME / VERSION_CODE), 随 build.gradle.kts 自动更新。
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
        // libVLC 原生库体积大: 压缩存放 (安装时解压), 避免 APK 直接膨胀近百 MB。
        jniLibs {
            useLegacyPackaging = true
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2025.10.01")
    implementation(composeBom)

    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // 原生播放内核: libVLC (VLC/FFmpeg, LGPL-2.1 动态链接, 见 THIRD-PARTY-NOTICES.md)。
    // 直连文件走 /video/:id 的 HTTP Range, 兼容转码走服务端 HLS 2s 分段 (ADR 0016 / ADR 0026)。
    implementation("org.videolan.android:libvlc-all:3.7.0")

    // 封面加载 (/image?key=...&kind=cover&token=...), Coil 自带占位/失败回退空间。
    implementation("io.coil-kt:coil-compose:2.7.0")

    testImplementation("junit:junit:4.13.2")
    // JVM 单测里 org.json 只是 Android 空桩; 测试用同一 API 的纯 JVM 实现 (不进入 APK)。
    testImplementation("org.json:json:20240303")
}
