# ADR 0024 — 安卓原生流式转码（progressive fMP4）与有界回退

- 状态: 已接受
- 日期: 2026-12-22
- 前情: [ADR 0012](0012-手机局域网播放.md)（局域网播放）、[ADR 0013](0013-浏览器按需转码.md)（浏览器 fMP4 + MSE）、
  [ADR 0014](0014-局域网播放进度.md)（进度）、[ADR 0015](0015-直连H264重封装缓冲.md)（浏览器 copy）、
  [ADR 0016](0016-安卓App_HLS按需转码.md)（安卓 HLS）、[ADR 0017](0017-播放源智能选择与自动回退.md)（安卓选源/回退/手动质量）、
  [ADR 0018](0018-连续HLS与跨段音画同步.md)（连续 HLS）、[ADR 0019](0019-拖动连续快进与网页起播.md)（拖动/±10 合并/续播提示）、
  [ADR 0020](0020-可选硬件转码与播放诊断.md)（硬编/诊断）、[ADR 0023](0023-安卓HLS分段缩短与缓冲回看.md)（HLS 2s + 缓冲回看）

## 背景

v0.6.80 双端真机试用后，用户反馈**网页跳转更流畅**。代码与实测对比：

1. 网页对需要转码的文件走 `/transcode/:id?start=<秒>`：服务端 `ffmpeg` 输出 `frag_keyframe` 分片 fMP4，
   `streamFfmpegResponse` 边转边 pipe；浏览器用 MSE 追加，首块数据到达即可解码，缓冲内跳转直接改
   `currentTime`（ADR 0013/0015/0019）。
2. 安卓走 `/hls/:id/...` 的 2 秒 MPEG-TS 分段（ADR 0023 已从 4s 缩到 2s）：
   - 服务端按段切分，播放器/SDK 必须等**整段 TS 生成完成**才拿到第一个可播放分片；
   - 原生 ExoPlayer 没有浏览器 MSE；`HlsMediaSource` 的 seek 也要等目标段生成/切换；
   - 安卓手动「兼容转码」实测比原画直连快，但体验仍不如网页的连续流。
3. 网页有 `mode=copy`（H.264 直连只重封装）但安卓原画直连 `/video/:id` 已是原生 Range 流；
   本次重点是**需要服务端转码的文件**（手动兼容转码、自动模式里 `!directPlay && transcode`，如 SNOS-503 HEVC 10-bit）。

目标：**不改 WebView、不引入 MSE**，用 Media3 原生 `ProgressiveMediaSource` 读取 `/transcode` 的渐进 fMP4 流，
按网页同样的会话/offset/seek 语义实现，并保留所有旧端与回退路径。

## 先验证 Media3 1.4.1 对不可 seek 的 fragmented MP4 的支持

读本地 AAR（`androidx.media3:*:1.4.1`）字节码确认：

- **`FragmentedMp4Extractor`**：ffmpeg `frag_keyframe+empty_moov+default_base_moof` 输出没有 `sidx`/`mehd`，
  `mvhd`/`tkhd` duration 为 0；`AtomParsers.parseTkhd` 把 duration=0 规范成 `TIME_UNSET`（不是 0），
  因此 extractor 在首个 `moof`/`mdat` 前输出 `SeekMap.Unseekable(durationUs=TIME_UNSET, ...)`（`isSeekable()=false`）。
- **`ProgressiveMediaPeriod`**：
  - `setSeekMap` 在 `durationUs == TIME_UNSET` 且无 Content-Length 时把源视为 live（本服务端是 chunked 流），
    暂停/继续/倍速不重建 HTTP；流读到 EOF 时 `onLoadCompleted` 用最后已排队样本时间 + 10ms 上报时长并触发正常结束；
  - `seekToUs(positionUs)` 开头就是 `oldPositionUs = seekMap.isSeekable() ? positionUs : 0`：**对不可 seek 的
    progressive fMP4，任何原生 `player.seekTo` 都会把位置强制拉回 0 并重新请求同一 URL**，
    无法跳到目标绝对秒，也不能安全地做缓冲内原生 seek；
  - 因此客户端必须自己重建 `/transcode?start=<target>` 会话，并自己维护绝对时间轴（不用 `player.seekTo`）。
- `ProgressiveMediaSource.Factory(DataSource.Factory, ExtractorsFactory)` 可显式挂 `FragmentedMp4Extractor`
  （`newFactory(SubtitleParser.Factory.UNSUPPORTED)` 避免依赖已弃用构造器）；`DefaultHttpDataSource` 的
  `TransferListener` 可拿到首字节/字节数（用于 debug 计时），`AnalyticsListener` 可拿到
  `STATE_*`、首帧、解码器初始化与 load 字节/耗时。
- 结论：**可行**，采用原生 progressive fMP4；唯一语义差异是原生无 MSE 缓冲内瞬时 seek，
  每次有效跳转重建流（服务端 `-ss` 在 `-i` 前，CPU 只从目标后开始转，首个 fragment 很快）。

## 决策

### 1. 新播放路径 `SourcePath.PROGRESSIVE`（流式转码）

- 路径：`/transcode/:fileId?start=<绝对秒>`（可选 `session=<随机只读诊断键>`，`authUrl` 追加 token）。
- 播放器：`ProgressiveMediaSource.Factory(httpFactory, FragmentedMp4Extractor.newFactory(UNSUPPORTED))`；
  `start` 总是以 3 位小数携带（0 写 `0.000`）；`p.setMediaSource(source, 0L)`（播放器时间轴从 0 开始）。
- **PRIMARY 场景**：手动「兼容转码」（`PlaybackPreference.TRANSCODE`）与自动模式判断需要转码的文件
  （设备解码能力不支持，或旧端 `!directPlay && transcode`）优先走 `PROGRESSIVE`。
- **不改变**：原画直连手动项（强制 `/video/:id` 与外部播放器直链）、旧端无 ffmpeg 直连兜底、
  UpdateSection/mirrors/端口修复、`/hls` 路由与 HLS 2s 分段、网页 `/transcode`/MSE/copy。
- **copy 模式不接入安卓**：`mode=copy` 的响应偏移依赖 `X-Kura-Stream-Offset` 与关键帧扫描；
  安卓直连 H.264 原文件本来就有原生 Range/硬件解码，本次不引入 copy，避免额外复杂度与画质/回退面。
- 不删 `/hls`：HLS 2s 保留为自动/手动回退与内部路径，旧 App 不受影响。

### 2. 流式会话、offset 映射、seek 重建与进度语义

- **绝对偏移**：本次 `/transcode?start=target` 输出的时间轴从 ~0 开始，客户端记 `streamOffsetSec = target`
  （服务端 `clampTranscodeStart` 会把 start 钳到 `[0, duration-0.5]`，客户端请求先按 `duration-0.1` 规范成
  毫秒精度，保证 offset 与请求一致）。绝对位置 = `streamOffsetSec + player.currentPosition`；
  进度、UI、缓冲前沿、失败/切源位置都使用绝对秒。时长用 `activeFile.durationSec`（或启动时保留的真实时长），
  **不使用** progressive live 流的 `player.duration`（它只是相对流长度/未结束为 TIME_UNSET）。
- **seek 一律重建**：针对 progressive fMP4 无原生 seek，时间轴拖动/点击/画面横拖松手、±10 秒、
  播放结束后重播/定位、续播定位都在目标绝对秒重建同一路径的 `/transcode?start=<target>`；
  播放中拖动只更新预览不重建；连续 ±10 秒在缓冲外（流式路径一律按缓冲外）200ms 合并，只提交最终目标；
  目标与当前位置相差 ≤0.05s 时视为同点不重建（避免点在同处白起一次转码）。
- **重建保留**：播放/暂停意图（`autoPlay`）、倍速（`rate`）、横竖屏/全屏状态、原路径与尝试记录；
  暂停/恢复/倍速切换本身不重建 HTTP（ExoPlayer 本地暂停/调 `setPlaybackSpeed`）。
- **取消旧流**：重建/切源/切文件/退出/生命周期/失败回退时 `stop() + clearMediaItems() + setMediaSource`，
  旧的 HTTP 连接由 Media3 关闭，服务端 `streamFfmpegResponse` 的 `close/aborted` 立即 `SIGKILL` ffmpeg 并释放名额；
  服务端并发上限仍是 3，客户端一次只保持一个流会话，不泄漏名额。
- **进度/已看（ADR 0014 同口径）**：
  - 绝对位置在 READY 后 = `offset + 相对位置`；缓冲前沿也映射成绝对秒（诊断面板不显示相对 offset）；
  - 重建/续播/切换/暂停/退出/生命周期在尚未 READY 时保留**最后已知绝对位置**（请求起点/seek 目标），
    绝不写 0 或把相对 offset 当绝对进度；`saveCurrentProgress/flushProgress/scheduleSeekSave` 对
    progressive 允许在 `positionSec > 0` 时保存最后已知绝对位置；失败不写虚构进度；
  - 流结束（`STATE_ENDED`）按真实总时长 `finished=true` 保存，`≥95%` 已看/`5s..duration-10s` 续播口径不变；
    从头重播已看文件在 READY 后立刻写 `position=0, finished=false`。
- **服务端错误回退（有界防循环）**：
  - 新增 `ProgressiveAvailability`：`/api/capabilities` 有 `ffmpeg && transcode`（0.6.72+ 的 `/transcode` 只依赖
    ffmpeg，不依赖 ffprobe/时长）；文件被移动（`hlsReason=file-missing`）或声明缺 ffmpeg 时明确不可用；
  - 旧端 `/api/capabilities` 无 `hls` 字段但有 `ffmpeg/transcode`（0.6.72–0.6.79）仍判可用；
    capabilities 拉取失败时按 `/api/item` 的 `transcode` / 旧 HLS 兼容字段允许尝试；
  - 自动模式：需要转码优先 `PROGRESSIVE` → 失败试 `HLS`（可用/旧端可尝试）→ 再失败回 `DIRECT`；
    原画直连解码/解析失败也依次试 `PROGRESSIVE`/`HLS`；每条路径每会话最多一次；网络/未知错误不切换；
  - 手动「兼容转码」：优先 `PROGRESSIVE`，旧端或运行时失败可回退 `HLS`（同类服务端转码），
    但不擅自切回原画；强制「原画直连」永不自动切换；
  - 失败文案区分流式转码 404/503/400/解析/解码，不泄露 URL/token/路径；旧端 `/hls` 404/503/400 仍写入
    `HlsAvailabilityCache`；旧 HLS/直连/进度保存原逻辑全部保留。

### 3. UI、诊断与测试构建计时

- 顶部质量胶囊/质量面板/文件行显示**实际路径**：`流式转码`、`原画直连`、`HLS 分段转码`；
  不再把 progressive 称作 HLS；说明文案写清「兼容转码优先流式转码（fMP4 连续流），旧端/失败回退 HLS 分段」。
- 播放信息面板：`实际路径` 对流式转码显示「流式转码（fMP4）」；HLS 显示 `HLS · 无损重封装/仅转音频/全转码`；
  源视频/输出编码、服务端编码器（只认会话实际返回）、客户端解码器、缓冲（绝对映射后的前方缓冲秒数）、
  掉帧、重缓冲、吞吐量、转码速度；仍不显示 URL/token/本地路径。
- **仅 DEBUG 的强制 HLS 2s 对照选项**：`PlaybackPreference.HLS`（「强制 HLS 2s（调试）」）只在
  `BuildConfig.DEBUG` 构建出现在质量面板（release 不显示、`chooseInitialPath` 返回 `debug-only` 拒绝），
  强制走现有 `/hls/:id/index.m3u8` + `HlsMediaSource`（不自动回退流式转码/原画），KuraPerf 日志带
  `path=HLS`，用于真机对照 HLS 2s 的缓冲内/远距 seek 首帧与缓冲；不污染 release 行为与默认选项。
- 新增 `KuraPerf`（`player/KuraPerf.kt`）：`enabled = BuildConfig.DEBUG`，**release 永远关闭且不影响构建**；
  logcat tag `KuraPerf`，带毫秒时间戳，记录 `PLAY_FILE/ATTEMPT_START/SEEK_REQUEST/FALLBACK/STATE/
  IS_PLAYING/FIRST_FRAME/VIDEO_DECODER/AUDIO_DECODER/LOAD_START/LOAD_COMPLETE/LOAD_CANCELED/LOAD_ERROR/
  DROPPED_FRAMES/HTTP_START/HTTP_FIRST_BYTE/HTTP_END`（路径枚举、绝对/相对秒、字节数、耗时），
  不记录 URL、token、文件路径或媒体元数据。

## 实测（临时库 + 合成素材，headless Chrome；非真机）

脚本：`bun run scripts/measure-progressive-browser.ts`（可用 `KURA_CORE_ROOT` 指向其它工作区）。
环境：WSL2 Linux 6.18、10 核、ffmpeg 6.1.1-3ubuntu5、Headless Chrome 153（Linux，无 GPU，软件解码/合成，
`Network.setCacheDisabled=true`）；临时库 + 合成 30s 1920×1080 24fps `testsrc2` + 48kHz `sine` AAC
（`MEAS-001` yuv420p H264 High 4.2 / 1s GOP，用于 direct 与 copy；`MEAS-002` yuv444p H264 high444，用于 full 与 HLS）。
每场景 3 次取中位，每次前 `resetLanTranscodeCache()`；走 127.0.0.1 回环，不是 Wi-Fi/手机/真实库。
测量页面与目标同源（在 `/api/capabilities` JSON 文档里 CDP `Runtime.evaluate`），用标准 MSE 追加 fMP4
（`video/mp4; codecs="avc1.64002A, mp4a.40.2"`），首帧用 `requestVideoFrameCallback`。

| 场景（中位） | 首字节/响应头 | 首段 append / 首帧 | 远距 seek（重建/定位） |
|---|---:|---:|---:|
| `/transcode` full，start=0（MSE） | 响应头/首字节 364ms | append 364ms / **首帧 1015ms** | — |
| `/transcode` full，start=22s（远距重建，MSE） | 393ms | append 393ms / **首帧 1104ms** | 请求→首帧 1104ms |
| `/transcode` full，start=0 后缓冲内跳 15s（改 `currentTime`） | — | — | **179ms**（3 次 178–181ms；缓冲领先约 13.4s） |
| `/transcode?mode=copy`，start=0（MSE） | 233ms | append 233ms / **首帧 260ms** | — |
| `/transcode?mode=copy`，start=22s（MSE） | 412ms | append 413ms / **首帧 440ms** | 请求→首帧 440ms |
| `/video/:id` 原文件直链（Range 0-262143） | 头 6ms / 首字节 7ms（206） | 浏览器首帧 **36ms** | 设置 `currentTime=22` → 首帧 **23ms** |
| `/hls` 2s 全转码，start=0（仅 HTTP 对照） | playlist 187ms；首段响应头 771ms / 首字节 771ms | 整段返回 **786ms**（累计约 973ms）；段 1,059,944B | — |
| `/hls` 2s 全转码，start=22s（仅 HTTP 对照） | playlist 186ms；目标段（#11）响应头 818ms / 首字节 818ms | 整段返回 **828ms**（累计约 1014ms）；段 1,113,148B | — |

解读与限制：

- 数据说明网页 `/transcode` 的关键优势是**连续 pipe**：首个数据块/首字节约 0.36s 就到达，MSE 可开始缓冲；
  full 首帧 1.0s 中约 0.65s 是 headless Chrome **软件解码**（364ms → 1015ms），真机硬解后首帧会更接近首字节；
  缓冲内跳转 179ms（仅改 `currentTime`，不新起 ffmpeg），远距重建约 1.1s（服务端从目标重新转 + 重建 MSE）。
- **HLS 对照的边界**：Linux Headless Chrome 不原生播放 HLS，未测浏览器/安卓首帧；上表只测服务端
  playlist + 目标段**完整返回**（HLS 播放器必须等整段 TS 生成才可解），因此 HLS 首段可播放内容到达约 0.77–0.83s
  （累计约 1.0s），比 `/transcode` 首字节晚约 0.4–0.5s；在真实弱机/HEVC 10-bit/2s 段/手机上，整段完成等待与
  每段重建/seek 的差距会进一步放大。
- 合成 `testsrc2` 编码很快（30s 1080p full 转码墙钟约 5.7s），且所有请求在回环网卡，
  不包含 Wi-Fi 抖动、手机解码启动、真实 SNOS-503 HEVC 10-bit 源解码/转码耗时；
  **真机数据由主协调者用测试 APK（`KuraPerf` logcat）实测**。
- 网页 copy 首帧 260ms / 远距 440ms 明显快于 full，但安卓原画直连本身就是 `/video/:id` 原生 Range/硬解；
  本次未把 copy 模式接入安卓（理由见决策 1）。

## 测试与覆盖

- Android JVM 单测：
  - `ProgressivePlaybackTest`：流 URL/start 3 位小数与 session 过滤、`normalizeStart` 钳制/毫秒精度、
    offset+相对位置绝对映射与缓冲前沿、未 READY 不写 0/相对 offset、真实时长结束/钳制、
    seek 重建决策（同点不重建、远距重建、结束后重建、无时长不动作）、已看/续播绝对口径；
  - `PlaybackSourceTest`：新端/旧端可用性（ffprobe 缺失仍可流式、文件缺失/缺 ffmpeg 不可用、旧端
    0.6.72+ capabilities、capabilities 为空时按旧字段/旧 HLS 兼容）、DEBUG-only 强制 HLS 选项（release 隐藏/拒绝、
    debug 显示/强制 `/hls`、不可用禁用原因、旧端 LegacyUnknown、强制 HLS 失败不自动切换）、自动/手动选源、有界回退
    （DIRECT→PROGRESSIVE→HLS→DIRECT、PROGRESSIVE→HLS、手动 TRANSCODE 可回退 HLS 不回原画、
    网络/未知不切、每条路径一次）、质量选项文案与禁用原因、标签 `流式转码`/`HLS 分段转码`、错误文案；
  - `PlaybackDiagnosticsTest`：`流式转码（fMP4）`/`HLS · ...` 路径、输出编码、服务端编码器、
    客户端解码器、绝对缓冲、掉帧/重缓冲/转码速度，确认不含 token/URL 路径。
- 构建与检查（本次执行）：`bun test`（855 pass）、`pnpm typecheck`、`pnpm --filter @kura/desktop build`（离线）、
  `apps/android ./gradlew --offline testDebugUnitTest lintDebug assembleDebug`（Android JVM 104 用例全过、lint 通过）；
  另用长期 release 签名配置构建临时测试包（仅临时改 `versionCode=681`、`versionName=0.6.81-test`、
  debug 挂 release 签名以支持 `adb install -r`，构建后恢复工作区），产物复制到 `/tmp/kura-progressive-test.apk`。

## 未验证 / 边界

- **真机未验证**（本次不操作/安装手机，真机由主协调者做）：ExoPlayer 1.4.1 在 vivo 真机上播放
  `/transcode` progressive fMP4 的实际起播/缓冲/首帧、HEVC 10-bit 源转码、暂停/恢复/倍速、拖动/±10 重建手感、
  重建/切源/退出时服务端 ffmpeg 是否确实被立即杀、并发 3 路是否泄漏、横竖屏/生命周期恢复与
  `POST /playback` 绝对进度落库；test APK 的 `KuraPerf` logcat 即为此准备。
- 未在真实电脑 CPU/真实 Wi-Fi/长时间播放/弱网下验证；未验证旧版服务端 0.6.72–0.6.79 真机回退。
- Linux Chrome 无原生 HLS，HLS 只做了服务端 HTTP 耗时对照，未测浏览器/安卓 HLS 首帧。
- 播放器错误文案/回退路径按纯逻辑单测与编译验证，未在真机触发每种 HTTP 状态。

## 后果

- 得：安卓需要服务端转码的文件也走 `/transcode` 连续 fMP4 流，起播与跳转等待从「等整段 TS」变为
  「等首个 fragment」，旧端支持 `/transcode`（0.6.72+）回退 HLS/直连，保留原画直连、外部播放器、
  HLS 2s、诊断面板与 debug 计时；无 WebView/MSE、无服务端改动、无落盘缓存。
- 失：新增 `SourcePath.PROGRESSIVE` 与 offset/重建会话状态机、回退链变成最多三条路径；
  原生不可 seek 导致每次跳转都必须新建 `/transcode` 请求（无网页 MSE 的缓冲内瞬时跳转）；
  progressive 流占用服务端 `/transcode` 的 3 路并发名额（HLS 独立 4 路不受影响）；
  `KuraPerf` 仅 debug 有日志，release 关闭。
- 与旧 ADR 的关系：**限定性修订** ADR 0016/0017/0023 中「安卓不使用 `/transcode` / 只走 HLS 分段」的结论
  （HLS 路由、2s 分段、预取/缓存、选源/回退/质量/进度语义全部保留）；ADR 0012/0013/0014/0015/0018/0019/0020/0021/0022
  的边界、鉴权、`/video` 原文件、MSE/copy 网页路径、拖动/续播、硬编、诊断、更新、端口修复全部不变。

## 何时重新评估

- 真机 `KuraPerf` 证实 progressive 重建跳转仍不够快 → 优先评估在流式路径内保留已读片段/本地短缓存或
  与 HLS 2s 的适用场景分工，而不是退回 WebView/MSE 或把整片转码落盘。
- 若服务端 `/transcode` 3 路并发在手机+网页并用时频繁 503 → 评估客户端重试/排队或服务端并发策略，
  不要静默放松上限或让回退循环。
- 若真机发现 Media3 对 ffmpeg fMP4 的 live 时间轴/结束/AV 同步有兼容问题 → 再评估给 `/transcode` 增加
  可选 mehd/sidx 或使用更短分片/LL-HLS，保留现有 HLS/直连回退。


## 后续说明（ADR 0026，2026-12-23）

安卓客户端已改用 **libVLC** 播放内核（[ADR 0026](0026-安卓播放内核改用libVLC.md)）：
自动模式为原画直连优先（`/video/:id`，libVLC 解复用/硬解优先），解码/解析/HTTP 失败时**有界回退**到
HLS 2s 分段（`/hls/:id/index.m3u8`）；不再使用 `/transcode` progressive fMP4、Media3 `ProgressiveMediaSource`、
`FragmentedMp4Extractor` 与 `ProgressivePlayback` 代码，Android 侧相关测试已删除。
服务端 `/transcode` 路由与网页 MSE/copy 路径保持不变（仍服务网页端），ADR 0024 的服务端结论继续有效。
