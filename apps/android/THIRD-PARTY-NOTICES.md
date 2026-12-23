# 第三方组件与许可说明（Android 客户端）

Kura 自身代码采用仓库根目录 [LICENSE](../../LICENSE) 的 MIT 许可。
Android 客户端（`apps/android`，包名 `com.kura.remote`）在 APK 中**动态链接**了以下第三方原生库，
其许可与 Kura 自身许可相互独立：

## libVLC / LibVLC-Android

- **Maven 坐标**：`org.videolan.android:libvlc-all:3.7.0`（Maven Central）
- **组件**：VLC 3.0.23 原生库（`libvlc.so`）、libvlcjni JNI 桥（`libvlcjni.so`）、
  `libc++_shared.so`（Android NDK C++ 运行库，随 libvlc-all AAR 一起打包）、
  以及 AAR 内的资源/脚本（`assets/lua`、`assets/hrtfs` 等）。
- **许可**：AAR POM 声明 **GNU Lesser General Public License v2.1（LGPL-2.1）**；
  libVLC 内部包含的 FFmpeg 与各编解码/解复用模块可能采用各自的许可（LGPL/GPL 等），
  以 VideoLAN 官方发布与 VLC 法律页面为准。
- **链接方式**：Kura 仅通过 Gradle 依赖使用官方 AAR，未修改 libVLC 源码，
  未把 libVLC 静态链接进 Kura 代码；原生库以独立 `lib/arm64-v8a/libvlc.so`、
  `lib/armeabi-v7a/libvlc.so` 等形式动态加载（`System.loadLibrary`）。
  如未来需要替换/重新链接 libVLC，可在 `apps/android/app/build.gradle.kts` 中
  替换为自行构建的兼容 `org.videolan.android:libvlc-all` AAR。
- **源码与许可链接**：
  - libvlcjni（Android 绑定/JNI）：<https://code.videolan.org/videolan/libvlcjni>
  - VLC 主仓库：<https://code.videolan.org/videolan/vlc>
  - LGPL-2.1 许可全文：<https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html>
  - VLC 法律/许可说明：<https://www.videolan.org/legal.html>
  - 公开镜像（只读参考）：<https://github.com/videolan/vlc-android>
- **传递依赖**（由 libvlc-all POM 声明，均为 Apache-2.0）：
  `androidx.annotation:annotation:1.7.1`、`androidx.legacy:legacy-support-v4:1.0.0`、
  `org.jetbrains.kotlin:kotlin-stdlib:2.2.10`（实际版本由 Gradle 解析）。

## 其它第三方库

- AndroidX / Jetpack Compose / Kotlin Coroutines / Coil：Apache-2.0。
- JVM 单测用 `org.json:json:20240303`（仅测试，不进入 APK）：JSON License / 公共领域双许可。
- 具体版本见 `apps/android/app/build.gradle.kts`。

## 说明

- 本文件是组件与许可的**说明性记录，不构成法律意见**，也不对第三方许可的完整性或
  适用性提供任何保证；发布前请按 LGPL-2.1 等要求自行复核（保留版权/许可声明、
  提供对应源码获取方式、允许用户替换库等）。
- Kura 自身 MIT 许可不因打包 libVLC 而改变；libVLC 及其内部组件仍归 VideoLAN 与各自作者所有。
