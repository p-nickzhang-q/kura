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
      -g 48 -keyint_min 48 -sc_threshold 0 -c:a aac -b:a 128k -ac 2 -muxdelay 0 -f mpegts pipe:1`
     （**不写 `-movflags`**，那是 fMP4 的；`-ss` 在 `-i` 前让每段独立从 0 开始时间戳）。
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
     .setBufferDurationsMs(30_000, 120_000, 2_000, 4_000)
     .setPrioritizeTimeOverSizeThresholds(true)`（min 30s / max 120s / 起播 2s / 重缓冲 4s，
     与网页端 MSE 120 秒预读接近）；HTTP 读超时放宽到 20s（HLS 分片是按需现转，单段可能要等 1~2s）。
   - 顶部胶囊：HLS 显示「自动转码」，直连仍「原文件直连」（`PlayerController.activeUsesHls` /
     `qualityLabel` 暴露给 UI）；文件列表非直连文件提示改为说明走 HLS 自动转码。
   - 进度/续播/已看/手势/±10 秒/倍速/横竖屏全部沿用 ADR 0014 与既有实现；
     `HlsMediaSource` 的 VOD 时间轴与 `player.seekTo` 正常分段 seek，进度按绝对秒保存。
   - HLS 404/503 等错误给可读提示（提示电脑端可能缺 ffmpeg / 文件被移动，可重试或复制直链外部打开）。

5. **降级路径始终存在**。
   电脑端没有 ffmpeg → `/api/item` 的 `transcode=false` → App 仍尝试直连 `/video/:id`；
   HLS 请求失败 → 播放器显示可读错误 + 重试 / 外部打开（`/video/:id` 直链）。
   直连文件完全不受 HLS 路径影响。

## 后果

- 得：原生 App 遇到 HEVC Main10 / mkv 等非直连文件时，拿到与网页一致的 H.264 High 4.2 + AAC 短 GOP 流，
  手机硬解轻松；120 秒缓冲更耐网络抖动；直连文件路径与外部播放器直链完全不变。
- 失：App 多一个 Media3 HLS 依赖；播放非直连文件时电脑端 CPU 会跑 ffmpeg（每段 4s、按需现转）；
  多了一个与 `/transcode` 并行的 HLS 路由与内存 LRU（64MB 上限）。
- 与 ADR 0002 / ADR 0013 的关系：仍是**限定性放开** —— 只对非直连文件、只在局域网播放端口、
  只在 App 主动播放时按需转，不做转码集群/自适应码率/字幕烧录/整段落盘缓存/公网服务。

## 未实机验证（构建环境无安卓设备）

- 真机 `HlsMediaSource` 播放 TS 分段的起播时延、并发拉段行为（ExoPlayer 预读会同时请求几个分片）
  与拖动/续播 seek 表现；
- 120 秒 `DefaultLoadControl` 下的内存占用与弱网重缓冲；
- 电脑端缺 ffmpeg / 文件被移动时 HLS 404/503 在 App 内的错误提示与重试。

## 何时重新评估

- 需要硬件编码（NVENC / QSV / VideoToolbox）、自适应码率或字幕烧录 → 另写 ADR，不顺手加。
- HLS 分片并发在真机上明显超出 4 路或 LRU 命中率太低 → 再调整并发/缓存参数或加同段请求合并，
  而不是把整部片转码落盘。
- 若浏览器端也改用 HLS → 需要重新讨论 ADR 0013/0015 的 MSE 方案，不要两套并行长期维护。
