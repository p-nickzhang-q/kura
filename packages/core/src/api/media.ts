/**
 * 只读媒体解析与探测 (传输无关):
 *  - 图片 / 视频路径白名单 (只认已登记 + 已绑定 + 仍在库根内的文件);
 *  - 封面/展开图解析 (复用 tasks/resources 的缓存与 sidecar 查找);
 *  - ffmpeg/ffprobe 可用性探测、ffprobe 编码探测、关键帧索引 (ADR 0013 / 0015 / 0016)。
 * 不读全局环境变量之外的配置, 不写库。
 */
import { spawn, spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import type { Runtime } from "../runtime";
import { listLibraries } from "../db/rows";
import { getItem } from "../tasks/scrape";
import { cachedPanorama, cachedPoster, cachedWideThumb, findSidecarImagesAsync, resourceDir } from "../tasks/resources";
import { normalizePathForMatch, pathCompareKey, resolveRealPath } from "../path-map";
const MIME_BY_EXTENSION: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".wmv": "video/x-ms-wmv",
  ".mov": "video/quicktime",
  ".ts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".flv": "video/x-flv",
  ".rmvb": "application/vnd.rn-realmedia-vbr",
  ".rm": "application/vnd.rn-realmedia",
  ".iso": "application/octet-stream",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export function contentTypeForPath(path: string): string {
  return MIME_BY_EXTENSION[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function isImagePath(path: string): boolean {
  return contentTypeForPath(path).startsWith("image/");
}

/** 本机非 internal IPv4 地址; 可能为空 (没连局域网)。 */

/** target 是否在 root 内 (或就是 root 本身)。归一化后再比, 防 `..` 穿越; 跨宿主支持 Windows 逻辑路径。 */
export function isPathWithinRoot(root: string, target: string): boolean {
  if (!root || !target || target.includes("\0")) return false;
  const rootKey = pathCompareKey(root);
  const targetKey = pathCompareKey(target);
  if (targetKey === rootKey) return true;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return targetKey.startsWith(prefix);
}

function isWithinLibraryRoot(rt: Runtime, target: string): boolean {
  const realTarget = resolveRealPath(rt, target);
  return listLibraries(rt.db).some((library) => {
    const realRoot = resolveRealPath(rt, library.root);
    return (
      isPathWithinRoot(library.root, target) ||
      isPathWithinRoot(realRoot, target) ||
      isPathWithinRoot(realRoot, realTarget)
    );
  });
}

function isAllowedImagePath(rt: Runtime, target: string): boolean {
  if (!isImagePath(target)) return false;
  if (isPathWithinRoot(resourceDir(rt), target)) return true;
  if (isWithinLibraryRoot(rt, target)) return true;
  const realTarget = resolveRealPath(rt, target);
  return isWithinLibraryRoot(rt, realTarget);
}

export function parseFileId(value: unknown): number | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(text)) return null;
  const id = Number(text);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 按文件 id (media_files 的 rowid) 定位到磁盘绝对路径。
 *
 * 只认库里已登记且已绑定条目的文件, 并校验仍在某个库根内 —— 接口不接受任意路径,
 * 也就不存在目录穿越。/video/<id> 就是靠这一层白名单。
 */
export function resolveRegisteredVideoPath(rt: Runtime, fileId: unknown): string | null {
  const id = parseFileId(fileId);
  if (id === null) return null;
  const row = rt.db.get<{ path: string; number: string | null }>(
    "select path, number from media_files where rowid = ?",
    [id],
  );
  if (!row?.path || !row.number) return null;
  const logical = normalizePathForMatch(row.path);
  if (!isWithinLibraryRoot(rt, logical)) return null;
  const real = resolveRealPath(rt, logical);
  // 映射后仍要过库根校验 (映射目标不能把白名单文件带出库根)
  if (!isWithinLibraryRoot(rt, real)) return null;
  return real;
}

export type LanImageKind = "cover" | "panorama";

async function validateImagePath(rt: Runtime, path: string): Promise<{ path: string; size: number; mtimeMs: number; contentType: string } | null> {
  const logical = normalizePathForMatch(path);
  if (!isAllowedImagePath(rt, logical)) return null;
  const target = isPathWithinRoot(resourceDir(rt), logical) ? logical : resolveRealPath(rt, logical);
  if (!isAllowedImagePath(rt, target)) return null;
  try {
    const info = await stat(target);
    if (!info.isFile()) return null;
    return { path: target, size: info.size, mtimeMs: info.mtimeMs, contentType: contentTypeForPath(target) };
  } catch {
    return null;
  }
}

/** 复用现有封面查找: 裁好的/原图缓存 → 视频旁现成图; 展开图按域取。 */
export async function resolveItemImagePath(rt: Runtime, key: string, kind: LanImageKind): Promise<{ path: string; size: number; mtimeMs: number; contentType: string } | null> {
  const item = getItem(rt, key);
  if (!item) return null;
  let path: string | null = null;
  if (kind === "cover") {
    const cached = cachedPoster(rt, item);
    if (cached) path = cached.path;
    if (!path) {
      const video = rt.db.get<{ path: string }>(
        "select path from media_files where number = ? order by path limit 1",
        [key],
      );
      if (video?.path) {
        const found = await findSidecarImagesAsync(video.path, { timeoutMs: 400, resolvePath: (entry) => resolveRealPath(rt, entry) }).catch(() => ({ poster: null, thumb: null }));
        if (found.poster) path = found.poster;
      }
    }
  } else {
    const wide = item.domain && item.domain !== "av" ? cachedWideThumb(rt, item) : cachedPanorama(rt, item);
    if (wide) path = wide.path;
  }
  return path ? validateImagePath(rt, path) : null;
}


/** 安卓选源需要的单文件媒体信息 (字段与 MediaProbeInfo 对齐, 缺探测时为 null)。 */
export interface LanFileMediaInfo {
  videoCodec: string | null;
  pixFmt: string | null;
  width: number | null;
  height: number | null;
  audioCodec: string | null;
  profile: string | null;
  level: number | null;
  audioProfile: string | null;
}

export type LanHlsUnavailableReason =
  | "ffmpeg-missing"
  | "ffprobe-missing"
  | "file-missing"
  | "duration-unknown";

export interface LanFilePlaybackMeta {
  media: LanFileMediaInfo | null;
  hls: boolean;
  hlsReason: LanHlsUnavailableReason | null;
}

/**
 * 由已有 probe 结果派生安卓选源字段 (纯函数, 不新增探测/扫盘):
 * - media 只要有探测就给 (即使文件是直连也告诉客户端真实编码, 客户端按设备能力选源);
 * - hls 表示 `/hls/:fileId/...` 此刻确实可用 (ffmpeg + ffprobe + 文件在库 + 有正时长)。
 */
export function buildFilePlaybackMeta(
  probe: MediaProbeInfo | null,
  filePresent: boolean,
  caps: LanTranscodeCapabilities,
): LanFilePlaybackMeta {
  const media: LanFileMediaInfo | null = probe
    ? {
        videoCodec: probe.videoCodec,
        pixFmt: probe.pixFmt,
        width: probe.width,
        height: probe.height,
        audioCodec: probe.audioCodec,
        profile: probe.profile,
        level: probe.level,
        audioProfile: probe.audioProfile,
      }
    : null;
  let reason: LanHlsUnavailableReason | null = null;
  if (!caps.ffmpeg) reason = "ffmpeg-missing";
  else if (!caps.ffprobe) reason = "ffprobe-missing";
  else if (!filePresent) reason = "file-missing";
  else if (typeof probe?.durationSec !== "number" || !Number.isFinite(probe.durationSec) || probe.durationSec <= 0) {
    reason = "duration-unknown";
  }
  return { media, hls: reason === null, hlsReason: reason };
}

/** 探测 ffmpeg/ffprobe 是否存在的超时; 正常机器上 `-version` 几十毫秒就返回。 */
const BINARY_PROBE_TIMEOUT_MS = 4000;
const FFPROBE_TIMEOUT_MS = 8000;
/** 探测结果缓存条数上限 (按 path|size|mtimeMs 区分, 防大库无限增长)。 */
const PROBE_CACHE_MAX = 400;
/** 关键帧索引缓存条数上限 (按 path|size|mtimeMs 区分)。 */
const KEYFRAME_CACHE_MAX = 200;
/** 关键帧扫描超时: 2h 25fps 文件实测 ~2.5s, 留足余量但绝不无限卡住详情页/播放请求。 */
const KEYFRAME_SCAN_TIMEOUT_MS = 15000;
/** 关键帧扫描输出上限: 每行一个时间戳, 2h/1s GOP 约 7200 行 (~80KB), 8MB 足够且防爆内存。 */
const KEYFRAME_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;
/** 同时活着的转码/重封装会话上限: 每个 x264 veryfast 吃 1~2 核, 桌面机留点余量。 */

export interface LanTranscodeCapabilities {
  ffmpeg: boolean;
  /** ffprobe 可用 (可读取时长/编码信息); 与 ffmpeg 不能互相代替。 */
  ffprobe: boolean;
  /** `/transcode` 是否可用 (只依赖 ffmpeg)。 */
  transcode: boolean;
  /** 是否能读取媒体时长 (依赖 ffprobe)。 */
  duration: boolean;
  /** HLS 按需转码是否可用 (playlist 与分片都要 ffmpeg + ffprobe)。 */
  hls: boolean;
}

export interface MediaProbeInfo {
  durationSec: number | null;
  videoCodec: string | null;
  pixFmt: string | null;
  width: number | null;
  height: number | null;
  audioCodec: string | null;
  /** ffprobe `profile` (如 High / Main / Baseline / Constrained Baseline / LC / HE-AAC)。 */
  profile: string | null;
  /** ffprobe `level` 数值 (如 40/41/30; 用于 H.264 codec 串末尾的 level hex)。 */
  level: number | null;
  /** 音频流 `profile` (如 AAC 的 LC)。 */
  audioProfile: string | null;
  /** 以下为连续分段/重封装用的可选探测字段; 旧 JSON 缺失时不写入, 保持旧行为兼容。 */
  audioChannels?: number | null;
  frameRate?: number | null;
  videoDurationSec?: number | null;
  videoStartTime?: number | null;
  audioStartTime?: number | null;
  /** 容器格式起点 (ffprobe format.start_time); 非零原始 PTS 时用于把关键帧归一化成相对时间轴。 */
  formatStartTime?: number | null;
}

interface TranscodeTools {
  ffmpeg: string | null;
  ffprobe: string | null;
}

let cachedTranscodeTools: TranscodeTools | null = null;
const probeCache = new Map<string, MediaProbeInfo | null>();
const keyframeCache = new Map<string, number[] | null>();

/** ffmpeg 同目录下的 ffprobe (Windows 上是 ffmpeg.exe → ffprobe.exe)。 */
export function siblingProbeBinary(ffmpegPath: string): string {
  return join(dirname(ffmpegPath), `ffprobe${extname(ffmpegPath)}`);
}

function binaryWorks(bin: string): boolean {
  try {
    const result = spawnSync(bin, ["-version"], {
      timeout: BINARY_PROBE_TIMEOUT_MS,
      windowsHide: true,
      stdio: "ignore",
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

function looksLikePath(bin: string): boolean {
  return bin.includes("/") || bin.includes("\\") || /^[A-Za-z]:/.test(bin);
}

/**
 * 解析 ffmpeg / ffprobe 路径 (结果缓存一次)。
 * `KURA_FFMPEG` 可指定 ffmpeg 绝对路径, ffprobe 优先在它同目录找; 否则都走 PATH。
 * 不新增 npm 依赖: 编解码能力全交给系统 ffmpeg。
 */
export function detectTranscodeTools(): TranscodeTools {
  if (cachedTranscodeTools) return cachedTranscodeTools;
  const override = (process.env.KURA_FFMPEG ?? "").trim();
  let ffmpeg: string | null = null;
  if (override && binaryWorks(override)) ffmpeg = override;
  if (!ffmpeg && binaryWorks("ffmpeg")) ffmpeg = "ffmpeg";

  const candidates: string[] = [];
  if (override) candidates.push(siblingProbeBinary(override));
  if (ffmpeg && looksLikePath(ffmpeg)) candidates.push(siblingProbeBinary(ffmpeg));
  candidates.push("ffprobe");
  let ffprobe: string | null = null;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (binaryWorks(candidate)) {
      ffprobe = candidate;
      break;
    }
  }

  cachedTranscodeTools = { ffmpeg, ffprobe };
  return cachedTranscodeTools;
}



/** 清掉二进制探测与 ffprobe / 关键帧缓存 (测试与手动验证用; HLS 缓存由 HTTP 层自己清)。 */
export function resetMediaTranscodeCache(): void {
  cachedTranscodeTools = null;
  probeCache.clear();
  keyframeCache.clear();
}

/** 只告诉调用方 ffmpeg/ffprobe 在不在, 不泄露具体路径。 */
export function transcodeCapabilities(): LanTranscodeCapabilities {
  const tools = detectTranscodeTools();
  const ffmpeg = tools.ffmpeg !== null;
  const ffprobe = tools.ffprobe !== null;
  return {
    ffmpeg,
    ffprobe,
    transcode: ffmpeg,
    duration: ffprobe,
    hls: ffmpeg && ffprobe,
  };
}

function toPositiveInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** 解析 `ffprobe -print_format json -show_format -show_streams` 的输出 (纯函数)。 */
export function parseFfprobeJson(text: string): MediaProbeInfo | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const root = data as { format?: { duration?: unknown }; streams?: unknown };
  const streams = Array.isArray(root.streams) ? (root.streams as Array<Record<string, unknown>>) : [];
  let video: Record<string, unknown> | undefined;
  let audio: Record<string, unknown> | undefined;
  for (const stream of streams) {
    if (!stream || typeof stream !== "object") continue;
    const type = typeof stream.codec_type === "string" ? stream.codec_type : "";
    if (type === "video" && !video) {
      // mp4 里的封面图也是一条 video 流 (attached_pic), 不能当主视频编码
      const disposition = stream.disposition as Record<string, unknown> | undefined;
      if (disposition && disposition.attached_pic === 1) continue;
      video = stream;
    } else if (type === "audio" && !audio) {
      audio = stream;
    }
  }
  const durationRaw = Number(root.format?.duration ?? video?.duration);
  const durationSec = Number.isFinite(durationRaw) && durationRaw > 0 ? Number(durationRaw.toFixed(3)) : null;
  if (!video && !audio && durationSec === null) return null;
  const info: MediaProbeInfo = {
    durationSec,
    videoCodec: typeof video?.codec_name === "string" ? video.codec_name.toLowerCase() : null,
    pixFmt: typeof video?.pix_fmt === "string" ? video.pix_fmt.toLowerCase() : null,
    width: toPositiveInt(video?.width),
    height: toPositiveInt(video?.height),
    audioCodec: typeof audio?.codec_name === "string" ? audio.codec_name.toLowerCase() : null,
    profile: typeof video?.profile === "string" ? video.profile : null,
    level: toPositiveInt(video?.level),
    audioProfile: typeof audio?.profile === "string" ? audio.profile : null,
  };
  const channels = toPositiveInt(audio?.channels);
  if (channels !== null && channels > 2) info.audioChannels = channels;
  const fps = parseFrameRateField(video?.avg_frame_rate) ?? parseFrameRateField(video?.r_frame_rate);
  if (fps !== null) info.frameRate = fps;
  const videoDurRaw = Number(video?.duration);
  if (Number.isFinite(videoDurRaw) && videoDurRaw > 0) info.videoDurationSec = Number(videoDurRaw.toFixed(6));
  const videoStartRaw = Number(video?.start_time);
  if (Number.isFinite(videoStartRaw)) info.videoStartTime = Number(videoStartRaw.toFixed(6));
  const audioStartRaw = Number(audio?.start_time);
  if (Number.isFinite(audioStartRaw)) info.audioStartTime = Number(audioStartRaw.toFixed(6));
  const formatStartRaw = Number((root.format as { start_time?: unknown } | undefined)?.start_time);
  if (Number.isFinite(formatStartRaw)) info.formatStartTime = Number(formatStartRaw.toFixed(6));
  return info;
}

function parseFrameRateField(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const slash = text.indexOf("/");
  if (slash > 0) {
    const num = Number(text.slice(0, slash));
    const den = Number(text.slice(slash + 1));
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) return num / den;
    return null;
  }
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 是否让浏览器直连原文件 (不转码)。
 * 只有 `.mp4`/`.m4v` + H.264 8-bit + AAC/MP3/无音频 才是各浏览器都能硬解的形态;
 * hevc(尤其 Main10)、mkv/rmvb/avi/flv 等一律需要转码。
 * ffprobe 不可用/失败时退回旧行为: `.mp4`/`.m4v` 默认直连, 其它一律转码。
 */
export function classifyDirectPlay(probe: MediaProbeInfo | null, path: string): boolean {
  const ext = extname(path).toLowerCase();
  if (ext !== ".mp4" && ext !== ".m4v") return false;
  if (!probe) return true;
  if (probe.videoCodec !== "h264") return false;
  if (probe.pixFmt !== "yuv420p" && probe.pixFmt !== "yuvj420p") return false;
  const audio = probe.audioCodec;
  if (audio && audio !== "aac" && audio !== "mp3") return false;
  return true;
}

/**
 * 构造直连片走 MSE 重封装 (mode=copy) 用的 MIME codecs 串 (纯函数, 不支持返回 null)。
 * 只认 H.264 8-bit 的 High/Main/Baseline 与 AAC-LC (或无音频/不支持 MP3);
 * profile/level 或音频不支持时返回 null, 客户端退回浏览器原生直连。
 * 格式 `avc1.<profileHex><00><levelHex>[, mp4a.40.2]`, 例如 High 4.0 → `avc1.640028`。
 */
export function buildCopyCodecs(probe: MediaProbeInfo | null, path: string): string | null {
  if (!probe) return null;
  if (!classifyDirectPlay(probe, path)) return null;
  if (probe.videoCodec !== "h264") return null;
  const profile = (probe.profile ?? "").trim().toLowerCase();
  let profileHex: string | null = null;
  if (profile === "high") profileHex = "64";
  else if (profile === "main") profileHex = "4d";
  else if (profile === "baseline" || profile === "constrained baseline") profileHex = "42";
  if (!profileHex) return null;
  const level = probe.level;
  if (typeof level !== "number" || !Number.isFinite(level) || level <= 0 || level > 63) return null;
  const levelHex = Math.round(level).toString(16).padStart(2, "0");
  const video = `avc1.${profileHex}00${levelHex}`;
  const audio = probe.audioCodec;
  if (!audio) return video;
  if (audio !== "aac") return null;
  const audioProfile = (probe.audioProfile ?? "").trim().toLowerCase();
  if (audioProfile !== "lc") return null;
  return `${video}, mp4a.40.2`;
}

/**
 * 解析 ffprobe 关键帧时间戳 CSV (`-show_entries frame=pts_time -of csv=p=0`): 每行取第一列
 * (某些版本首行会带尾逗号), 过滤非法/负数, 升序去重。纯函数便于测试。
 */
export function parseKeyframePtsCsv(text: string): number[] {
  const values: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const first = line.split(",")[0]?.trim() ?? "";
    if (!first) continue;
    const n = Number(first);
    if (!Number.isFinite(n) || n < 0) continue;
    values.push(Number(n.toFixed(3)));
  }
  values.sort((a, b) => a - b);
  const unique: number[] = [];
  for (const value of values) {
    if (unique.length === 0 || value - unique[unique.length - 1]! > 0.0005) unique.push(value);
  }
  return unique;
}

/**
 * 在升序关键帧时间戳里选 `<= startSec` 的最大者 (纯函数)。
 * 空/非法/目标 <=0/所有关键帧都在目标之后时返回 0 (从文件头开始永远有效)。
 */
export function pickKeyframe(keyframes: readonly number[] | null | undefined, startSec: number): number {
  if (!keyframes || keyframes.length === 0) return 0;
  if (!Number.isFinite(startSec) || startSec <= 0) return 0;
  let best = 0;
  for (let i = 0; i < keyframes.length; i++) {
    const value = keyframes[i]!;
    if (!Number.isFinite(value) || value < 0) continue;
    if (value > startSec + 0.0005) break;
    if (value > best) best = value;
  }
  if (best > startSec) return 0;
  return best;
}

/**
 * 把 ffprobe 给出的绝对 PTS 关键帧时间归一化成从文件开头 0 起的相对时间轴:
 * 非零原始 PTS 的源 (如 MP4 start_time=10s) 若直接拿来和 startSec 比, 会误判成
 * 「所有关键帧都在目标之后」而回退到 0; 减去容器格式起点 (ffmpeg -ss 的参考零点) 后 seek 偏移才准确。
 * 只用于网页 copy MSE 的定位; 阶段 2 HLS 的真实分段索引仍用原始关键帧列表。
 */
export function normalizeKeyframePts(
  keyframes: readonly number[] | null | undefined,
  startTimeSec: number | null | undefined,
): number[] {
  if (!keyframes || keyframes.length === 0) return [];
  const offset =
    typeof startTimeSec === "number" && Number.isFinite(startTimeSec) ? startTimeSec : 0;
  const out: number[] = [];
  for (const value of keyframes) {
    if (!Number.isFinite(value)) continue;
    const relative = Number((value - offset).toFixed(3));
    if (relative < -0.05) continue;
    out.push(Math.max(0, relative));
  }
  out.sort((a, b) => a - b);
  const unique: number[] = [];
  for (const value of out) {
    if (unique.length === 0 || value - unique[unique.length - 1]! > 0.0005) unique.push(value);
  }
  return unique;
}

/** 服务端响应头 `X-Kura-Stream-Offset` 的十进制秒格式 (最多 3 位小数, 0 输出 "0")。 */
export function formatStreamOffset(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0";
  return String(Number(sec.toFixed(3)));
}

function rememberProbe(key: string, value: MediaProbeInfo | null): void {
  if (probeCache.size >= PROBE_CACHE_MAX) {
    const oldest = probeCache.keys().next();
    if (!oldest.done) probeCache.delete(oldest.value);
  }
  probeCache.set(key, value);
}

function runFfprobe(bin: string, path: string): Promise<MediaProbeInfo | null> {
  return new Promise((resolveProbe) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: MediaProbeInfo | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveProbe(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        bin,
        ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
    } catch {
      finish(null);
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出
      }
      finish(null);
    }, FFPROBE_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > 4 * 1024 * 1024) {
        try {
          child.kill("SIGKILL");
        } catch {
          // 已退出
        }
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      finish(parseFfprobeJson(Buffer.concat(chunks).toString("utf8")));
    });
  });
}

/**
 * 探测一个本地媒体的真实编码 (仅用于详情页与转码起点, 列表页不调)。
 * 失败/超时/没 ffprobe 一律返回 null, 不抛; 结果按 path|size|mtimeMs 缓存。
 * 只吃本地路径, 不含 token, 日志里也不会出现任何 URL。
 */
export async function probeMedia(path: string): Promise<MediaProbeInfo | null> {
  const tools = detectTranscodeTools();
  if (!tools.ffprobe) return null;
  let size: number;
  let mtimeMs: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch {
    return null;
  }
  const key = `${path}|${size}|${Math.round(mtimeMs)}`;
  if (probeCache.has(key)) return probeCache.get(key) ?? null;
  const value = await runFfprobe(tools.ffprobe, path);
  rememberProbe(key, value);
  return value;
}

function rememberKeyframes(key: string, value: number[] | null): void {
  if (keyframeCache.size >= KEYFRAME_CACHE_MAX) {
    const oldest = keyframeCache.keys().next();
    if (!oldest.done) keyframeCache.delete(oldest.value);
  }
  keyframeCache.set(key, value);
}

/**
 * 用 ffprobe `-skip_frame nokey` 扫描关键帧时间戳。
 * 超时/SIGKILL/输出过大/退出码非 0 一律返回 null (客户端退回原生直连);
 * 结果可能是空数组 (无有效帧), 交给 pickKeyframe 回退 0。
 */
function runFfprobeKeyframes(bin: string, path: string): Promise<number[] | null> {
  return new Promise((resolveScan) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: number[] | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveScan(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        bin,
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-skip_frame",
          "nokey",
          "-show_entries",
          "frame=pts_time",
          "-of",
          "csv=p=0",
          path,
        ],
        { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
      );
    } catch {
      finish(null);
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出
      }
      finish(null);
    }, KEYFRAME_SCAN_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > KEYFRAME_OUTPUT_MAX_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // 已退出
        }
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      finish(parseKeyframePtsCsv(Buffer.concat(chunks).toString("utf8")));
    });
  });
}

/**
 * 读取视频关键帧索引 (升序秒): 按 path|size|mtimeMs 缓存, 失败/超时返回 null。
 * 仅直连 H.264 MP4 需要; 一次扫描 180s 测试片约 60ms, 2h 约 2~3s, 之后命中缓存。
 */
export async function getKeyframeIndex(bin: string, path: string, size: number, mtimeMs: number): Promise<number[] | null> {
  const key = `${path}|${size}|${Math.round(mtimeMs)}`;
  if (keyframeCache.has(key)) return keyframeCache.get(key) ?? null;
  const value = await runFfprobeKeyframes(bin, path);
  rememberKeyframes(key, value);
  return value;
}

