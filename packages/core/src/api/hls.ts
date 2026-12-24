/**
 * HLS 按需转码的纯规划 (ADR 0016): 段数、playlist、分片 ffmpeg 参数与时间戳偏移。
 * 调度/预取/内存 LRU 与 ffmpeg 进程在 HTTP 适配层 (lan.ts); 两个宿主共用同一份实现。
 */
export const MAX_CONCURRENT_HLS_SEGMENTS = 4;

/** HLS 分片长度 (秒): 2s 一段 (ADR 0023 将 ADR 0016 的 4s 缩短, 降低安卓起播/跳转等待)。 */
export const HLS_SEGMENT_SEC = 2;
/**
 * HLS 输出时间戳的固定基准 (秒), 与 ffmpeg 自带 hls 复用器默认基准同一量级。
 * 每段 `-output_ts_offset = 基准 + index*segSec`: 基准必须为正, 否则 mpegts 复用器会把
 * 「首包 DTS 为负」的那一段单独整体平移 (avoid_negative_ts), 段与段的 PTS 就不连续了。
 */
export const HLS_TS_BASE_OFFSET_SEC = 1.4;
/** HLS 分片内存 LRU: 最多 48 段 (约 96s 内容) 且不超过 64MB, 不落盘、不缓存整部片。 */
export const HLS_SEGMENT_CACHE_MAX_ENTRIES = 48;
export const HLS_SEGMENT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/**
 * 预取窗口: 当前请求段之后提前生成的段数 (16 段 ≈ 32s, 2s/段)。
 * ExoPlayer HLS 逐段顺序拉取, 单段现转要 0.5~1s 而 2s 内容只够播 2s, 必须让服务端跑在播放器前面。
 */
export const HLS_PREFETCH_AHEAD = 16;
/** 后台预取同时最多跑几个 ffmpeg; 前台请求优先, 且总名额仍受 MAX_CONCURRENT_HLS_SEGMENTS 约束。 */
export const HLS_PREFETCH_CONCURRENCY = 2;
/** playlist 请求时先预取开头几段 (0..7, 约 16s), 让起播尽快建立领先。 */
export const HLS_PLAYLIST_PREFETCH_SEGMENTS = 8;

export const LAN_HLS_PLAYLIST_HEADERS: Record<string, string> = {
  "Content-Type": "application/vnd.apple.mpegurl",
  "Cache-Control": "no-store",
};

// token 在 URL query 里, 所以分片只允许私有缓存 (手机浏览器/ExoPlayer 自己缓存), 不允许共享代理缓存。
export const LAN_HLS_SEGMENT_HEADERS: Record<string, string> = {
  "Content-Type": "video/mp2t",
  "Cache-Control": "private, max-age=3600",
};

/* ---------------- 原生 App HLS 按需转码 (ADR 0016) ---------------- */

/** 解析 HLS 分片序号: 非负整数 (0 合法), 非法返回 null。 */
export function parseHlsSegmentIndex(value: unknown): number | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(text)) return null;
  const index = Number(text);
  return Number.isSafeInteger(index) && index >= 0 ? index : null;
}

/** 按总时长算分片数: ceil(duration / segSec), 至少 1 段; 时长非法时当 1 段。 */
export function hlsSegmentCount(durationSec: number | null | undefined, segSec: number = HLS_SEGMENT_SEC): number {
  const seg = Number.isFinite(segSec) && segSec > 0 ? segSec : HLS_SEGMENT_SEC;
  if (typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec <= 0) return 1;
  return Math.max(1, Math.ceil(durationSec / seg));
}

/**
 * 按实际 HLS 分段计划找覆盖 `startSec` 的段序号 (纯函数):
 * 段边界恰好命中时归下一段, 段中间归当前段; 超尾/非法/负值钳到首尾有效段。
 * 长 GOP 重封装的可变段长同样按 [startSec, endSec) 判断, 不假设固定段长。
 */
export function pickHlsStartSegmentIndex(
  segments: ReadonlyArray<{ startSec: number; endSec: number }> | null | undefined,
  startSec: number,
): number {
  if (!segments || segments.length === 0) return 0;
  if (!Number.isFinite(startSec) || startSec <= 0) return 0;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (startSec < seg.endSec - 1e-6) return i;
  }
  return segments.length - 1;
}

/**
 * 构建 VOD HLS 播放列表 (纯函数)。
 * 前 n-1 段固定 segSec; 最后一段用实际剩余时长 (钳到 [0.1, segSec])。
 * 分片 URL 是相对路径 `seg/<index>.ts?token=<urlencoded>` —— 播放器按 playlist URL 解析。
 */
export function buildHlsPlaylist(
  token: string,
  segmentCount: number,
  durationSec: number,
  segSec: number = HLS_SEGMENT_SEC,
): string {
  const seg = Number.isFinite(segSec) && segSec > 0 ? segSec : HLS_SEGMENT_SEC;
  const count = Number.isFinite(segmentCount) && segmentCount >= 1 ? Math.floor(segmentCount) : 1;
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : count * seg;
  const encoded = encodeURIComponent(token);
  const lines: string[] = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${Math.ceil(seg)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];
  for (let i = 0; i < count; i += 1) {
    const isLast = i === count - 1;
    const remaining = duration - i * seg;
    const extinf = isLast ? Math.min(seg, Math.max(0.1, remaining)) : seg;
    lines.push(`#EXTINF:${extinf.toFixed(3)},`);
    lines.push(`seg/${i}.ts?token=${encoded}`);
  }
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

export interface HlsSegmentArgsInput {
  inputPath: string;
  index: number;
  segSec?: number;
}

/**
 * 分片输出时间戳偏移 (纯函数): 基准 + index * segSec。
 * 每段独立 ffmpeg 输出 MPEG-TS, 不加偏移时每段 PTS 都从 ~0 重新开始,
 * ExoPlayer 把段拼接后会看到时间戳重叠/倒退 (进度前进后退来回跳)。
 * 加上固定基底的 index*segSec 偏移后: seg0 ≈ 1.4s, seg1 ≈ 1.4+segSec, … 相邻段严格递增。
 */
export function hlsSegmentTsOffset(
  index: number,
  segSec: number = HLS_SEGMENT_SEC,
  baseSec: number = HLS_TS_BASE_OFFSET_SEC,
): number {
  const seg = Number.isFinite(segSec) && segSec > 0 ? segSec : HLS_SEGMENT_SEC;
  const base = Number.isFinite(baseSec) && baseSec > 0 ? baseSec : HLS_TS_BASE_OFFSET_SEC;
  const i = Number.isFinite(index) && index > 0 ? Math.floor(index) : 0;
  return base + i * seg;
}

/**
 * 构建 HLS 分片转码参数 (数组传参, 不经 shell):
 * 编码参数与网页 /transcode 对齐 (H.264 High 4.2 + AAC 128k, `-g 48` 短 GOP),
 * 只是输出容器换成 MPEG-TS 到 pipe:1, 且不写 `-movflags` (那是 fMP4 的)。
 * `-ss` 在 `-i` 前: 每段独立从 index*segSec 开始取 segSec 秒;
 * `-output_ts_offset` 把输出时间戳抬到固定基准 + index*segSec, 保证跨段时间戳连续 (进度不倒跳);
 * `-muxdelay 0 -muxpreload 0` 让 TS 不攒缓冲、尽快吐出。
 */
export function buildHlsSegmentArgs(input: HlsSegmentArgsInput): string[] {
  const seg = Number.isFinite(input.segSec) && (input.segSec ?? 0) > 0 ? input.segSec! : HLS_SEGMENT_SEC;
  const index = Number.isFinite(input.index) && input.index > 0 ? Math.floor(input.index) : 0;
  const start = index * seg;
  const tsOffset = hlsSegmentTsOffset(index, seg);
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-ss",
    start.toFixed(3),
    "-t",
    seg.toFixed(3),
    "-i",
    input.inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-profile:v",
    "high",
    "-level:v",
    "4.2",
    "-g",
    "48",
    "-keyint_min",
    "48",
    "-sc_threshold",
    "0",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-muxdelay",
    "0",
    "-muxpreload",
    "0",
    "-output_ts_offset",
    tsOffset.toFixed(3),
    "-f",
    "mpegts",
    "pipe:1",
  ];
}
