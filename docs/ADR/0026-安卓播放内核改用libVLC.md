# ADR 0026 — 安卓播放内核改用 libVLC（撤销 WebView，原画直连 + HLS 有界回退）

- 状态: 已接受
- 日期: 2026-12-23
- 前情: [ADR 0012](0012-手机局域网播放.md)（局域网播放）、[ADR 0013](0013-浏览器按需转码.md)（网页 fMP4/MSE）、
  [ADR 0014](0014-局域网播放进度.md)（进度）、[ADR 0015](0015-直连H264重封装缓冲.md)（网页 copy）、
  [ADR 0016](0016-安卓App_HLS按需转码.md)（安卓 HLS）、[ADR 0017](0017-播放源智能选择与自动回退.md)（选源/回退）、
  [ADR 0019](0019-拖动连续快进与网页起播.md)（拖动/±10 合并/续播提示）、[ADR 0020](0020-可选硬件转码与播放诊断.md)（硬编/诊断）、
  [ADR 0021](0021-安卓App应用内版本更新.md)（更新/镜像）、[ADR 0022](0022-局域网播放端口固定范围与旧进程清理.md)（端口）、
  [ADR 0023](0023-安卓HLS分段缩短与缓冲回看.md)（HLS 2s / ExoPlayer 缓冲回看）、
  [ADR 0024](0024-安卓流式转码progressive-fMP4.md)（安卓 progressive fMP4）、
  [ADR 0025](0025-安卓WebView网页播放页.md)（WebView 播放页，**已放弃**）

## 背景

1. **WebView 路线不可行**：ADR 0025 把安卓播放页换成 WebView 加载电脑端 embed 播放器（MSE + `/transcode`）。
   主人真机试用后反馈不可行（MSE/自动播放/横屏与进度生命周期体验不如原生），要求撤销 WebView、恢复原生播放页。
   本 ADR 对应的实现已完整 revert 2a25a56（`WebPlayerActivity`/`WebPlayerLogic`/`KuraAndroid` 桥/服务端 `embed=1`
   与 `embedPlayer` 字段全部移除，`packages/core/src/lan.ts` 回到普通网页播放器），ADR 0025 仅作历史保留。
2. **ExoPlayer 真机数据不理想**（主协调者此前在 vivo V2183A、SNOS-503 HEVC Main10、0.6.80 上实测；
   本次改动无手机、未复测）：

   | 路径（ExoPlayer / Media3） | 起播 | +10s | 远距 seek | 备注 |
   |---|---:|---:|---:|---|
   | 原画直连 `/video/:id` | 2.55s | 1.34s | 1.72s | 21s 下载 112MB（高码率/高吞吐） |
   | HLS 2s `/hls/...` | 1.08s | 0.525s | 1.84s | 服务端 2s 分段 |
   | progressive fMP4 `/transcode` | 1.26s | 1.51s | 1.37s | 无原生 seek，每次重建流 |

   ExoPlayer 默认 exact seek 对长 GOP 素材要从上一个关键帧逐帧解码并丢弃到目标点（ExoPlayer #7743/#10587/#8671），
   这是「拖动/远距跳转慢」的公开已知根因；`SeekParameters.CLOSEST_SYNC` 更快但精度降低。
3. **VidHub 路线调研（公开资料，已核实链接；未逆向其 APK，不声称实测对等）**：
   - VidHub 官方 GitHub 组织下有公开的 `VidHub-OmiSoftware/VLC-Android` 仓库，GitHub API 声明许可为 **LGPL-2.1**
     （<https://github.com/VidHub-OmiSoftware/VLC-Android>，核查日期 2026-12-23，默认分支 `main`）。
   - 开发者公开更新（新浪转载页，核查日期 2026-12-23）：
     - <https://www.sina.cn/news/detail/5143436795314253.html>（2025-03-12）：VidHub 2.0 本体与播放核心合并，
       作者称「快进快退加载速度和看本地下载的视频有什么区别」。
     - <https://www.sina.cn/news/detail/5328255450353955.html>（2026-08-04）：安卓版更新提到
       「优化开启『2.0 播放核心』后的杜比视界兼容性」「新增磁盘缓存选项，改善高码率视频及网络不稳定时的播放体验」
       「修复远程视频快进、快退或跳转进度后可能卡住的问题」。
   - 解读：这些是公开更新文案/宣传口径，不是独立基准；可确认的方向是 **原生播放内核（VLC/FFmpeg）+
     原画直连 + 缓存 + 快速/关键帧 seek**，与本 ADR 决策一致；不据此声称 Kura 与 VidHub 性能相同。
4. **目标**：用 libVLC 原生内核替换 ExoPlayer，让安卓原画直连与 seek 更接近本地视频；保留现有 Compose
   自绘控制层/手势/进度语义/旧端兼容/更新/镜像/端口/下载等全部既有功能。

## 决策

### 1. 依赖与打包：`org.videolan.android:libvlc-all:3.7.0`（LGPL-2.1，动态链接）

- **版本说明**：任务首选 `libvlc-all:3.7.8`，但实测其 AAR metadata `minCompileSdk=36`
  （3.7.1–3.7.8 均要求 compileSdk 36）；本项目约束 `compileSdk/targetSdk 35`、`minSdk 26`、包名 `com.kura.remote` 不变，
  且本机 SDK 只装 android-35。核对 Maven Central 后选用 **3.7.0**：`minCompileSdk=1`，自带 **libVLC 3.0.23**，
  Java API 与 3.7.8 相同（`LibVLC` / `MediaPlayer` / `Media` / `VLCVideoLayout` / `VLCUtil` / `HWDecoderUtil`）。
  3.6.5（libVLC 3.0.22-rc1）也可用，但 3.7.0 更新且同为稳定版。
- 移除全部 Media3 依赖（`media3-exoplayer` / `media3-exoplayer-hls` / `media3-ui`）与 `PlayerView`/`ExoPlayer` 代码，
  **单播放引擎，无双引擎冲突/虚胖**；`KuraPerf` 的 Media3 `TransferListener` 一并删除。
- **ABI**：`ndk.abiFilters = ["arm64-v8a", "armeabi-v7a"]`（至少覆盖 arm64-v8a，尽量保留 armeabi-v7a；
  排除 x86/x86_64，x86 模拟器不在支持范围；`VLCUtil.hasCompatibleCPU` 不兼容时给可读错误而不是崩）。
- **APK 体积**：libVLC 原生库很大（arm64 `libvlc.so` ≈ 42.8MB + `libc++_shared` ≈ 9.2MB；v7a ≈ 38.4MB + 0.55MB，
  解压后合计 ≈ 95MB）。`packaging.jniLibs.useLegacyPackaging = true` 压缩存放（安装时解压），
  debug APK 实测 **55MB**（56,688,291 字节测试包；其中原生库压缩后约 51.6MB，其余应用约 3–4MB）。
  这是本 ADR 的已知代价；后续如只需 arm64 可去掉 v7a 再降约 20MB。
- **许可**：新增 `apps/android/THIRD-PARTY-NOTICES.md` 记录 libVLC 3.7.0 / LGPL-2.1、动态链接方式、源码与许可链接、
  传递依赖；Kura 自身仍为 MIT；不提供法律保证，发布前需自行复核 LGPL 义务（提供源码获取方式、允许替换库等）。

### 2. 播放源：AUTO = 原画直连优先 + 有界 HLS 回退；手动保留强制切换

- `SourcePath` 精简为 `DIRECT`（`/video/:id` HTTP Range 原文件）与 `HLS`（`/hls/:id/index.m3u8` 2s 分段）。
  删除 `SourcePath.PROGRESSIVE`、`ProgressivePlayback`、`ProgressiveAvailability`、设备解码能力探测
  （`AndroidDecodeCapabilities`/`DeviceDecodeProfile`/`DirectCompatibility`）——libVLC 自带解复用/解码器，
  不再用 MediaCodecList 预测能否播放。
- **自动（默认）**：始终先 `DIRECT`（对齐 VidHub 路线）。libVLC 直接解复用/解码 HEVC Main10 / MKV / RMVB 等，
  硬件解码优先、失败自动回退软件；原画解码/解析/HTTP 失败时**有界回退**到 HLS（若电脑端可用/旧端可尝试），
  每条路径每会话最多一次，失败回原画后不再回切（禁止循环）；网络/未知错误不切源。
  旧端/无 ffmpeg 时自动模式仍可播原文件。
- **手动「原画直连」**：强制 `DIRECT`，不自动切换。
- **手动「兼容转码」**：强制 `HLS`（2s 分段 H.264/AAC，libVLC 播放），不可用时禁用并显示原因；不自动切原画。
- **旧端兼容**：沿用 `/api/capabilities` 的 `ffmpeg`/`ffprobe`/`transcode`/`hls` 与旧字段语义
  （0.6.75/.76 字段缺失按 `LegacyUnknown` 允许尝试、按需 HEAD 探测缓存 404/503/400）；
  `/video`、`/hls`、`/playback`、`/api/playback-info` 协议与鉴权不变。
- **失败分类**：libVLC 的 `EncounteredError` 事件不带 HTTP 状态码，失败后做一次**有界 HTTP 探测**
  （HEAD，405 时退回 GET `Range: bytes=0-0`；连接/读取各 2.5s，不读正文、不记录 URL/token）：
  连不上 → `NETWORK`（不切源）；2xx/3xx → `DECODE`（服务器能出字节但播放器失败，自动模式可回退）；
  ≥400 → `HTTP`（404/503/400 等按状态码给可读文案）；其它 → `OTHER`。错误文案不泄露 URL/token/路径。
- **旧端/电脑端缺 ffmpeg 的 `/hls` 404/503/400** 仍写入 `HlsAvailabilityCache` 并触发 UI 刷新（与旧逻辑一致）。

### 3. libVLC 封装与渲染（保留 Compose 自绘控制层）

- `PlayerController` 后端改为 `LibVLC` + `MediaPlayer` + `Media`；`PlayerStage` 用 `VLCVideoLayout`
  （AAR 自带 `SurfaceView` 布局）替代 `PlayerView`，通过 `controller.attachVideoLayout(view)` /
  `detachVideoLayout(view)` 在主线程挂接/解绑；`AndroidView` 的 `update` 幂等重挂，`onRelease` 解绑。
  `attachViews(layout, null, subtitles=false, textureView=false)` 只用单 SurfaceView，避免双 surface/黑屏；
  `detachViews()` + `MediaPlayer.release()` 在生命周期/切文件/退出时释放。
- 视图未就绪时不 `play()`（`pendingStartPlay` 等 `attachVideoLayout` 后起播），避免无 surface 起播黑屏。
- 事件（libVLC 通过主线程 Handler 回调）映射到现有 Compose 状态：
  `Opening/Buffering/Playing/Paused/Stopped/EndReached/EncounteredError/TimeChanged/LengthChanged/
  SeekableChanged/Vout/ESAdded/ESDeleted/ESSelected`。
  `Vout` 首次 >0 记为首次视频输出；`TimeChanged` 更新绝对位置；`LengthChanged` 更新真实时长；
  `EndReached` → `ended`、`finished=true` 保存并停止跟踪；`Buffering` 计重缓冲次数（仅已起播后）；
  `ES*`/`Playing` 刷新当前视频轨信息。
- 保留现有控制层与交互语义：单击显隐（播放中 3s 自动淡出）、双击暂停/继续、画面横拖 scrub HUD、
  时间轴按下只预览松手定位一次、连续 ±10s 200ms 合并（libVLC 不暴露前方缓冲区间，一律按缓冲外合并后提交一次）、
  倍速循环 1×→1.25×→1.5×→2×（`MediaPlayer.setRate`）、横竖屏/全屏沉浸、播放信息面板、
  错误重试/外部播放器（外部始终 `/video/:id`）、`onStop/onStart/onDispose` 释放/恢复。
- **音频焦点**：libVLC 不自带 Android 音频焦点处理；控制器手动申请 `AUDIOFOCUS_GAIN`
  （`USAGE_MEDIA`/`CONTENT_TYPE_MOVIE`），暂停/结束/释放/最终错误时放弃；`LOSS_TRANSIENT` 暂停并在 `GAIN` 时恢复。
- **生命周期**：`onStop` 保存进度并释放 `MediaPlayer`/`Media`/`LibVLC`（同时置 `hasSource=false`，Compose 解绑视图）；
  `onStart` 在刚释放过时按原路径/原位置/原播放意图重建（沿用尝试记录，不重置回退计数）；
  `onHostDispose` 保存进度、退出全屏、释放并取消协程。
- 切换文件/切源/重试复用同一个 `MediaPlayer`：先清监听并 `stop()`，再 `setMedia(新 Media)`；
  `Media` 在 `setMedia`（内部 retain）后释放本地引用，避免泄漏。

### 4. seek、缓存、硬件解码（纯 Kotlin `VlcPlaybackPolicy` 锁定）

- **缓存有界**：`network-caching = 15s`（10–30s 合理区间）、`file-caching = 1.5s`、`live-caching = 15s`；
  同时作为 `LibVLC` 全局参数与 `Media` 选项传入。`:network-caching=`/`:file-caching=` 必须在
  `Media.setHWDecoderEnabled` 之前加入，否则 libvlcjni 会补上它自己的 1500ms 默认值。
- **快速/关键帧 seek**：`MediaPlayer.setTime(ms, fast=true)` + `:input-fast-seek`。
  目标毫秒由 `VlcPlaybackPolicy.seekTimeMs(targetSec, durationSec)` 钳到 `[0, duration-0.1]`（时长未知时只保证非负）。
  libVLC 快速 seek 落到目标前的关键帧（与 ExoPlayer `CLOSEST_SYNC` 同类取舍），**落点可能略早于目标**，
  精度受 GOP 长度与 HLS 2s 分段限制；位置/进度/已看一律以 libVLC 实际回报的 `TimeChanged` 与
  `setTime` 返回值为准，不伪造目标时间。时间轴/进度/±10/拖动预览语义保持原口径。
  媒体尚未就绪时的 seek 记为 `pendingStartMs`，在 `Playing/LengthChanged/TimeChanged` 后应用一次。
- **硬件解码优先**：`Media.setHWDecoderEnabled(true, false)`（libvlc 3 生成 `:codec=mediacodec_*,all`，
  优先 MediaCodec，失败回退内置软件解码）；不强制 iomx。libVLC Java API 不公开实际使用的解码器，
  诊断面板只显示策略并诚实标「实际解码器 libVLC 不公开」，不猜测、不伪造 ExoPlayer 字段。
- **缓冲秒数未知**：libVLC 不提供前方缓冲前沿；时间轴不画伪造缓冲条，诊断面板显示「未知（libVLC 不提供前方缓冲秒数）」。
- **重缓冲/掉帧**：重缓冲次数来自 `Buffering` 事件；掉帧取 `Media.getStats().lostPictures`（拿不到则显示未知）。

### 5. 进度、诊断、KuraPerf 与文档

- **进度语义（ADR 0014 不变）**：绝对秒；约每 5s（变化 ≥2s）、暂停、seek 后 400ms 去抖、播完、离开详情、`onStop` 保存；
  已看 = `finished=true` 或 ≥95%；续播窗口 `5s ≤ pos < duration-10s`；从头重播已看文件在可播放后立刻写
  `position=0, finished=false`；未 READY 不写 0/不写虚假进度；失败不写虚构进度；进度保存失败静默不打断播放。
- **诊断面板**（`PlaybackDiagnostics`）：实际路径、播放内核 `libVLC <version>`、源/输出编码、
  服务端编码器（只认会话实际返回）、客户端视频轨（来自 `getCurrentVideoTrack()` 的 codec+分辨率）、
  解码策略（诚实说明）、网络缓存（15 秒）、缓冲（未知）、掉帧（有统计则真实值否则未知）、重缓冲次数、
  服务端转码速度；**不显示 URL/token/本地路径**，不再伪造 ExoPlayer 吞吐量等字段。
- **`KuraPerf`（仅 `BuildConfig.DEBUG`，release 永远关闭）**：logcat tag `KuraPerf`，记录
  `VLC_INIT/PLAY_FILE/ATTEMPT_START/STATE/PLAYING/PAUSED/STOPPED/ENDED/BUFFERING/FIRST_TIME/FIRST_VOUT/
  LENGTH/SEEKABLE/SEEK_REQUEST/SEEK_APPLY/ERROR/FALLBACK`（路径枚举、绝对秒/毫秒、耗时、缓存/硬解/快 seek 策略），
  不记录 URL、token、文件路径或媒体元数据，供后续真机对比。
- **文档**：更新 `CONTEXT.md` 产品边界例外、`apps/android/README.md`、ADR 0025 标为已放弃/被本文取代、
  ADR 0024 追加「安卓客户端不再使用 progressive fMP4」说明；`docs/dev/cli-contract.md` 不涉及（CLI 未变）。

## 测试与覆盖（本次执行）

- Android JVM 单测（`./gradlew --offline testDebugUnitTest`，**99 用例全过**）：
  - `VlcPlaybackPolicyTest`：缓存默认值/区间不变量、`libvlcArgs`/`mediaOptions`（含 `:input-fast-seek` 与缓存、
    无 URL/token）、硬解/快 seek 策略文案、`seekTimeMs` 钳制与非法输入、libvlc 状态常量；
  - `PlaybackSourceTest`：新端/旧端 HLS 可用性（ffmpeg/ffprobe/文件缺失/旧字段/HEAD 缓存）、
    AUTO 原画直连优先（HEVC Main10/旧端/无 ffmpeg）、手动强制与禁用原因、自动回退有界且每条路径一次、
    网络/未知不切、强制不切、HTTP 探测分类（null/2xx/404/503/400/0）、质量胶囊/路径/旧端 HLS `start` 与 `session`、
    失败文案含 404/503/解码/解析且不含 URL/token/路径；
  - `PlaybackDiagnosticsTest`：路径标签、libVLC 版本/视频轨/解码策略/网络缓存/未知缓冲与掉帧/服务端编码器/
    转码速度、原画输出=源、旧端未知项、敏感信息不出现、HLS 路径 session 白名单；
  - `PlaybackLogicTest` 等既有手势/进度/±10/拖动/时间轴/已看续播测试保持通过。
- 全量 `bun test`：**855 pass / 0 fail**（64 文件，含 `packages/core/tests/lan.test.ts` 服务端路由/转码/HLS 回归；
  revert 后 `packages/core/src/lan.ts` 与 1d41b36 逐字节一致，未改服务端）。
- `pnpm --config.verify-deps-before-run=false typecheck` 通过；
  `pnpm --config.verify-deps-before-run=false --filter @kura/desktop build` 通过。
- Android：`./gradlew --offline testDebugUnitTest lintDebug assembleDebug compileReleaseKotlin` 全部通过
  （libVLC 依赖先在线下载一次后，后续离线验证通过）。
- 测试 APK（长期 release 签名临时配置构建，构建后已恢复 `versionCode=681`/`versionName=0.6.81`、清理
  `keystore.properties`）：`/tmp/kura-vlc-test.apk`，56,688,291 字节（约 54.1 MiB），
  `versionCode=686`、`versionName=0.6.82-test`、`application-debuggable`、`minSdk 26`、`targetSdk 35`、
  包名 `com.kura.remote`、ABI `arm64-v8a` + `armeabi-v7a`、v2/v3 签名，
  证书 SHA-256 `12c2ec1088e17df5e0183a215534f613a35c31a797f9ea52506063e22ff4e6a8`（与长期 release 证书一致），
  APK SHA-256 `c421f96a3bfe8a0691c772d599f63418fced86085e6793fca9b62af79c431fa3`。
  （685 是首次真机测试包，因下面的 libVLC 初始化异常无法播放；686 为修复后的重构建测试包。）

## 后续修订（2026-12-23）：Android 16 真机 libVLC 初始化修复

**真机现象**（vivo V2183A，Android 16 / API 36，adb reverse 连本地合成库，已排除网络）：
685 测试包能连测试库看到 TEST-001，点播放立即显示「无法加载 libVLC 原生库」（`ensureLibVlc` catch 分支），
完全不能播放；logcat 有 `VLC/LibVLC/Util: ELF ABI = arm, 64bits`、`ELF arch = null`、`ELF fpu = false`，
GC 时出现 `AssertionError: VLCObject (org.videolan.libvlc.LibVLC) finalized but not natively released (1 refs)`；
没有 `VLC/LibVLC: Can't load ...` E 日志（`loadLibraries()` 未失败、应用未 `System.exit`）。

**排查结论**（不需要换 libvlc-all 3.7.8 / libvlc 4，也不需要升级 compileSdk 36 或改参数）：
- `ELF arch = null` / `ELF fpu = false` 是 `VLCUtil.readLib` 对 arm64 ELF 不解析 ARM32 attributes 的**正常日志**
  （公开 VLC Android 日志同样出现），`hasCompatibleCPU` 仍返回 true；不是 ABI/Android 16 不兼容。
- 3.7.0 AAR 的 arm64-v8a `libvlc.so`、`libvlcjni.so`、`libc++_shared.so` 的 ELF `LOAD` 对齐均为 `0x4000`（16KB），
  满足 Android 15/16 的 16KB page size 要求；`--network-caching` / `--file-caching` / `--live-caching` /
  `--no-video-title-show` 在 libVLC 3.0.23 的 option 表中都存在。
- **真正根因**：`VlcPlaybackPolicy.libvlcArgs()` 返回 Kotlin `listOf(...)` 的**定长列表**；libvlcjni 的
  `LibVLC(Context, List<String>)` 构造函数会在列表里追加 `--aout=android_audiotrack` 与
  `--android-display-chroma`、`RV16`，`options.add(...)` 在定长列表上抛 `UnsupportedOperationException`；
  该异常被 `ensureLibVlc` 的 `catch (_: Throwable)` 吞掉并统一显示「无法加载 libVLC 原生库」。
  `LibVLC` Java 对象构造中断、未执行 `nativeNew`，`mNativeRefCount` 仍为 1，GC finalizer 触发上述 AssertionError。
  这与 Android 16/ABI 无关，任何设备都会复现。

**修复**：
- 新增 `VlcPlaybackPolicy.libvlcOptions(): MutableList<String> = ArrayList(libvlcArgs())`，`ensureLibVlc` 改传可变列表
  （仍保留原 `libvlcArgs()` 纯函数供测试/文档）；新增单测锁定「`listOf` 定长列表 add 会失败、`libvlcOptions` 可追加
  `--aout`/`--android-display-chroma`/`RV16` 且不污染原参数」。
- `ensureLibVlc` / `ensureMediaPlayer` / `startAttempt` 的 `catch (Throwable)` 不再静默吞异常：
  用 `KuraPerf.describeThrowable`（仅 `BuildConfig.DEBUG`，脱敏 URL 与 token/密钥参数、折叠换行、截断）把
  **异常 class + message + 一层 cause** 写入 logcat `KuraPerf`；release 仍为空操作、不泄露 URL/token。
  新增 DEBUG 事件：`VLC_LIB_MISSING`、`VLC_CPU`、`VLC_CPU_ERROR`、`VLC_INIT_TRY`、`VLC_INIT`、`VLC_INIT_ERROR`、
  `VLC_PLAYER_INIT_ERROR`、`VLC_ATTACH_ERROR`、`VLC_MEDIA_ERROR`。
- 失败对象释放：`MediaPlayer(vlc)` 构造失败时释放刚创建的 `LibVLC` 并置空；`Media` 构造/`setMedia` 失败时释放
  本地 `Media` 引用；`LibVLC` 构造成功后才写入字段，`releasePlayer()` 依次 `setEventListener(null)`、`stop()`、
  `MediaPlayer.release()`、`LibVLC.release()`。构造前检查 `nativeLibraryDir` 中 `libc++_shared.so`/`libvlc.so`/
  `libvlcjni.so` 是否存在，缺失时给可读错误而不是让 libvlcjni `loadLibraries()` 的 `System.exit(1)` 杀进程。
- 新增 `KuraPerfTest` 覆盖脱敏/截断/class+cause；Android JVM 单测增至 **99 用例全过**。
- 重构建测试 APK：`versionCode=686`、`versionName=0.6.82-test`、同长期 release 签名（证书 SHA-256 不变），
  56,688,291 字节，SHA-256 `c421f96a3bfe8a0691c772d599f63418fced86085e6793fca9b62af79c431fa3`。

**686 仍需真机确认**：点播放能否实际起播/首帧/seek/硬解/`VLCVideoLayout` 挂接/音频焦点/进度落库；
若仍失败，请抓 `adb logcat -s KuraPerf VLC/LibVLC VLC/LibVLC/Util AndroidRuntime`，
`KuraPerf` 的 `VLC_LIB_MISSING`/`VLC_CPU`/`VLC_INIT_TRY`/`VLC_INIT_ERROR` 会给出异常 class+脱敏 message。

## 未验证 / 边界

- **真机未验证**（本次无手机/模拟器，不操作手机）：libVLC 在 vivo V2183A 上实际起播/首帧/seek 手感、
  HEVC Main10 硬解还是软件回退、MKV/高码率直连的缓存与内存、HLS 2s seek/切换、暂停/倍速/拖动/±10、
  `VLCVideoLayout` 在 Compose 全屏/横竖屏切换下的挂接（是否黑屏/重建）、`onStop/onStart` 释放重建、
  音频焦点、`POST /playback` 真机落库、旧版电脑端回退、真实 Wi-Fi/弱网；这些由主协调者后续用测试 APK
  （`KuraPerf` logcat）实测。**本次不声称 libVLC 已比 ExoPlayer 更快或达到 VidHub 体验。**
- libVLC Java API 拿不到实际解码器名称与前方缓冲秒数；诊断面板如实显示未知/策略，不伪造。
- 快速 seek 落点受关键帧/GOP 与 HLS 2s 分段限制；若真机手感/精度不可接受，可在 `VlcPlaybackPolicy`
  调 `USE_FAST_SEEK=false`（精确 seek，长 GOP 会慢）或按路径区分，不需要改 UI/进度语义。
- 未在 x86/x86_64 模拟器验证（ABI 已排除）；未验证 arm64 设备上仅保留 v7a 库的兼容场景。
- 未独立基准 VidHub；公开资料只用于方向判断。未在真实大库/弱机 CPU/弱 Wi-Fi 上实测缓存与内存峰值。

## 后果

- 得：安卓播放内核换成 libVLC（VLC/FFmpeg），原画直连覆盖 HEVC Main10/MKV/RMVB 等，硬件解码优先、
  失败可回退软件；快速/关键帧 seek 与 15s 有界网络缓存对齐「本地视频」体验方向；保留现有 Compose 控制层、
  手势、进度/已看/续播、旧端 HLS 回退、更新/镜像/端口/下载；移除 Media3/ExoPlayer/progressive/设备能力探测，
  单引擎、代码更简单；WebView 路线已彻底回退，服务端回到普通网页播放器。
- 失：APK 体积显著增加（debug 测试包约 55MB，原生库占绝大部分）；ABI 只保留 ARM；libVLC 不暴露实际解码器/
  缓冲前沿，诊断两项只能显示未知/策略；快速 seek 有精度取舍；音频焦点需控制器自己处理；
  `libvlc-all:3.7.0` 而非 3.7.8（后者要求 compileSdk 36）。
- 与旧 ADR 的关系：**取代 ADR 0025**（WebView 播放页已放弃并撤销）；**限定性修订 ADR 0024**
  （安卓客户端不再使用 `/transcode` progressive fMP4，服务端 `/transcode`/网页 MSE 保留不变）；
  ADR 0023 的 ExoPlayer 缓冲/回看策略不再适用于安卓客户端（服务端 HLS 2s 分段/预取/缓存全部保留）；
  ADR 0012/0013/0014/0015/0016/0017/0018/0019/0020/0021/0022 的边界、鉴权、路由、进度口径、更新/镜像、端口修复不变。

## 何时重新评估

- 真机 `KuraPerf` 显示原画直连 seek 仍慢或快速 seek 落点不可接受 → 先调 `VlcPlaybackPolicy`
  （fast seek/缓存/硬解策略），必要时按路径区分；不要退回 WebView/MSE 或双播放器。
- 真机出现 HEVC Main10/硬件解码黑屏或花屏 → 评估按设备/编码关闭硬解回退软件，或增加可切换的解码选项，
  保持诊断不伪造。
- APK 体积成为发布阻碍 → 评估只保留 arm64-v8a（或按 ABI 拆包），并同步更新 README/更新资产命名约定。
- 上游 libvlc-all 提供 compileSdk 35 可用的 3.7.8+ 稳定版（或项目升级 compileSdk）→ 可升级依赖版本，
  保持本 ADR 的播放/回退/进度/诊断语义不变。
