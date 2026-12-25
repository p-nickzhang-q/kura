# Kura Android（原生 App；当前发布基线 v0.6.84+688）

面向局域网播放的 Kura 原生安卓客户端：**Kotlin + Jetpack Compose + libVLC（VLC/FFmpeg）原生播放内核**，
UI 对照电脑端内嵌手机网页版（`packages/core/src/lan.ts`）的深色设计，不是 WebView 套壳。
只复用现有服务端接口（`/api/items`、`/api/facets`、`/api/item`、`/image`、`/video/:id`、`/hls/:id/...`、`/playback`、`/api/playback-info`）。
不新增/修改网页代码；服务端 HLS 按需转码见 ADR 0016；播放内核与选源/回退/seek/缓存见
[ADR 0026](../../docs/ADR/0026-安卓播放内核改用libVLC.md)，直连本地磁盘缓存代理与有界预读见
[ADR 0027](../../docs/ADR/0027-安卓直连本地缓存代理与预读.md)；应用内版本更新与第三方公益下载节点见
[ADR 0021](../../docs/ADR/0021-安卓App应用内版本更新.md)。

> **许可**：APK 动态链接 libVLC（`org.videolan.android:libvlc-all:3.7.0`，LGPL-2.1）。
> 组件、许可与源码链接见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；Kura 自身仍为 MIT。
> 依赖版本说明：`3.7.8` 的 AAR 要求 `compileSdk 36`，本项目保持 `compileSdk/target 35`，故用同为稳定版、
> API 一致的 `3.7.0`（内置 libVLC 3.0.23）。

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

./gradlew testDebugUnitTest   # JVM 单元测试（URL 解析/筛选 query/格式化/进度阈值/scrub 目标/libVLC 策略/选源与有界回退/进度与已看/诊断/版本更新等）
./gradlew assembleDebug       # 产出 app/build/outputs/apk/debug/app-debug.apk（debug 签名, 仅开发自用；约 55MB，含 arm64-v8a + armeabi-v7a libVLC 原生库）
./gradlew lintDebug           # Android Lint

# release 签名包（需本机 keystore.properties, 见下节）
./gradlew assembleRelease     # 产出 app/build/outputs/apk/release/app-release.apk

# 安装到已连接设备/模拟器（需打开 USB 调试）
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

### 当前发布包（Android 专用 v0.6.84+688，ADR 0027）

- 长期 release 签名（非 debuggable）正式包，`versionCode=688`、`versionName=0.6.84`；
  包名 `com.kura.remote`，`minSdk 26`、`targetSdk 35`，ABI `arm64-v8a` + `armeabi-v7a`，
  v2/v3 签名验证通过；证书 SHA-256 `12c2ec1088e17df5e0183a215534f613a35c31a797f9ea52506063e22ff4e6a8`
  （与长期 release 证书一致），APK 约 54MB。
- 发布 tag `v0.6.84+688`、资产名 `Kura-0.6.84-android.apk`，可覆盖 0.6.8x（含 0.6.82/0.6.83/0.6.84）安装。
- 这是**安卓专用更新**：`+688` 只用于 Android 更新检查的 versionCode tie-break（versionName 仍为 0.6.84）；
  桌面端/CLI/网页版/Docker 仍为 v0.6.84，不变。`v0.6.84+687`、`v0.6.84+686`、`v0.6.84+685` 是更早的安卓专用包（已被 `+688` 替代 latest）。
- `+688` 统一筛选候选上限：安卓 App 和远程 `/lan` 从 80 调整为 **200**，与管理端一致
  （演员/标签/片商/厂牌/系列/导演各维度按条数倒序取前 200 个；候选计数、筛选逻辑、媒体库筛选不变；
   「搜候选」只在候选内搜索）。修复演员筛选中部分演员在远程/安卓看不到的问题。
  更新检查：`v0.6.84+688` > `687`，已安装 `+686`/`+687`（带 `%2B` 链接兼容）的 App 内检查更新可正常下载覆盖安装；
  0.6.84/684 或更早旧 APK 及 `+685` 的旧校验仍只指到 Releases 页，需手动安装一次（同签名可覆盖）。
- `+687` 新增媒体库筛选（对齐网页 `/lan`：多库下拉栏/全部库、可移除媒体库 chip、标题/计数/空态/切回全部库、
  列表带 `libraryId`、facets 仍全库；旧服务端无 `/api/libraries` 自动隐藏库栏不崩）。
  更新检查：`v0.6.84+687` > `686`，已安装 `+686` 的 App 内检查更新可正常下载覆盖安装；0.6.84/684 或更早旧 APK 及 `+685`
  的旧校验仍只指到 Releases 页，需手动安装一次（同签名可覆盖）。
- `+686` 修复了 GitHub 把 tag 中 `+` 编码成 `%2B` 时下载链接被误拒的问题；旧版 0.6.84/0.6.82/0.6.83 因旧校验不认 `%2B`，
  App 内检查更新仍会提示有新版本但只能打开 Releases 页手动安装一次；安装 `+686` 及之后版本更新链接校验正常。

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
  避免 Compose/libVLC 反射问题）。
- 缺 `keystore.properties` 时 `assembleRelease` 仍可执行，产出**未签名**包（`app-release-unsigned.apk`，debug/单测不受影响）；
  若 properties 存在但 keystore 本体缺失，只有 release 任务会报清晰错误。
- 校验产物：

  ```bash
  $ANDROID_HOME/build-tools/35.0.0/apksigner verify --verbose --print-certs app/build/outputs/apk/release/app-release.apk
  $ANDROID_HOME/build-tools/35.0.0/aapt2 dump badging app/build/outputs/apk/release/app-release.apk | head -3
  $ANDROID_HOME/build-tools/35.0.0/zipalign -c -v 4 app/build/outputs/apk/release/app-release.apk
  ```

- `versionCode` 随版本递增（当前 `688`，对应 `versionName 0.6.84` / 安卓专用 tag `v0.6.84+688`）；以后每次发布必须先递增 `versionCode` 才能覆盖安装。

APK 信息：包名 `com.kura.remote`，应用名 `Kura`，`minSdk 26`，`compileSdk/targetSdk 35`，
启动 Activity `com.kura.remote.MainActivity`，无 ActionBar、深色主题、edge-to-edge，
Manifest 声明 `INTERNET` 与 `usesCleartextTraffic="true"`（局域网 HTTP）；
ABI `arm64-v8a` + `armeabi-v7a`（libVLC 原生库压缩打包，debug APK 约 55MB，见 ADR 0026）。


### 播放交互与续播（阶段 3）

- 时间轴拖动：按下/移动只预览目标，松手才真实定位一次；取消手势不定位；保留点击跳转、画面横拖、
  暂停状态与原倍速，预览目标不写入播放进度。
- 连续 ±10 秒：libVLC 不暴露前方缓冲区间，一律 200ms 短暂合并连续意图，按预览目标累加并钳制，
  只提交一次最终定位（快速/关键帧 seek）；暂停/切源/回退/重试/退出与生命周期会取消或落定
  待提交目标，避免旧定时器影响新片或误写进度。
- HLS 续播/非零位置：playlist 请求可选携带 `?start=<秒>`，服务端按实际分段计划从覆盖目标的段开始
  预取（不先预取片头、不额外起进程），完整 VOD 时间轴与绝对 PTS 不变；无提示旧客户端与旧服务端兼容。

## 设置页版本更新（App 内更新）

设置页底部新增「版本更新」区（页面可滚动，不遮挡服务器地址/token 输入与连接按钮）：

- 显示当前版本 `v<BuildConfig.VERSION_NAME>（versionCode <BuildConfig.VERSION_CODE>）`（随 `app/build.gradle.kts` 自动更新）。
  点「检查更新」手动只读查询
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
  GitHub API 会把 tag 里的 `+` 编码成 `%2B`（如 `v0.6.84%2B686`）：校验时仅兼容 `%2B`/`%2b` 并解码为 `+`，
  其它任何百分号编码（`%2f`/`%3A`/`%252B`/编码 query 等）仍然一律拒绝。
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
- 媒体库筛选（与网页 `/lan` 同口径）：多库时在顶栏下、快捷 chips 上方显示「媒体库」选择栏
  （全部库 / 各库下拉；0/1 个库隐藏）。进入/刷新/重连时请求 `/api/libraries`（兼容数组或 `{libraries}`，
  正整数 id 去重、空名回退 `库 <id>`）；失败或旧端 404 时隐藏库栏、不阻断影片列表。切换库保留搜索词与其它筛选，
  归零第一页并滚顶；列表请求为 `/api/items?...&q=...&libraryId=<id>&...`（`libraryId` 在 `q` 后、其它筛选前）。
  facets 仍查全库 `/api/facets?limit=200`（不按媒体库过滤，同网页），筛选抽屉仍只编辑其它筛选。
  刷新后当前选中的库已不存在时自动归零为「全部库」并重载。
- 横向快捷 chips：全部 / 收藏 / 破解 / 缺封面 / 类型（有码、无码、FC2、国产、素人、欧美、动漫、UGC（本地）、影视）。
  计数来自 `/api/facets`，0 条的类型按网页逻辑隐藏（已选中的仍显示以便取消）；「全部」仅在没有其它筛选且未选媒体库时高亮，
  点「全部」/「清空筛选」同时清空媒体库选择。
- 标题行（全部影片 / 选中媒体库名 / 收藏 / 破解版 / 缺封面 / 类型 / 状态 / 单标签…）+ 共 N 部（服务端筛选后 total）；
  其它筛选/收藏优先覆盖库名。已选条件 chips 在搜索 chip 后显示可移除的「媒体库: <库名>」（只清库、保留其它条件），
  其余 chips 可单个移除或清空筛选。
- 空态：仅选媒体库且无搜索/其它筛选时提示「当前媒体库里还没有影片，可以切换到「全部库」。」，
  提供「切回全部库」（只清媒体库并重载）与「清空筛选」；其它筛选为空沿用「没有符合条件的影片 / 试试移除筛选或换个关键词。」
  与「清空筛选」；未筛选空库沿用「库里还没有影片…」。
- 2 列海报网格：封面 `/image?key=...&kind=cover&token=...`（Coil），加载失败/无封面时保留深色渐变 + 序号占位；
  2:3 圆角 14dp；左上类型胶囊 + 右上年轻；底部渐变 + 编号/标题；破解条目标题上方暖色「破解」胶囊；
  已看绿色「已看」徽标；有 resume 时海报底部显示细进度条；卡片下方标题 + `年份 · 片商`。
- 分页每页 24 条：底部「加载更多」按钮，滚到底自动加载；显示「已显示 X / 共 N 部」；
  加载中骨架屏、空库/空筛选提示、断网可重试错误条。
- 返回列表保留筛选/搜索/已加载分页/滚动位置；详情里保存进度后本地同步当前卡片（已看/续播条）。

### 筛选抽屉（暗色 ModalBottomSheet）

- 快捷：收藏 / 破解 / 缺封面；状态：全部 / 未刮削 / 已刮削 / 抓取失败；
  类型：全部 + 有码/无码/FC2/国产/素人/欧美/动漫/UGC（本地）+ 影视（`type=__untyped__`），带计数。
- 筛选候选上限 200（与管理端一致）：片商/厂牌/系列/导演/标签/演员各维度按条数倒序取前 200 个；
  「搜候选」输入框只在候选内实时过滤片商/厂牌/系列/导演/标签/演员候选。
- 片商/厂牌/系列/导演单选带条数；标签多选 AND（`tags=a&tags=b`）；演员多选 OR（`actors=x&actors=y`），多选上限 30。
- 底部固定「清空全部」「完成」；点「完成」应用并重新加载列表，chips 同步。

### 详情 / 播放

- 顶部返回按钮 + 编号 crumb；视频区 16:9 全宽（横屏全屏时铺满屏幕）。
- 播放内核与播放源（ADR 0026，取代 ADR 0025 WebView 与 ADR 0024 安卓 progressive）：
  - **内核**：`LibVLC` + `MediaPlayer` + `Media` + `VLCVideoLayout`（单 SurfaceView，主线程事件映射到 Compose 状态）。
    已移除 Media3/ExoPlayer/`PlayerView` 与 progressive fMP4 客户端代码（单播放引擎）；WebView 播放页已回退。
  - **路径语义**：`原画直连`（`/video/:id`，HTTP Range 原文件，libVLC 解复用/解码 HEVC Main10/MKV/RMVB 等）、
    `HLS 分段转码`（`/hls/:id/index.m3u8`，服务端 2 秒 H.264/AAC 分段，兼容转码/自动回退/旧端兼容）。
  - **自动模式（默认）**：**原画直连优先**（对齐 VidHub 路线）；libVLC 直接解复用/解码，
    硬件解码 `Media.setHWDecoderEnabled(true, false)`（MediaCodec 优先，失败自动回退软件）。
    原画解码/解析/HTTP 失败时**有界回退**兼容转码 HLS（若电脑端可用/旧端可尝试），每条路径每会话最多一次，
    失败回原画后不再回切；网络/未知错误不切源。旧端/无 ffmpeg 时自动模式仍可播原文件。
  - **手动质量**：顶部质量胶囊（实际路径，如「自动 · 原画直连」「自动 · HLS 分段转码」「HLS 分段转码」）
    点开可选「自动（推荐）/ 原画直连 / 兼容转码」；强制原画不自动切换；强制兼容转码走 HLS 2s 分段，
    不可用时禁用并显示原因（缺 ffmpeg/ffprobe、文件缺失、旧端探测 404 等），不擅自切原画。
  - **旧端兼容**：`/api/capabilities` 的 `ffmpeg`/`ffprobe`/`transcode`/`hls` 决定 HLS 可用性；
    旧端字段缺失按 0.6.75/.76 兼容尝试（`LegacyUnknown`）并在详情后台做一次有界 HEAD 探测缓存
    （404/503/400 写入 `HlsAvailabilityCache`）；`/api/item` 没有 `hls/media` 字段时仍按旧字段判断。
  - **失败分类与文案**：libVLC `EncounteredError` 不带 HTTP 状态码，失败后做一次有界 HTTP 探测
    （HEAD，405 时退回 GET `Range: bytes=0-0`；连接/读取各 2.5s，不读正文、不记录 URL/token）：
    连不上→网络错误（不切源）；2xx→解码/解析错误（自动可回退）；≥400→HTTP 404/503/400 等；
    文案区分原文件/HLS、404/503/400、解码/解析，不泄露 URL/token/路径；双失败合并显示。
  - **seek 与缓存（纯 Kotlin `VlcPlaybackPolicy` / `VlcCachePolicy`，JVM 单测锁定，ADR 0027）**：
    - **直连本地磁盘缓存代理**：`/video/:id` 原画直连不再让 libVLC 直接访问局域网服务，而是走本机
      `http://127.0.0.1:<随机端口>/v/<随机能力路径>/video.<扩展名>` 回环代理（`VlcCacheProxy` + `DiskChunkCache`）：
      只绑回环/只服务当前绑定文件、不跟随重定向、token 只在内存里拼上游请求（不出现在本地 URL、日志、缓存键、
      meta 或磁盘文件名）；代理先有界探测上游 HEAD（405/501 时退回 GET `Range: bytes=0-0`）取
      size/ETag/Last-Modified/Content-Type，按 ETag/Last-Modified/fileId/size/配置失效旧缓存。
    - **有界磁盘缓存与预读**：`cacheDir/vlc-cache/` 下 1MB 分块、全局上限 512MB（LRU + 区间淘汰）；
      围绕播放点按字节码率预读前方 90 秒（封顶 128MB/缓存上限）+ 保留 30 秒回看；seek 到已缓存窗口由本地
      磁盘立即响应，窗口外 seek 更新窗口并从目标回源；预读在后台线程按批（≤8MB）进行，同一块并发请求合并、
      seek/关闭时取消在飞预读/连接；VLC 的 HEAD/小 Range/尾部 moov 探测不会移动窗口（窗口只由控制器
      回报的位置/seek 目标驱动）。
    - **本地代理 HTTP**：支持 HEAD/GET、单区间 Range（前缀/后缀/开区间/尾字节）、200/206/Content-Range/
      Accept-Ranges/416/404/405、If-Range 不匹配返回完整 200；完整流按块流式写出、不整片进内存；
      上游 404/503 透传，网络/校验失败返回 502，已发头后失败直接关闭连接且不落半成品块。
    - **VLC 网络缓存降低**：直连走本地代理用 **2 秒**（1.5–3s 区间，避免每次 seek 重新等 15s 缓存）；
      HLS 兼容转码仍走网络单独用 **4 秒**（3–5s 区间）；文件缓存 1.5s、直播按路径取 2s/4s；
      `:network-caching=`/`:file-caching=` 在 `setHWDecoderEnabled` 前加入，避免被 libvlcjni 默认 1500ms 覆盖。
      代理启动失败（如 socket 绑定失败）回退为原直连上游 URL（仍可播放）。
    - **快速/关键帧 seek**：`MediaPlayer.setTime(ms, fast=true)` + `:input-fast-seek`；落点可能略早于目标
      （受 GOP 与 HLS 2s 分段限制），位置/进度/已看一律以 libVLC 实际回报的 `TimeChanged`/`setTime` 返回值为准，
      不伪造目标时间；时间轴/进度/±10/拖动预览语义保持原口径。媒体未就绪时 seek 记为 pending，就绪后应用一次。
    - libVLC 不提供前方缓冲秒数：时间轴不画伪造缓冲条；诊断面板新增诚实缓存策略/范围/命中回源（本地代理
      连续已缓存前方字节数、按平均码率换算秒数；时长未知/未就绪/代理不可用时明确显示未知或不适用）；
      连续 ±10s 一律 200ms 合并后提交一次 fast seek。
    - **生命周期**：代理随播放尝试启动，切文件/切源/重试/失败回退/`onStop`/销毁时关闭（断开在飞上游、
      关闭监听与连接 socket、停止线程池、清理临时块）；磁盘缓存保留在应用私有缓存目录按 LRU/容量上限复用。
    - **HLS 不上本地代理**：服务端已有 2s 分片 + LRU 缓存/预取，本次不重写 playlist/分段缓存；
      真实 QSV 慢等由服务端另修，本次未改 `packages/core`。
  - **进度/已看/续播（ADR 0014 同口径）**：`POST /playback?token=` JSON `{fileId, positionSec, durationSec, finished}`；
    约每 5s（位置变化 ≥2s 才发）、暂停、seek 后 400ms 去抖、播完、离开详情、`onStop` 时保存；失败/超时/404 静默；
    已看 = 显式 `finished=true` 或 ≥95%；续播 `5s ≤ pos < duration-10s`；从头重播已看文件在可播放后立刻写
    `position=0, finished=false`；未 READY 不写 0/不写虚假进度。
  - **诊断与测试计时**：播放信息面板显示实际路径、`libVLC <version>`、源/输出编码、服务端编码器（只认会话实际返回）、
    客户端视频轨（libVLC `getCurrentVideoTrack()` 的 codec+分辨率）、解码策略（诚实说明 MediaCodec 优先/软件回退、
    实际解码器 libVLC 不公开）、网络缓存（直连 2 秒 / HLS 4 秒）、缓存策略、缓存范围（前方连续已缓存 X 秒/字节；
    时长未知/未就绪诚实显示未知）、缓存命中/回源（本地命中/回源/预读字节，回源请求次数）、缓冲（未知）、
    掉帧（`getStats().lostPictures`，无统计显示未知）、重缓冲次数、服务端转码速度；不显示 URL/token/本地路径，
    不伪造 ExoPlayer 字段。
    `KuraPerf`（`BuildConfig.DEBUG` 才启用，release 永远关闭）向 logcat 打 `VLC_LIB_MISSING/VLC_CPU/VLC_INIT_TRY/
    VLC_INIT/VLC_INIT_ERROR/VLC_PLAYER_INIT_ERROR/VLC_ATTACH_ERROR/VLC_MEDIA_ERROR/PLAY_FILE/ATTEMPT_START/
    STATE/PLAYING/PAUSED/STOPPED/ENDED/BUFFERING/FIRST_TIME/FIRST_VOUT/LENGTH/SEEKABLE/SEEK_REQUEST/SEEK_APPLY/
    SEEK_FIRST_FRAME/ERROR/FALLBACK` 计时事件，以及缓存事件 `CACHE_PROXY_START/CACHE_PROXY_READY/
    CACHE_PROXY_ERROR/CACHE_PROXY_FALLBACK/CACHE_PROXY_STOP/CACHE_REQUEST/CACHE_UPSTREAM/CACHE_WINDOW/
    CACHE_INVALIDATE`（路径枚举/绝对秒/毫秒/策略/字节数/状态码/异常类名；`SEEK_FIRST_FRAME` 为 seek 后首个
    `Playing`/`TimeChanged` 回报耗时，不等同屏幕渲染首帧），初始化异常只记 class+脱敏 message+cause，
    不记录 token、URL、文件路径或媒体元数据。
  - **音频焦点与生命周期**：libVLC 不自带 Android 音频焦点处理，控制器播放时申请 `AUDIOFOCUS_GAIN`
    （`USAGE_MEDIA`/`CONTENT_TYPE_MOVIE`），暂停/结束/释放/最终错误时放弃，`LOSS_TRANSIENT` 暂停并在 `GAIN` 恢复；
    `onStop`/销毁保存进度并释放 `MediaPlayer`/`Media`/`LibVLC` 与解绑 `VLCVideoLayout`，`onStart` 按原路径/原位置/
    原播放意图重建；切文件/切源/重试复用同一 `MediaPlayer` 并释放旧 `Media`，避免泄漏。
  - **原画直连文件**：播放器直连走本地回环缓存代理（上游仍是 `<base>/video/<fileId>?token=...` 原文件 Range 流）；
    「复制直链」「外部打开」永远给 `/video/:id` 原文件；UA `KuraAndroid`。
- 自绘控制层（`VLCVideoLayout` 仅渲染画面，控件全部 Compose 自绘）：
  - 顶部胶囊：状态（正在播放 / 已暂停 / 缓冲中）+ 绿点 + 右侧播放源胶囊（显示实际路径，可点开手动质量选择）；
    缓冲中居中提示；
    播放出错显示基于实际原因的错误（解码不支持/容器/profile/分辨率、HLS 404 与 503 区分、网络错误、双失败合并），
    并提供「重试」「外部打开」（`Intent.ACTION_VIEW` 交给 VLC/MX 等，直链始终是原文件 `/video/:id`）。
  - 底部：时间轴（已播主色 + knob，点击/拖动定位；libVLC 不提供前方缓冲秒数，不画伪造缓冲条）、播放/暂停、后退 10 秒、前进 10 秒、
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
  - 手动标记已看/未看：详情页条目级按钮（单/多文件 `标记已看/未看`、`全部标记已看/未看`）与每个文件行按钮，
    逐文件独立 `POST /playback`（已看 `position=duration, finished=true`，未看 `0/false`；时长优先 `file.durationSec`、
    其次已有进度、未知回退 1s 且只显示「已看」）；若标记的是当前播放文件，会同步播放器节流基线并保护手动「已看」
    不被本次会话后续旧 `finished=false` 保存覆盖（不打断播放/不 seek）；手动「未看」后正常保存，继续播放达到
    95%/播完仍会自动标记已看（自动 `finished=true` 保存通过后清除本次手动覆盖）。
  - `onStop`/销毁时保存进度并释放 `MediaPlayer`/`Media`/`LibVLC`；`onStart` 在刚释放过时按原位置重建。
- 详情内容（视频下方竖向滚动）：破解胶囊 + 类型/年份/时长 eyebrow、标题、编号 · 片商、简介；
  主按钮「继续播放 mm:ss / 从头播放 / 重新播放」+ 次按钮「从头播放」+「复制直链给 VLC / MX」；
  元信息 2 列（片商/厂牌/系列/导演/演员/标签/发行日期/时长/原名，有值才显示）；
  文件列表（文件名、扩展名、大小、S/E、直连/设备解码信息、每文件进度「看到 mm:ss / % · 共 mm:ss」或「已看 · 共 mm:ss」、
  播放/继续/重新播放、标记已看/标记未看、复制直链）；多文件各自保存进度，切换文件先保存前一个并重置播放器。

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
    │   ├── data/Models.kt                            # 纯数据模型（无 Android 依赖）
    │   ├── data/Api.kt                               # HttpURLConnection 客户端 + org.json 解析 + 错误分类
    │   ├── data/SettingsStore.kt                     # SharedPreferences 私有存储
    │   ├── logic/ServerConfig.kt                     # 地址/token 解析、authUrl
    │   ├── logic/Filters.kt                          # 筛选状态 / query 构建 / 类型可见性
    │   ├── logic/Format.kt                           # 时间/大小/编号/进度文案格式化
    │   ├── logic/PlaybackLogic.kt                    # 进度阈值/续播聚合/scrub 目标/拖动判定
    │   ├── logic/PlaybackSource.kt                   # 选源/有界回退/HLS 可用性/质量选项/失败文案 (纯函数)
    │   ├── logic/VlcPlaybackPolicy.kt                # libVLC 缓存/快 seek/硬解策略/seek 毫秒钳制 (纯 Kotlin, JVM 单测)
    │   ├── logic/VlcCachePolicy.kt                   # 直连本地缓存代理策略/Range/窗口/缓存键/诊断文案 (纯 Kotlin, JVM 单测)
    │   ├── logic/UpdateLogic.kt                      # 版本比较/APK 资产选择/镜像 URL 白名单/纯文本更新说明
    │   ├── data/UpdateChecker.kt                     # GitHub Releases 只读检查 + 公益节点兜底 + 可注入 HTTP 客户端
    │   ├── state/LibraryState.kt                     # 媒体库分页/筛选/facets/错误状态
    │   ├── state/DetailState.kt                      # 详情数据 + 乐观进度更新 + /playback
    │   ├── state/UpdateState.kt                      # 更新检查 UI 状态机（单飞/取消恢复/防迟到污染）
    │   ├── player/PlayerController.kt                # libVLC(LibVLC/MediaPlayer/VLCVideoLayout)、选源/回退/会话 token、手势、进度节流、音频焦点、全屏、生命周期
    │   ├── player/KuraPerf.kt                        # 仅 DEBUG 的 KuraPerf logcat 计时（release 关闭，不记敏感信息）
    │   ├── player/cache/DiskChunkCache.kt            # 有界磁盘分块缓存（原子写/读 pin/LRU/区间/全局容量淘汰/validator 失效）
    │   ├── player/cache/VlcCacheProxy.kt             # 127.0.0.1 随机端口/随机能力路径回环 HTTP 缓存代理（Range/HEAD/预读/并发合并/取消）
    │   └── ui/                                       # Theme / Icons / Components / Settings / UpdateSection / Library / FilterSheet / Detail / PlayerStage
    ├── THIRD-PARTY-NOTICES.md                        # libVLC LGPL-2.1 与第三方许可说明 (不改变 Kura MIT)
    └── test/java/com/kura/remote/                    # JVM 单元测试（logic/data/state/player/cache）
```

## 限制 / 未做范围

- **播放内核/选源（ADR 0026 / ADR 0027）**：
  - 自动模式**原画直连优先**（`/video/:id`，libVLC 解复用/解码 HEVC Main10/MKV 等，硬件优先、失败自动回退软件）；
    直连经过本机回环磁盘缓存代理（ADR 0027），原画解码/解析/HTTP 失败时**有界回退** HLS 2s 分段（`/hls/:id/...`），
    每条路径每会话最多一次；手动可选原画直连/兼容转码（HLS）；旧端/无 ffmpeg 仍可尝试原文件。
  - **libVLC 依赖与体积**：`org.videolan.android:libvlc-all:3.7.0`（LGPL-2.1，动态链接，见
    [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)）；ABI 仅 `arm64-v8a` + `armeabi-v7a`（排除 x86/x86_64），
    原生库压缩打包，debug APK 约 55MB（此前无 libVLC 的包体小得多；如需更小可只保留 arm64-v8a 或按 ABI 拆包）。
  - **不引入 WebView/MSE，不使用 `/transcode` progressive fMP4 / Media3**：网页 `/transcode`/MSE/copy 仍只服务网页；
    Android 侧不再有 progressive 重建流逻辑，`/hls` 2s 保留为兼容转码/自动回退/旧端兼容；不做自适应码率/字幕烧录/转码集群。
  - **已知信息边界**：libVLC Java API 不公开实际解码器（硬解/软解）与前方缓冲秒数，诊断面板如实显示未知/策略；
    快速/关键帧 seek 落点受 GOP 与 HLS 2s 分段限制；未在 x86 模拟器验证。
  - **本地缓存代理边界（ADR 0027）**：只服务直连当前绑定文件、只绑 `127.0.0.1` 随机端口/随机能力路径；
    缓存键与日志不含 token；磁盘上限默认 512MB（`cacheDir/vlc-cache`，系统清理缓存即释放）；
    预读 90s/回看 30s、窗口封顶 128MB，时长未知时前方按窗口上限；上游依赖 `/video/:id` Range 与
    ETag/Last-Modified；HLS 兼容转码不走本地代理；代理启动失败回退原直连 URL。
- **无自动更新/应用内安装**：版本更新只在设置页手动触发检查；APK 由系统浏览器/下载器下载并由系统安装器安装，
  不申请安装未知应用权限；不保证 GitHub API 匿名限流或第三方公益节点（gh-proxy.com / ghfast.top）可用性，
  失败时可打开 GitHub Releases 页面兜底。
- **无离线下载、无缓存下载**：每次播放都要电脑端 Kura 开着且与手机在同一局域网；
  直连播放会在 `cacheDir/vlc-cache` 落**有界播放预读缓存**（默认 512MB 上限、LRU/窗口淘汰，不是离线下载，
  删缓存/退出后不保证保留）；HLS 分片仍由电脑端内存 LRU 缓存（48 段 / 64MB，约 96s）+ 后台预取
  （最多 2 路、领先 16 段 ≈32s，playlist 先预取 8 段 ≈16s，空闲 25s 自动停），App 侧不落盘。
- **无编辑/删除/刮削/收藏切换/进度清理**：只读列表、详情与播放，进度仅通过 `/playback` 写。
- **无 iOS、无推送、无多用户/账号、无公网访问**；`http://` 明文只用于局域网地址（`usesCleartextTraffic=true`）。
- **无画中画/字幕/音轨切换 UI**（网页版的 PiP 属浏览器 API，原生 v1 未做）。
- 未写网页端改动；网页的 MSE 转码/重封装（ADR 0013/0015）在 App 内不使用。
- 上一页/下一页（剧集连续播放）未做，多文件需在文件列表手动选择。

## 已知未实机验证项

构建环境无连接设备/模拟器（`adb devices` 为空），以下需真机验证：
- 原画与 HLS 自动切换后的绝对进度/暂停态/倍速/全屏保持（含续播未 READY 即失败、双失败、前后台切换）；
- 顶部质量面板在竖屏/横屏的触控手感与不可用原因展示；
- 0.6.82 正式包（长期 release 签名；ADR 0027）真机待验证：原画直连走本地回环缓存代理后
  04:25→05:30 seek 是否从约 4.4s 明显下降、起播是否仍约 1.2s、`KuraPerf` 的 `CACHE_REQUEST`/`CACHE_UPSTREAM`/
  `CACHE_WINDOW`/`SEEK_FIRST_FRAME`、弱网/预读带宽/磁盘写入、HEVC Main10/MKV/RMVB 直连、硬解/软件回退、
  代理启动失败回退原直连、切源/`onStop`/`onStart` 代理释放与缓存复用；
- libVLC 初始化修复（选项列表改为可变列表，见 ADR 0026）已包含在 0.6.82：
  libVLC 原画直连 HEVC Main10 / MKV / MP4 起播、硬解是否生效或回退软件、快速/关键帧 seek 手感与落点精度、
  长时间播放稳定性；
- 本地缓存代理 JVM 单测覆盖：Range/HEAD/206/416/404/405/错误关闭、命中不回源、预读窗口/seek 窗口移动与
  旧预读取消、并发同区间合并、LRU/全局容量、校验失效、尾字节/完整流、关闭清理、token 不泄露；
  仍未在真机验证 libVLC 3.0.23 实际 HTTP 请求序列与磁盘缓存命中率；
- `VLCVideoLayout` 在 Compose 全屏/横竖屏切换/详情返回时的挂接与解绑（黑屏/双 surface/内存泄漏）；
- libVLC HLS 2s 回退路径：起播时延、长 GOP 回退全转码的弱机耗时、拖动/续播 seek、旧端/旧 4s 分段服务端兼容；
- 音频焦点（来电/其它 App 播放）、`onStop`/`onStart` 释放重建、`POST /playback` 绝对进度落库；
- 失败后 HTTP 探测分类（404/503/400/解码/网络）与双失败合并文案；
- 电脑端缺 ffmpeg / 文件被移动时 HLS 404/503 的 App 内错误提示与重试；
- 横屏锁定 + 沉浸式系统栏进出、`onStop`/`onStart` 后按原位置恢复；
- 真机手势（横拖 HUD、双击、自动隐藏 3s）与触控手感；
- `POST /playback` 对真实电脑端 Kura 的进度落库与回列表卡片刷新；
- 首次设置页对真实服务端各错误分支（404/非 Kura/断网）的提示文案；
- 版本更新：真实 GitHub Releases API 响应、国内公益节点（gh-proxy.com / ghfast.top）连通性与限速表现、
  真实 Release 上传符合命名约定的 APK 资产后的选择结果、系统浏览器/下载器 + 系统安装器覆盖安装流程、
  设置页更新区在真机横竖屏/大字体下的显示与触控（本次未联网、未实机验证）。
- 本仓库没有真机/模拟器：libVLC 运行时行为（解码/seek/硬解/音频焦点/视图挂接/生命周期）只通过编译、
  JVM 纯逻辑单测与测试 APK 准备验证，未实机播放；VidHub 公开资料只用于方向判断，未做对等基准；
  ADR 0024 的本地网页 `/transcode` 基准仍只服务网页端，不代表安卓 libVLC 性能。
