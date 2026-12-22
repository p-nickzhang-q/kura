# Kura Android（列表/详情/设置原生 + WebView 网页播放页；当前发布基线 v0.6.80）

面向局域网播放的 Kura 安卓客户端：**列表 / 详情 / 设置保持原生 Kotlin + Jetpack Compose**，
UI 对照电脑端内嵌手机网页版（`packages/core/src/lan.ts`）的深色设计；**播放页自 ADR 0025 起改用受控全屏 WebView
加载电脑端现有网页播放器的 `embed=1&item=<key>&file=<id>&start=<秒>&autoplay=1` 模式**（MSE + `/transcode` fMP4，
与网页端同引擎）。原生 **Media3 ExoPlayer + HLS 2s + progressive fMP4** 代码保留为旧版电脑端、
WebView 加载失败/桥超时或用户手动选择的降级对照，不是整个 App 的 WebView 套壳。

复用现有服务端接口（`/api/items`、`/api/facets`、`/api/item`、`/image`、`/video/:id`、`/transcode/:id`、
`/hls/:id/...`、`/playback`、`/api/capabilities` 新增 `embedPlayer: true` 字段）；不新增服务端路由，
MSE 仍只在电脑端已有网页播放器里。网页 embed 入口/桥/旧端兼容见 [ADR 0025](../../docs/ADR/0025-安卓WebView网页播放页.md)，
HLS 按需转码与原生回退见 ADR 0016/0017/0023/0024；应用内版本更新与第三方公益下载节点见
[ADR 0021](../../docs/ADR/0021-安卓App应用内版本更新.md)。

## 构建环境

- JDK 17
- Android SDK：`platforms/android-35`、`build-tools/35.0.0`
- Gradle 8.13（仓库内已带 wrapper）
- 参考环境里 SDK 在 `/home/nickzhang/.local/share/xiaoya-android-sdk`。首次构建前在
  `apps/android/local.properties` 写（**不要提交**，已在 `.gitignore` 忽略）：

  ```properties
  sdk.dir=/home/nickzhang/.local/share/xiaoya-android-sdk
  ```

## 构建 / 测试 / 安装

```bash
cd apps/android

./gradlew testDebugUnitTest   # JVM 单元测试（URL 解析/筛选 query/格式化/进度阈值/scrub 目标/流式转码与选源回退/WebView embed URL/旧端回退/桥白名单/进度与已看/诊断/版本更新等）
./gradlew assembleDebug       # 产出 app/build/outputs/apk/debug/app-debug.apk（debug 签名, 仅开发自用）
./gradlew lintDebug           # Android Lint

# release 签名包（需本机 keystore.properties, 见下节）
./gradlew assembleRelease     # 产出 app/build/outputs/apk/release/app-release.apk

# 安装到已连接设备/模拟器（需打开 USB 调试）
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## Release 签名

- 长期保留的 release keystore 放在**仓库外**:
  `/home/nickzhang/.local/share/kura-android/kura-release.jks`（PKCS12，别名 `kura`，RSA 3072，有效期 10000 天）。
  同目录 `README.txt`（0600）记录别名、密码与备份清单。
- **务必备份** `kura-release.jks` 与密码：丢失后将无法对已发布版本升级覆盖安装，只能换包名重发。
- 本机配置文件 `apps/android/keystore.properties`（0600，已 `.gitignore`，**绝不入库**）：

  ```properties
  storeFile=/home/nickzhang/.local/share/kura-android/kura-release.jks
  storePassword=<密码>
  keyAlias=kura
  keyPassword=<密码>
  ```

  `app/build.gradle.kts` 在配置 phase 读取它（`rootProject.file("keystore.properties")`），据此创建
  `signingConfigs.release` 并挂到 `buildTypes.release`；开启 v2/v3 签名（minSdk 26 不需 v1），**不开 R8/资源压缩**（`isMinifyEnabled = false`，
  避免 Compose/Media3 反射问题）。
- 缺 `keystore.properties` 时 `assembleRelease` 仍可执行，产出**未签名**包（`app-release-unsigned.apk`，debug/单测不受影响）；
  若 properties 存在但 keystore 本体缺失，只有 release 任务会报清晰错误。
- 校验产物：

  ```bash
  $ANDROID_HOME/build-tools/35.0.0/apksigner verify --verbose --print-certs app/build/outputs/apk/release/app-release.apk
  $ANDROID_HOME/build-tools/35.0.0/aapt2 dump badging app/build/outputs/apk/release/app-release.apk | head -3
  $ANDROID_HOME/build-tools/35.0.0/zipalign -c -v 4 app/build/outputs/apk/release/app-release.apk
  ```

- `versionCode` 随版本递增（当前 `680`，对应 `versionName 0.6.80`）；以后每次发布必须先递增 `versionCode` 才能覆盖安装。

APK 信息：包名 `com.kura.remote`，应用名 `Kura`，`minSdk 26`，`compileSdk/targetSdk 35`，
启动 Activity `com.kura.remote.MainActivity`，无 ActionBar、深色主题、edge-to-edge，
Manifest 声明 `INTERNET` 与 `usesCleartextTraffic="true"`（局域网 HTTP）。


### 播放交互与续播（阶段 3）

- 时间轴拖动：按下/移动只预览目标，松手才真实定位一次；取消手势不定位；保留点击跳转、画面横拖、
  暂停状态与原倍速，预览目标不写入播放进度。
- 连续 ±10 秒：目标在当前已知缓冲内立即跳；缓冲外短暂合并（200ms）连续意图，按预览目标累加并钳制，
  只提交一次最终定位；往回跳不假定历史缓冲已缓存；暂停/切源/回退/重试/退出与生命周期会取消或落定
  待提交目标，避免旧定时器影响新片或误写进度。
- HLS 续播/非零位置：playlist 请求可选携带 `?start=<秒>`，服务端按实际分段计划从覆盖目标的段开始
  预取（不先预取片头、不额外起进程），完整 VOD 时间轴与绝对 PTS 不变；无提示旧客户端与旧服务端兼容。

## 设置页版本更新（App 内更新）

设置页底部新增「版本更新」区（页面可滚动，不遮挡服务器地址/token 输入与连接按钮）：

- 显示当前版本 `v<BuildConfig.VERSION_NAME>（versionCode <BuildConfig.VERSION_CODE>）`（随 `app/build.gradle.kts` 自动更新，
  当前不改版本号）。点「检查更新」手动只读查询
  `https://api.github.com/repos/p-nickzhang-q/kura/releases/latest`；直连失败/超时/限流时，
  用固定白名单公益节点 `https://gh-proxy.com/` 转发同一个只读请求兜底。
  请求不携带 token、设备标识、媒体库信息或局域网地址；只接受 HTTPS 白名单地址，不跟随重定向。
- 版本比较：严格解析正式版 semver `vX.Y.Z`（数字逐段比较，忽略 `draft` / `prerelease` / 预发布或异常 tag）；
  `versionCode` 仅在版本相等且 Release 提供（可选 `versionCode`/`version_code` 字段或 tag 的 `+<数字>`）时做 tie-break。
- 发现新版本时展示当前/最新版本、发布日期与纯文本更新说明（剥离 HTML/脚本并截断到 1200 字符，
  用 Compose `Text` 显示，不加载 HTML/远程脚本）。
- **Android APK 资产命名约定**：Release 需上传 `Kura-<version>-android.apk`（通用）或
  `Kura-<version>-android-<abi>.apk`（`arm64-v8a` / `armeabi-v7a` / `x86_64` / `x86` / `universal`），
  且 asset URL 必须是 `https://github.com/p-nickzhang-q/kura/releases/download/<tag>/<同名文件>`。
  App 按 `Build.SUPPORTED_ABIS` 选匹配架构，其次通用包；无匹配/无 APK/链接不合规时明确说明原因，
  不提供下载按钮，改为「打开 Releases 页面」。
- 下载源明确可选：**GitHub 官方直链 / 国内公益加速 `gh-proxy.com` / 备用 `ghfast.top`**。
  镜像 URL 只由白名单节点前缀 + 已校验官方 APK asset URL 直接拼接；打开前再次校验 HTTPS 白名单
  （拒绝 `javascript:`/`file:`/`http:`/未知域名/编码绕过/query token），用 `Intent.ACTION_VIEW`
  交给系统浏览器/下载器，再由系统安装器更新。**不申请安装未知应用权限（`REQUEST_INSTALL_PACKAGES`），
  不做应用内安装**。
- UI 明确提示：第三方公益节点仅转发 GitHub 公开安装包，不接触媒体库、播放记录、设置与 token；
  节点可能限速或失效，失败时改用 GitHub 官方直链或「打开 Releases 页面」。
- 失败/无网络/限流/服务端 HTML 错误页均给简洁中文原因 + 「打开 Releases 页面」；
  不清空任何已有服务器设置、播放记录或媒体配置。重复点击去重，离开设置页时取消在途请求并忽略迟到响应。
- 更新检查只读公开数据；不新增运行时依赖；单测额外使用 `org.json:json`（仅测试，替代 Android JVM 单测里的空桩，
  不进入 APK）。

## 首次启动 / 服务器设置

1. 电脑端 Kura 设置里打开「手机播放（局域网）」，复制形如
   `http://192.168.31.243:48620/?token=xxx` 的完整播放地址。
2. 手机与电脑连接同一 Wi-Fi，打开 Kura App：首次无配置会直接显示设置页。
3. 粘贴完整地址点「连接」，或分开填「服务器地址」+ `token`。
4. 连接时请求 `/api/facets?limit=1` 校验：
   - 成功：保存到应用私有 SharedPreferences（不写日志、不进系统备份）并进入媒体库；
   - 失败：区分连接失败 / 超时 / token 错误或地址不对（HTTP 404）/ 非 Kura 响应，并给出可读提示。
5. 之后可在媒体库顶栏的齿轮按钮重新打开设置修改服务器、查看当前主机与连接状态，或「清空重填」。
   token 输入框默认掩码，可点「显示」查看；页面/错误提示里不会显示 token。

## 功能

### 媒体库

- 顶栏：蓝色 K 标志 + Kura + 连接状态（局域网已连接 / 连接中 / 连接断开）+ 设置 + 刷新。
- 搜索框（搜番号 / 标题 / 演员 / 标签，键盘搜索提交 `q`）；「筛选」按钮带已选条件数徽标。
- 横向快捷 chips：全部 / 收藏 / 破解 / 缺封面 / 类型（有码、无码、FC2、国产、素人、欧美、动漫、UGC（本地）、影视）。
  计数来自 `/api/facets`，0 条的类型按网页逻辑隐藏（已选中的仍显示以便取消）。
- 标题行（全部影片 / 收藏 / 破解版 / 缺封面 / 类型 / 状态 / 单标签…）+ 共 N 部；已选条件 chips 可单个移除或清空筛选。
- 2 列海报网格：封面 `/image?key=...&kind=cover&token=...`（Coil），加载失败/无封面时保留深色渐变 + 序号占位；
  2:3 圆角 14dp；左上类型胶囊 + 右上年轻；底部渐变 + 编号/标题；破解条目标题上方暖色「破解」胶囊；
  已看绿色「已看」徽标；有 resume 时海报底部显示细进度条；卡片下方标题 + `年份 · 片商`。
- 分页每页 24 条：底部「加载更多」按钮，滚到底自动加载；显示「已显示 X / 共 N 部」；
  加载中骨架屏、空库/空筛选提示、断网可重试错误条。
- 返回列表保留筛选/搜索/已加载分页/滚动位置；详情里保存进度后本地同步当前卡片（已看/续播条）。

### 筛选抽屉（暗色 ModalBottomSheet）

- 快捷：收藏 / 破解 / 缺封面；状态：全部 / 未刮削 / 已刮削 / 抓取失败；
  类型：全部 + 有码/无码/FC2/国产/素人/欧美/动漫/UGC（本地）+ 影视（`type=__untyped__`），带计数。
- 「搜候选」输入框实时过滤片商/厂牌/系列/导演/标签/演员候选。
- 片商/厂牌/系列/导演单选带条数；标签多选 AND（`tags=a&tags=b`）；演员多选 OR（`actors=x&actors=y`），多选上限 30。
- 底部固定「清空全部」「完成」；点「完成」应用并重新加载列表，chips 同步。

### 详情 / 播放（网页播放页 ADR 0025 + 原生降级对照）

- 原生详情页顶部保留 16:9 封面/播放占位（不再创建内嵌 `PlayerController`/ExoPlayer）：
  点击封面、主按钮「继续播放 mm:ss / 从头播放 / 重新播放」、次按钮「从头播放」、每文件行「播放/继续/重新播放」
  全部启动全屏 `WebPlayerActivity`（Intent 只带 item key/fileId/startSec，不带 token；token 由 App 自己的配置构造 URL）。
- **WebView 播放页（默认主路径，ADR 0025）**：
  - 全屏、暗色、edge-to-edge、沉浸式系统栏、屏幕常亮、硬件加速 WebView；加载
    `baseUrl + /?embed=1&item=<key>&file=<id>&start=<秒>&autoplay=1&token=...`（embed 模式由电脑端网页播放页提供）。
  - 只允许与配置 `baseUrl` 同源的导航/资源请求；禁 file/content 访问、禁缩放、禁混合内容、禁弹窗；
    `setMediaPlaybackRequiresUserGesture(false)` 仅用于局域网受信 Kura 页面自动播放；外链/异常跳转拦截并安全提示，
    不把 URL/token 写入 logcat/崩溃文案。
  - 页面只显示播放器区域（隐藏列表/详情/筛选），提供退出按钮；嵌页保留网页原有 MSE/copy/progressive 播放、
    5 秒/暂停/拖动/结束/离开进度保存、已看、单击/双击/横拖 scrub、倍速、±10 合并、时间轴拖动预览、播放信息面板。
  - 受控桥 `window.KuraAndroid`：`ready()`、`exit()`、`setOrientation("landscape"|"portrait")`、
    `event(type, value)`（白名单+有限数字）、`error(code)`（白名单）；Android 侧再次做同源与白名单校验。
    embed 横屏/退出由原生处理（不依赖 WebView 的 Fullscreen API / `screen.orientation.lock`）；页面无桥时保持网页原行为。
  - 生命周期：`onPause`/`onStop` 调页面 `__kuraHostPause`（取消待提交 seek、flush 进度、暂停）并 `webView.onPause()`；
    销毁前调 `__kuraHostLeave`（flush 进度、停止 `/transcode` 流）、移除桥并销毁 WebView。
    返回键先退出横屏，再关闭播放页回原生详情；关闭后 `DetailState.refreshAfterPlayback()` 从 `/api/item`
    重新拉取进度/已看/续播并同步列表卡片。
  - **旧版电脑端兼容**：`/api/capabilities` 无 `embedPlayer` 或为 false（或能力请求失败）时不加载 embed，
    而在 WebView 中加载现有普通网页 `/?token=...#item=<key>`，并显示原生悬浮「返回详情」「原生播放器」按钮，
    用户可至少手动点播，不会白屏等桥。
  - **故障降级**：embed 页面 15 秒未 `ready`、主框架加载失败/HTTP≥400/渲染进程退出、或页面桥报告
    `params/item/network/media/file` 错误时，显示可读错误面板：重试加载网页播放器 / 改用原生播放器 /
    外部播放器打开直链 / 返回详情。原生降级复用现有 `PlayerController` + `PlayerStage`（同一套选源/自动回退/
    HLS/progressive/进度逻辑），提供返回按钮；同一时刻只运行 WebView 或 ExoPlayer 之一。
  - 仅 `BuildConfig.DEBUG` 的 `KuraPerf` 记录 `WEB_PAGE_START/FINISH`、`WEB_LOAD`、`WEB_READY/TIMEOUT`、
    `WEB_PLAYING/FIRST_FRAME/SEEK`、`WEB_PAGE_ERROR`、加载/资源拦截、横屏切换等（白名单枚举/数字位置，不含 URL/token/文件名）。

- 以下为**原生降级对照逻辑**（仍保留单测与运行时代码，仅在旧端手动/页面失败/用户选择「原生播放器」时启用）：
- 顶部返回按钮 + 编号 crumb；视频区 16:9 全宽（横屏全屏时铺满屏幕）。
- 播放源（ADR 0016 + ADR 0017 + **ADR 0024 流式转码**）：
  - **路径语义**：`原画直连`（`/video/:id`，Range 原文件）、`流式转码`（`/transcode/:id?start=<绝对秒>`，
    服务端 `streamFfmpegResponse` 边转边 pipe 的 fragmented MP4 连续流，Media3 `ProgressiveMediaSource` +
    `FragmentedMp4Extractor` 原生播放，**不是 WebView/MSE，不叫 HLS**）、`HLS 分段转码`
    （`/hls/:id/index.m3u8`，2 秒 H.264/AAC MPEG-TS，保留为回退/内部路径，旧 App 不受影响）。
  - **自动模式（默认推荐）**：按本机 `MediaCodecList` 真实解码能力（视频编码/profile/位深/最大宽高、音频编码）
    + 容器 + `/api/item` 的 `media` 编码信息选择；**兼容原画优先**（浏览器 `directPlay=false` 不代表设备不能解码，
    例如设备支持 HEVC Main10 时仍走原画直连）。设备明确不能解码或旧端需要转码时**优先流式转码**；
    流式转码不可用/旧端不支持时回退 HLS 2s；都不行再尝试原画，保持可播性。
  - **自动回退（有界防循环）**：原画解码/解析失败 → 流式转码（可用/旧端可尝试）→ HLS 2s；
    流式转码失败（HTTP 404/503/400、fMP4 解析、解码）→ HLS 2s → 原画；HLS 失败 → 未试过的流式转码或原画；
    **每条路径每会话最多尝试一次**；网络错误/未知错误不来回切；旧回调按 attempt token 隔离；
    切换保留绝对进度、原播放/暂停意图、倍速、全屏，未 READY 的失败不回写虚假进度；双/三失败合并显示真实原因。
  - **手动质量**：顶部质量胶囊（实际路径，如「自动 · 原画直连」「自动 · 流式转码」「自动 · HLS 分段转码」）
    点开可选「自动（推荐）/ 原画直连 / 兼容转码」；强制原画不自动切换；强制兼容转码优先流式转码，
    旧端或运行时失败回退 HLS（同类服务端转码，不擅自切原画），都不可用时禁用并显示原因。
    **仅 DEBUG 测试构建**额外显示「强制 HLS 2s（调试）」选项（release 不显示且逻辑拒绝），用于真机对比
    现有 2s `/hls` 的缓冲内/远距 seek 与缓冲表现；走原 `HlsMediaSource`，KuraPerf 日志同样记录（`path=HLS`）。
  - **旧端兼容**：`/api/capabilities` 的 `ffmpeg` + `transcode`（0.6.72+ 已有 `/transcode`）决定流式转码可用性，
    不依赖 ffprobe/时长（`ffprobe-missing` 时仍可流式，仅 HLS 不可用）；文件缺失/缺 ffmpeg 明确不可用；
    capabilities 缺失时按旧字段/旧 HLS 兼容尝试；`/api/item` 没有 `hls/media` 字段时仍按 0.6.75/.76 做有界 HEAD 探测备份。
  - **流式转码会话/offset/seek（ADR 0024）**：
    - `/transcode?start=target` 输出时间轴从 ~0 开始，客户端记 `streamOffset = target`（3 位小数、按真实时长钳制），
      **绝对位置 = offset + ExoPlayer 相对位置**；播放信息/UI/缓冲/进度/已看全部使用绝对秒，时长用
      `activeFile.durationSec`（真实时长），不用 progressive live 流的相对 `player.duration`。
    - Media3 `ProgressiveMediaPeriod` 对无 sidx/无 mehd 的 fMP4 只给 `SeekMap.Unseekable`，原生 `seekTo` 会被强制归 0，
      因此**所有有效跳转（时间轴/画面横拖松手、±10 秒、续播定位、结束后重播）都从目标绝对秒重建新
      `/transcode?start=target` 会话**；拖动中只预览不重建，连续 ±10 秒 200ms 合并最后一次；目标与当前位置
      ≤0.05s 不重建；重建保留播放/暂停状态、倍速、横竖屏，暂停/恢复/倍速切换不重启流。
    - 旧 HTTP 连接取消（stop/clearMediaItems/切源/退出/生命周期）后服务端 `streamFfmpegResponse` 立即杀 ffmpeg
      并释放 `/transcode` 3 路并发名额；流结束按现有 finished 逻辑保存。
    - 重建/切源/退出/暂停/生命周期在尚未 READY 时保留**最后已知绝对位置**（请求起点/seek 目标），不写 0 或相对 offset；
      失败不写虚构进度；进度/续播/已看口径仍与网页/ADR 0014 一致。
  - **诊断与测试计时**：播放信息面板显示实际路径（`流式转码（fMP4）` / `HLS · 全转码` 等）、源/输出编码、
    服务端编码器（只认会话实际返回）、客户端解码器、缓冲（绝对映射后的前方秒数）、掉帧、重缓冲、吞吐量/转码速度，
    不泄露 URL/token/路径。`KuraPerf`（`BuildConfig.DEBUG` 才启用，release 永远关闭）向 logcat 打带毫秒时间戳的
    起播/seek 重建/`STATE_BUFFERING`/`STATE_READY`/首帧/HTTP 首字节与字节数/耗时事件，供真机排查；
    不记录 token、URL 或文件路径；HTTP 事件带当前路径枚举（`path=HLS/PROGRESSIVE/DIRECT`）便于真机对照。
  - **原画直连文件**仍走 `<base>/video/<fileId>?token=...` 原文件 Range 流；「复制直链」「外部打开」永远给 `/video/:id` 原文件。
  - UA `KuraAndroid`；ExoPlayer 缓冲策略由纯 Kotlin `PlaybackBufferPolicy` 常量定义并单测锁定（ADR 0023）：
    `DefaultLoadControl` min 30s / max 120s / 起播 2s / 重缓冲 4s，另加 30s 回看缓冲（从关键帧保留）；
    流式转码与 HLS/直连共用同一 LoadControl；HTTP 读超时 20s。
- 自绘控制层（`PlayerView` 关闭原生 controller）：
  - 顶部胶囊：状态（正在播放 / 已暂停 / 缓冲中）+ 绿点 + 右侧播放源胶囊（显示实际路径，可点开手动质量选择）；
    缓冲中居中提示；
    播放出错显示基于实际原因的错误（解码不支持/容器/profile/分辨率、HLS 404 与 503 区分、网络错误、双失败合并），
    并提供「重试」「外部打开」（`Intent.ACTION_VIEW` 交给 VLC/MX 等，直链始终是原文件 `/video/:id`）。
  - 底部：时间轴（已播主色 + 已缓冲浅色 + knob，点击/拖动定位）、播放/暂停、后退 10 秒、前进 10 秒、
    `当前 / 总时长`（≥1h 为 `h:mm:ss`）、倍速循环 `1×→1.25×→1.5×→2×`、全屏/横屏按钮；按钮与触控目标 44dp+。
  - 手势：单击显示/隐藏控制层（播放中 3 秒自动淡出，暂停/缓冲/错误/操作时保持显示）；
    双击暂停/继续；画面内横向拖动 scrub（竖向滑动忽略；横移 >10dp 且横向主导；
    `span = min(duration, 180s)`，短片全宽=全片；松手 `seekTo` 并保持原播放态；
    HUD 显示目标时间 / 总时长 + 「快进 +mm:ss / 快退 -mm:ss」差值，松手后 250ms 淡出）。
  - 全屏：Activity 锁定横屏 + 沉浸式隐藏系统栏；退出恢复竖屏并显示系统栏；返回键先退出全屏再回列表。
- 播放进度/已看（与 ADR 0014 / 网页版同口径）：
  - `POST /playback?token=` JSON `{fileId, positionSec, durationSec, finished}`；
    约每 5s（位置变化 ≥2s 才发）、暂停、seek 后 400ms 去抖、播完、离开详情、`onStop` 时保存；
    失败/超时/404 一律静默，不影响播放。
  - 已看：显式 `finished=true` 或位置 ≥95%；续播窗口：未看完且 `5s ≤ position < duration - 10s`。
    从头重播已看文件时在可播放后立刻保存 `position=0, finished=false` 清除「已看」。
  - `onStop`/销毁时保存进度并 `release()` ExoPlayer；`onStart` 在刚释放过时按原位置重建。
- 详情内容（视频下方竖向滚动）：破解胶囊 + 类型/年份/时长 eyebrow、标题、编号 · 片商、简介；
  主按钮「继续播放 mm:ss / 从头播放 / 重新播放」+ 次按钮「从头播放」+「复制直链给 VLC / MX」；
  元信息 2 列（片商/厂牌/系列/导演/演员/标签/发行日期/时长/原名，有值才显示）；
  文件列表（文件名、扩展名、大小、S/E、直连/设备解码信息、每文件进度「看到 mm:ss / % · 共 mm:ss」或「已看 · 共 mm:ss」、
  播放/继续/重新播放、复制直链）；多文件各自保存进度，切换文件先保存前一个并重置播放器。

## 代码结构

```
apps/android/
├── settings.gradle.kts / build.gradle.kts / gradle.properties
├── gradlew / gradlew.bat / gradle/wrapper/         # Gradle 8.13 wrapper
├── local.properties                                 # 本机 SDK 路径，已忽略，不提交
├── app/build.gradle.kts
└── app/src/
    ├── main/AndroidManifest.xml
    ├── main/res/values/{strings,colors,themes}.xml
    ├── main/res/mipmap-xxxhdpi/ic_launcher.png      # 复用 desktop 胶卷盘图标
    ├── main/java/com/kura/remote/
    │   ├── KuraApp.kt / MainActivity.kt              # Application 级状态、edge-to-edge 宿主
    │   ├── WebPlayerActivity.kt                      # 全屏 WebView 播放页/JS 桥/旧端回退/原生 ExoPlayer 降级
    │   ├── data/Models.kt                            # 纯数据模型（无 Android 依赖）
    │   ├── data/Api.kt                               # HttpURLConnection 客户端 + org.json 解析 + 错误分类
    │   ├── data/SettingsStore.kt                     # SharedPreferences 私有存储
    │   ├── logic/ServerConfig.kt                     # 地址/token 解析、authUrl
    │   ├── logic/Filters.kt                          # 筛选状态 / query 构建 / 类型可见性
    │   ├── logic/Format.kt                           # 时间/大小/编号/进度文案格式化
    │   ├── logic/PlaybackLogic.kt                    # 进度阈值/续播聚合/scrub 目标/拖动判定
    │   ├── logic/WebPlayerLogic.kt                   # embed/legacy URL、旧端模式决策、同源校验、桥参数白名单/错误文案
    │   ├── logic/PlaybackSource.kt                   # 设备能力模型/选源/回退/质量选项/失败文案 (纯函数)
    │   ├── logic/ProgressivePlayback.kt              # 流式转码 URL/offset 映射/seek 重建决策/进度口径 (纯函数)
    │   ├── logic/PlaybackBufferPolicy.kt             # ExoPlayer 缓冲/回看参数与不变量 (纯 Kotlin, JVM 单测)
    │   ├── logic/UpdateLogic.kt                      # 版本比较/APK 资产选择/镜像 URL 白名单/纯文本更新说明
    │   ├── data/UpdateChecker.kt                     # GitHub Releases 只读检查 + 公益节点兜底 + 可注入 HTTP 客户端
    │   ├── state/LibraryState.kt                     # 媒体库分页/筛选/facets/错误状态
    │   ├── state/DetailState.kt                      # 详情数据 + 乐观进度更新 + /playback
    │   ├── state/UpdateState.kt                      # 更新检查 UI 状态机（单飞/取消恢复/防迟到污染）
    │   ├── player/PlayerController.kt                # ExoPlayer、选源/回退/会话 token、流式转码重建、手势、进度节流、全屏、生命周期
    │   ├── player/KuraPerf.kt                        # 仅 DEBUG 的 KuraPerf logcat 计时（release 关闭，不记敏感信息）
    │   ├── player/AndroidDecodeCapabilities.kt       # MediaCodecList 后台探测 + 缓存 (不阻塞主线程)
    │   └── ui/                                       # Theme / Icons / Components / Settings / UpdateSection / Library / FilterSheet / Detail / PlayerStage
    └── test/java/com/kura/remote/                    # JVM 单元测试（logic/data/state）
```

## 限制 / 未做范围

- **自动模式按设备能力选原画直连、流式转码或 HLS 回退（ADR 0024）**：
  - 设备能解码原文件（容器/视频/profile/位深/尺寸/音频都支持）优先 `/video/:id` 原画；
    需要转码时优先 `/transcode/:id?start=` 的 progressive fMP4 连续流（0.6.72+ 只需 ffmpeg），
    不可用/旧端失败回退 2s HLS（`/hls/:id/...`），再失败回原画；每条路径每会话最多一次。
  - 电脑端没装 ffmpeg 时 `/api/item` 的 `hls=false`/流式不可用并带原因，App 仍尝试原文件（能不能播看设备解码器）。
  - 流式转码无原生 seek：每次拖动/±10/续播都重建 `/transcode?start=target`，不走网页 MSE 的缓冲内瞬时跳转；
    纯重封装 copy、仅音频转码、自适应码率/字幕烧录/转码集群仍不做。
- **播放页 WebView 限定（ADR 0025）与原生降级**：默认播放页用受控 WebView 加载电脑端现有网页 embed 播放器
  （MSE + `/transcode` fMP4，与网页端同引擎），不把 MSE 引擎复制进原生、不新增服务端接口；
  原生 `ProgressiveMediaSource`/`HlsMediaSource`/`/video/:id` 选源与回退（ADR 0016/0017/0023/0024）保留为降级对照；
  `copy` 重封装仍只服务网页，HLS 2s 不删除。
- **无自动更新/应用内安装**：版本更新只在设置页手动触发检查；APK 由系统浏览器/下载器下载并由系统安装器安装，
  不申请安装未知应用权限；不保证 GitHub API 匿名限流或第三方公益节点（gh-proxy.com / ghfast.top）可用性，
  失败时可打开 GitHub Releases 页面兜底。
- **无离线下载、无缓存下载**：每次播放都从电脑端流式读取（依赖电脑端 Kura 开着且同一局域网）；
  HLS 分片由电脑端内存 LRU 缓存（48 段 / 64MB，约 96s）+ 后台预取（最多 2 路、领先 16 段 ≈32s，
  playlist 先预取 8 段 ≈16s，空闲 25s 自动停），App 侧不落盘。
- **无编辑/删除/刮削/收藏切换/进度清理**：只读列表、详情与播放，进度仅通过 `/playback` 写。
- **无 iOS、无推送、无多用户/账号、无公网访问**；`http://` 明文只用于局域网地址（`usesCleartextTraffic=true`）。
- **无独立原生画中画/字幕/音轨切换 UI**；WebView 播放页沿用网页已有控制层，系统 WebView 是否支持页面 PiP 取决于设备，未做额外原生入口。
- 网页端只为 embed 模式增加可选 query 参数与受控桥（ADR 0025），普通浏览器页面行为不变；MSE/copy 引擎仍是现有网页播放器本身。
- 上一页/下一页（剧集连续播放）未做，多文件需在文件列表手动选择。

## 已知未实机验证项

构建环境无连接设备/模拟器（`adb devices` 为空），以下需真机验证：
- **WebView 播放页（ADR 0025）**：真机系统 WebView 自动播放/MSE 首帧与缓冲内跳转手感、横竖屏锁定与沉浸式系统栏、
  系统返回键与页面桥时序、`onPause`/`onStop`/销毁时进度 beacon 落库、旧版电脑端加载普通网页 `#item=` 手动播放、
  页面加载失败/桥超时/错误面板/原生 ExoPlayer 降级切换、外链拦截提示、真实 Wi-Fi/HEVC 10-bit 源；
  本地 headless Chrome 只验证了普通页面无回归、embed 自动播放/参数校验/桥调用/退出保存/转码 `/transcode` 请求，
  不等价真机 WebView 表现。
- `MediaCodecList` 在目标机型上的实际 profile/位深/尺寸声明是否准确（HEVC Main10 等）与选源是否吻合；
- 原画与 HLS 自动切换后的绝对进度/暂停态/倍速/全屏保持（含续播未 READY 即失败、双失败、前后台切换）；
- 顶部质量面板在竖屏/横屏的触控手感与不可用原因展示；
- 实际 ExoPlayer 硬解 HEVC Main10 / MKV / MP4 与 HTTP Range 播放表现；
- 流式转码 `/transcode`（progressive fMP4 + `FragmentedMp4Extractor`）真机起播/首帧/重缓冲、HEVC 10-bit 源、
  拖动/±10 重建会话手感、重建/切源/退出时服务端 ffmpeg 立即被杀与 3 路并发不泄漏、暂停/恢复/倍速/横竖屏与进度落库；
- HLS 2s 回退路径：起播时延、长 GOP 回退全转码的弱机耗时、并发拉段、拖动/续播 seek；
- 120 秒 `DefaultLoadControl` + 2s/4s 门槛 + 30s 回看缓冲下的内存占用、弱网重缓冲、旧 4s 分段服务端兼容与后退手感；
- 电脑端缺 ffmpeg / 文件被移动时 HLS 404/503 的 App 内错误提示与重试；
- 横屏锁定 + 沉浸式系统栏进出、`onStop`/`onStart` 后按原位置恢复；
- 真机手势（横拖 HUD、双击、自动隐藏 3s）与触控手感；
- `POST /playback` 对真实电脑端 Kura 的进度落库与回列表卡片刷新；
- 首次设置页对真实服务端各错误分支（404/非 Kura/断网）的提示文案；
- 版本更新：真实 GitHub Releases API 响应、国内公益节点（gh-proxy.com / ghfast.top）连通性与限速表现、
  真实 Release 上传符合命名约定的 APK 资产后的选择结果、系统浏览器/下载器 + 系统安装器覆盖安装流程、
  设置页更新区在真机横竖屏/大字体下的显示与触控（本次未联网、未实机验证）。
- 流式转码的本地实测只是临时库 + 合成 1080p + headless Chrome 的网页 `/transcode` 基准（见 ADR 0024 实测表；
  Linux Chrome 不原生播放 HLS，HLS 只测服务端 playlist/整段 HTTP 耗时），不含真机/Wi-Fi/真实 HEVC 素材数据。
