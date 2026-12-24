# ADR 0016 — 原生安卓 App 走服务端 HLS 按需转码

- 状态: 已接受
- 日期: 2026-12-21
- 前情: [ADR 0012](0012-手机局域网播放.md)（手机局域网播放）、[ADR 0013](0013-浏览器按需转码.md)（浏览器按需转码 + MSE fMP4）、[ADR 0015](0015-直连H264重封装缓冲.md)（直连 H.264 重封装）、[ADR 0014](0014-局域网播放进度.md)、[ADR 0002](0002-产品边界.md)

## 背景

原生安卓 App（v0.6.74）对所有文件都直接用 ExoPlayer 播 `/video/:id` 原文件：
- 遇到 `SNOS-503`（HEVC Main10 1080p ~6.6Mbps、长 GOP）时能不能顺，全看手机 SoC 的 HEVC 硬解
  与软解余量；弱硬解/长 GOP 机型比网页版卡。
- 网页版（ADR 0013/0015）对 `directPlay=false` 的文件早就改走服务端 `/transcode`（H.264 High 4.2 +
  AAC、`-g 48` 短 GOP、CRF 23）+ MSE 120 秒预读，手机 Chrome 解码 H.264 很轻松；原生 App 反而没有用上。
- ExoPlayer 默认 `DefaultLoadControl` 预读约 50 秒、起播 2.5 秒，也不如网页端 120 秒预读耐网络抖动。

所以 App 比网页差在两件事：**没有服务端转码流**、**ExoPlayer 缓冲偏小**。

## 决策

1. **只给「非直连」文件走服务端 HLS；直连文件与外部播放器不变**。
   `/api/item` 已有字段直接复用，语义与服务端一致：`!directPlay && transcode` 才走 HLS。
   `directPlay=true` 仍走 `/video/:id` 原文件（Range/ETag 不变）；
   `directPlay=false && transcode=false`（电脑端没 ffmpeg 或文件不可转）仍尝试直连 `/video/:id`，保持兼容。
   「复制直链给 VLC / MX」与「外部打开」永远给 `/video/:id` 原文件，不改成 HLS 流。
   App 侧判定抽成纯函数 `PlaybackLogic.preferHls / playbackPath / qualityLabel`，单测覆盖。

2. **服务端新增只读 HLS 路由（token 必须；无/错 token 404，不泄露路由存在）**。
   - `GET /hls/:fileId/index.m3u8?token=...`
     fileId 走现有 `resolveRegisteredVideoPath` 白名单；用现有 `probeMedia`（ffprobe 缓存）取时长；
     没有 ffmpeg/ffprobe 回 503 文本，读不到时长回 400 文本，不崩。
     分片长度固定 `HLS_SEGMENT_SEC = 4`，段数 `ceil(duration/4)`（至少 1）；
     返回 `Content-Type: application/vnd.apple.mpegurl`、`Cache-Control: no-store`，VOD 播放列表
     （`#EXT-X-VERSION:3` / `#EXT-X-TARGETDURATION:4` / `#EXT-X-MEDIA-SEQUENCE:0` /
     `#EXT-X-PLAYLIST-TYPE:VOD` / `#EXT-X-ENDLIST`），分片 URL 为相对路径
     `seg/<index>.ts?token=<urlencoded token>`；最后一段 `#EXTINF` 用实际剩余时长（钳到 `[0.1, 4]`）。
     纯函数 `buildHlsPlaylist(token, segmentCount, durationSec, segSec = 4)` 便于单测。
   - `GET /hls/:fileId/seg/:index.ts?token=...`
     index 必须是非负整数且 `< 段数`（非整数/负数 400，越界 404）。
     按需 spawn ffmpeg（数组传参、不经 shell），编码参数与网页 `/transcode` 对齐：
     `-hide_banner -loglevel error -nostdin -ss <index*4> -t 4 -i <path> -map 0:v:0 -map 0:a:0? \
      -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -profile:v high -level:v 4.2 \
      -g 48 -keyint_min 48 -sc_threshold 0 -c:a aac -b:a 128k -ac 2 -muxdelay 0 -muxpreload 0 \
      -output_ts_offset <1.4 + index*4> -f mpegts pipe:1`
     （**不写 `-movflags`**，那是 fMP4 的；`-ss` 在 `-i` 前把每段独立取出来，
     `-output_ts_offset` 再把输出时间戳抬到全局连续的 `1.4 + index*4` —— 见下面第 6 条，v0.6.75 的「每段从 0 开始」已废弃）。
     响应 `Content-Type: video/mp2t`、`Cache-Control: private, max-age=3600`
     （token 在 URL 里，只允许私有缓存，不允许共享代理缓存）；stdout 流式 pipe 到响应，不落盘整段。
   - 保留 `/transcode`（fMP4 + MSE）给网页端，**不改网页**；网页继续 ADR 0013/0015 的 MSE fMP4 方案。
     原生 App 用 HLS TS 分段（ExoPlayer 的 `HlsMediaSource` 原生支持、自己分段 seek），
     不需要 MSE/fMP4 那套客户端合流。

3. **并发、断连杀与内存 LRU**。
   - HLS 分片单独计数 `MAX_CONCURRENT_HLS_SEGMENTS = 4`，不占 `/transcode` 的 3 路名额 ——
     否则播放器并发拉几段就会把普通转码卡死（返回 503）；反过来网页转码占满也不影响 App 播放。
   - 客户端断开/请求中止/响应出错立即 `SIGKILL` 子进程（复用 `streamFfmpegResponse` 的清理逻辑），
     不留僵尸 ffmpeg；被中止的分片不写缓存。
   - 已转码完成的分片进内存 LRU：上限 24 段且不超过 64MB，key=`fileId|size|mtimeMs|index`
     （源文件变了自然失效），重复请求/回拖直接命中，不再起 ffmpeg；`resetLanTranscodeCache` 一并清空。
     **不缓存整部片、不缓存 playlist、不落盘**；单段超内存上限时照常流式发但不缓存。

4. **原生 App 播放源与缓冲**。
   - 依赖 `androidx.media3:media3-exoplayer-hls:1.4.1`；`startPlaybackInternal` 里
     `preferHls` → `authUrl(..., "/hls/${file.id}/index.m3u8")`，显式用
     `HlsMediaSource.Factory(httpFactory).createMediaSource(...)`（不依赖后缀推断），
     否则原 `/video/${file.id}`。
   - ExoPlayer 缓冲调大：`DefaultLoadControl.Builder()
     .setBufferDurationsMs(30_000, 120_000, 4_000, 8_000)
     .setPrioritizeTimeOverSizeThresholds(true)`（min 30s / max 120s / 起播 4s / 重缓冲 8s；
     v0.6.75 是 2s/4s，v0.6.76 调大见第 6 条）；HTTP 读超时放宽到 20s（首段按需现转可能要等 1~2s）。
   - 顶部胶囊：HLS 显示「自动转码」，直连仍「原文件直连」（`PlayerController.activeUsesHls` /
     `qualityLabel` 暴露给 UI）；文件列表非直连文件提示改为说明走 HLS 自动转码。
   - 进度/续播/已看/手势/±10 秒/倍速/横竖屏全部沿用 ADR 0014 与既有实现；
     `HlsMediaSource` 的 VOD 时间轴与 `player.seekTo` 正常分段 seek，进度按绝对秒保存。
   - HLS 404/503 等错误给可读提示（提示电脑端可能缺 ffmpeg / 文件被移动，可重试或复制直链外部打开）。

5. **降级路径始终存在**。
   电脑端没有 ffmpeg → `/api/item` 的 `transcode=false` → App 仍尝试直连 `/video/:id`；
   HLS 请求失败 → 播放器显示可读错误 + 重试 / 外部打开（`/video/:id` 直链）。
   直连文件完全不受 HLS 路径影响。

6. **v0.6.76 修订：时间戳连续 + 预取/单飞/缓存优先 + 空闲清理 + 起播缓冲调大**。
   v0.6.75 真机实测「正常播放一卡一卡、进度前进后退来回跳」，两个独立原因分别修：
   - **段间 PTS 连续**：每段独立 ffmpeg 不带偏移时，MPEG-TS 的 PTS 每段都从 ~0/1.4s 重开
     （seg0 与 seg4 的 start_time 都是 1.423s），ExoPlayer 拼接后时间轴重叠/倒退。
     现在 `-output_ts_offset = HLS_TS_BASE_OFFSET_SEC(1.4) + index*HLS_SEGMENT_SEC`（纯函数
     `hlsSegmentTsOffset`，单测覆盖），配套 `-muxdelay 0 -muxpreload 0`；基准必须为正，
     否则 mpegts 复用器会把「首包 DTS 为负」的那一段整体平移（avoid_negative_ts），段间就不连续了。
     实测：seg0/1/2/3 视频 start_time = 1.4 / 5.4 / 9.4 / 13.4s，相邻段 DTS 边界只差 1 帧，无重叠/倒跳。
   - **服务端跑在播放器前面（预取 + 单飞 + 缓存优先）**：ExoPlayer HLS 逐段顺序拉取，
     单段现转 1~2s、4s 内容只能播 4s，起播缓冲很快耗尽 → 周期性卡顿。现在
     - 同一 cache key 单飞（`hlsJobs`）：已排队/在跑的 job 直接复用，多个请求合并不重复 spawn；
     - 拿到 playlist 预取 0..3 段（`HLS_PLAYLIST_PREFETCH_SEGMENTS`），每次段请求再把
       N+1..N+8 段（`HLS_PREFETCH_AHEAD`，提前 32s）排队；已缓存/已在生成的不重复排队（`planHlsPrefetch` 纯函数）；
     - 队列分前台/预取，前台永远优先；后台预取最多同时 2 个 ffmpeg（`HLS_PREFETCH_CONCURRENCY`），
       总 HLS 并发仍为 `MAX_CONCURRENT_HLS_SEGMENTS = 4`（不占 `/transcode` 的 3 路），
       满额时若有前台等待就抢占离播放点最远的预取 job；
     - 完整跑完（ffmpeg 退出码 0）才写 LRU、才回客户端（LRU 24 段/64MB 不变，不返回半成品）；
       回拖/重复请求命中缓存是毫秒级；
     - 拖到新位置时取消旧位置留下的纯预取 job；切文件时取消其他文件的预取；
     - **空闲清理**：没有 segment/playlist 请求超过 `HLS_IDLE_CLEANUP_MS = 25s` → 取消该文件所有
       没人等的排队/在跑预取并 SIGKILL 预取 ffmpeg、清定时器；有人在等的前台 job 不受影响
       （客户端中止时前台 job 仍立即 SIGKILL 并释放名额，预取 job 留着继续生成）；
       新请求到来可重新预取。`resetLanTranscodeCache` 与服务关停一并清空。
   - **ExoPlayer 起播/重缓冲缓冲取舍**：`setBufferDurationsMs(30_000, 120_000, 4_000, 8_000)` ——
     HLS 一段正好 4s，起播等满一整段再开声、重缓冲后等 2 段（8s）再继续；宁可多等 1~2s 起播，
     也不要播 4s 就卡一下。直连 H.264 也走同一 LoadControl，多等 2s 可接受。

## 后果

- 得：原生 App 遇到 HEVC Main10 / mkv 等非直连文件时，拿到与网页一致的 H.264 High 4.2 + AAC 短 GOP 流，
  手机硬解轻松；120 秒缓冲更耐网络抖动；直连文件路径与外部播放器直链完全不变。
- 失：App 多一个 Media3 HLS 依赖；播放非直连文件时电脑端 CPU 会跑 ffmpeg（v0.6.76 起还会后台预取，
  最多 2 路预取 + 播放器当前请求，空闲 25s 自动停）；
  多了一个与 `/transcode` 并行的 HLS 路由、调度队列与内存 LRU（64MB 上限）。
- 与 ADR 0002 / ADR 0013 的关系：仍是**限定性放开** —— 只对非直连文件、只在局域网播放端口、
  只在 App 主动播放时按需转，不做转码集群/自适应码率/字幕烧录/整段落盘缓存/公网服务。

## 未实机验证（构建环境无安卓设备）

- 真机 `HlsMediaSource` 播放 TS 分段的起播时延、并发拉段行为（ExoPlayer 预读会同时请求几个分片）
  与拖动/续播 seek 表现；
- 真机 Wi-Fi 下预取是否稳定领先（服务端领先 8 段 = 32s）与 4s/8s 起播/重缓冲缓冲的手感、
  v0.6.76 修复后进度是否还会来回跳；
- 120 秒 `DefaultLoadControl` 下的内存占用与弱网重缓冲；
- 电脑端缺 ffmpeg / 文件被移动时 HLS 404/503 在 App 内的错误提示与重试。

**后续说明（ADR 0017，2026-12-22）**：原生 App 的选源已从只看 `!directPlay && transcode` 升级为
按设备真实解码能力/容器/音频/媒体信息选源（兼容原画优先）、自动回退（每条路径每会话一次）、手动质量选择
与 `/api/item` 增量编码/HLS 字段；本 ADR 的 HLS 路由、分段参数、预取/缓存/空闲清理与浏览器 `/transcode`
方案全部保持不变。细节见 [ADR 0017](0017-播放源智能选择与自动回退.md)。

## 何时重新评估

- 需要硬件编码（NVENC / QSV / VideoToolbox）、自适应码率或字幕烧录 → 另写 ADR，不顺手加。
- HLS 预取在真机上仍跟不上（例如 CPU 很弱、单段转码 > 4s）→ 再调 `HLS_PREFETCH_AHEAD` /
  `HLS_PREFETCH_CONCURRENCY` / 缓存条目，或评估 6s 段长 / 单进程连续转码，
  而不是把整部片转码落盘。
- 若浏览器端也改用 HLS → 需要重新讨论 ADR 0013/0015 的 MSE 方案，不要两套并行长期维护。

**后续说明（ADR 0018，2026-12-22）**：HLS 分片管线已从「每段独立 spawn ffmpeg + 固定 4 秒
`-output_ts_offset`」升级为「顺序播放复用同一连续 ffmpeg 会话 + 服务端按关键帧切分 MPEG-TS +
有界预读/背压 + 兼容素材无损重封装/仅转音频」，并修正旧方案仍存在的段边界音频 DTS 倒退
（实测最大包重叠 32ms）。HLS 路由、token 鉴权、文件白名单、旧安卓协议、VOD 可定位与
阶段 1 选源语义保持不变；本文原始决策与结论保留。细节与实测见
[ADR 0018](0018-连续HLS与跨段音画同步.md)。

**后续说明（ADR 0019，2026-12-22）**：安卓续播/非零位置请求 HLS playlist 时可携带可选 `start` 提示，
服务端按实际 HLS 分段计划从覆盖目标的段开始预取（不预取片头、不额外起进程、不缩短 VOD 时间轴）；
无提示旧客户端与旧服务端保持兼容，HEAD 不转码。本文的 HLS 路由/鉴权/分片参数与阶段 1/2 语义保持不变，
细节见 [ADR 0019](0019-拖动连续快进与网页起播.md)。

**后续说明（ADR 0020，2026-12-22）**：HLS 全转码可在桌面设置显式开启后使用 NVENC/QSV/AMF 硬编，
仍保持 H.264 High 4.2/yuv420p/GOP/跨段绝对时间轴与预取/缓存/并发约束；remux/仅转音频不受影响，
硬编失败自动回退 `libx264` 并重建会话。同时安卓/网页新增只读「播放信息」诊断面板，本文路由/协议/
旧安卓兼容结论不变，细节见 [ADR 0020](0020-可选硬件转码与播放诊断.md)。

**后续说明（ADR 0023，2026-12-22）**：为对齐网页跳转/起播体验，HLS 默认分段由 4s 缩短为 2s
（24000/1001 量化 48 帧 = 2.002s；重封装/仅转音频按真实关键帧，单段 >4s 回退全转码），
预取改为 ahead 16 段 ≈32s / playlist 8 段 ≈16s，内存 LRU 48 段且总字节仍 ≤64MB；
安卓 `LoadControl` 改为 min 30s / max 120s / 起播 2s / 重缓冲 4s，并增加 30s 关键帧对齐回看缓冲
（`PlaybackBufferPolicy` 纯 Kotlin 常量 + JVM 单测锁定）。本文 HLS 路由/鉴权/选源/旧端兼容/硬编/诊断、
网页 `/transcode` 与不在 App 内使用 MSE 的结论保持不变；细节与实测见
[ADR 0023](0023-安卓HLS分段缩短与缓冲回看.md)。
