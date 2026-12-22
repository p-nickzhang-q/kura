import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { networkInterfaces } from "node:os";
import { pipeline } from "node:stream/promises";
import { AppError, EXIT } from "./exit";
import {
  LAN_MANIFEST_CACHE_CONTROL,
  LAN_MANIFEST_CONTENT_TYPE,
  buildLanManifest,
  findLanPublicAsset,
  lanManifestHref,
} from "./lan-pwa";
import {
  MpegTsSegmentSplitter,
  HlsContinuousSession,
  buildHlsContinuousArgs,
  buildHlsPlaylistFromPlan,
  isHlsCopyCandidate,
  selectHlsPlan,
  type HlsPipelineMode,
  type HlsSegmentOutcome,
  type HlsSegmentPlan,
} from "./hls-continuous";
import {
  hardwareVideoEncodeArgs,
  markHardwareEncoderFailed,
  resetHardwareEncoderProbe,
  selectHardwareEncoder,
  startHardwareEncoderProbe,
  type HardwareEncoder,
} from "./hardware-encode";
import type { Runtime } from "./runtime";
import {
  buildLanStartFailureMessage,
  buildOldKuraCleanupFailureMessage,
  collectProtectedPids,
  decideOldKuraCleanup,
  diagnoseWindowsLanPortOccupancy,
  resolveLanCleanupTimeouts,
  terminateLanProcess,
  type LanCleanupTimeouts,
  type LanPortOccupant,
  type OldKuraCleanupTarget,
  type TerminateLanProcessContext,
  type TerminateLanProcessResult,
} from "./lan-port-diagnostic";
import { listLibraries } from "./db/rows";
import { CONTENT_TYPES, CONTENT_TYPE_LABEL, DOMAIN_LABEL } from "./domain/types";
import { countItems, getItem, itemFacets, listItems, type ListItemOptions } from "./tasks/scrape";
import {
  MAX_PLAYBACK_BODY_BYTES,
  getPlaybackMap,
  recordPlayback,
  summarizeItemPlayback,
  summarizeItemsPlayback,
  type PlaybackFileEntry,
} from "./playback";
import {
  cachedPanorama,
  cachedPoster,
  cachedWideThumb,
  findSidecarImagesAsync,
  resourceDir,
} from "./tasks/resources";

/**
 * 手机局域网播放 (ADR 0012) 的内嵌只读 HTTP 服务。
 *
 * 边界很窄: 只在电脑上开着 Kura 且用户显式打开开关时运行; 只监听局域网 TCP;
 * 所有请求都要带随机 token; 只做 GET/HEAD; 只读库与已登记文件, 不写库。
 * 唯一的读例外是按需转码 (ADR 0013): 浏览器吃不下原编码时, 用系统 ffmpeg 现转 H.264/AAC
 * 的 fMP4 流式吐出 —— 不落盘、不缓存整段、不做自适应码率。
 * 唯一的写例外是播放进度 (ADR 0014): POST /playback 只写本机 SQLite playback_progress,
 * 不写 NFO / 不同步 Emby; 其它路径仍只接受 GET / HEAD。
 * 这里不打印请求日志 —— URL 的 query 里带 token, 打印出来就是明文泄漏。
 */

export const DEFAULT_LAN_PORT = 48620;
export const LAN_PORT_ATTEMPTS = 20;

export type RangeParseResult =
  | { kind: "full" }
  | { kind: "range"; start: number; end: number }
  | { kind: "invalid" };

/** 密码学随机 token (base64url, 32 字符)。 */
export function generateLanToken(): string {
  return randomBytes(24).toString("base64url");
}

/** 常时间比较 token; 空值一律不通过。先哈希成等长再比, 连长度差异也不泄漏。 */
export function isValidLanToken(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate || !expected) return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** 请求 URL 是否带正确 token (query 参数 `token`)。 */
export function authorizeLanRequest(requestUrl: URL | string, expectedToken: string): boolean {
  let url: URL;
  try {
    url = typeof requestUrl === "string" ? new URL(requestUrl, "http://localhost") : requestUrl;
  } catch {
    return false;
  }
  return isValidLanToken(url.searchParams.get("token"), expectedToken);
}

/**
 * 解析单区间 `Range: bytes=...`。
 *
 * 只支持单区间: 多区间返回 invalid (416), 不做 multipart; `HEAD` 与无 Range 走 full。
 */
export function parseRangeHeader(header: string | undefined, size: number): RangeParseResult {
  if (header === undefined) return { kind: "full" };
  const trimmed = header.trim();
  if (trimmed === "") return { kind: "full" };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { kind: "invalid" };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { kind: "invalid" };
  if (!Number.isSafeInteger(size) || size <= 0) return { kind: "invalid" };

  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    const start = Math.max(0, size - suffix);
    return { kind: "range", start, end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { kind: "invalid" };
  if (!rawEnd) return { kind: "range", start, end: size - 1 };
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return { kind: "invalid" };
  return { kind: "range", start, end: Math.min(end, size - 1) };
}

/** 文件响应缓存策略: 私有缓存 1 小时。token 在 query 里, 所以禁止共享代理缓存。 */
export const LAN_FILE_CACHE_CONTROL = "private, max-age=3600";

export interface LanResourceValidators {
  size: number;
  mtimeMs: number;
  etag: string;
  lastModified: string;
}

export interface LanConditionalHeaders {
  ifNoneMatch?: string;
  ifModifiedSince?: string;
  ifRange?: string;
  range?: string;
}

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 强 ETag: `"<size hex>-<mtimeMs hex>"`。只依赖 stat 结果, 每次请求现算。 */
export function buildLanEtag(size: number, mtimeMs: number): string {
  return `"${nonNegativeInt(size).toString(16)}-${nonNegativeInt(mtimeMs).toString(16)}"`;
}

export function lanResourceValidators(size: number, mtimeMs: number): LanResourceValidators {
  const normalizedSize = nonNegativeInt(size);
  const normalizedMtime = nonNegativeInt(mtimeMs);
  return {
    size: normalizedSize,
    mtimeMs: normalizedMtime,
    etag: buildLanEtag(normalizedSize, normalizedMtime),
    lastModified: new Date(normalizedMtime).toUTCString(),
  };
}

/** 按逗号拆 If-None-Match, 尊重引号内的逗号。 */
function splitEntityTagList(header: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < header.length) {
    while (index < header.length && (header[index] === " " || header[index] === "\t" || header[index] === ",")) index++;
    if (index >= header.length) break;
    const start = index;
    let inQuote = false;
    while (index < header.length) {
      const ch = header[index];
      if (ch === '"') inQuote = !inQuote;
      if (ch === "," && !inQuote) break;
      index++;
    }
    const token = header.slice(start, index).trim();
    if (token) tokens.push(token);
    if (header[index] === ",") index++;
  }
  return tokens;
}

function weakTagValue(tag: string): string {
  const trimmed = tag.trim();
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) return trimmed.slice(2).trim();
  return trimmed;
}

/** If-None-Match 用弱比较; 支持 `*` 与逗号列表。 */
export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header || !header.trim()) return false;
  const current = weakTagValue(etag);
  for (const token of splitEntityTagList(header)) {
    if (token === "*") return true;
    if (weakTagValue(token) === current) return true;
  }
  return false;
}

/** 解析 HTTP-date 到秒; 非法值返回 null (条件头非法时按不匹配处理, 不报错)。 */
export function parseHttpDateSeconds(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value.trim());
  if (Number.isNaN(parsed)) return null;
  return Math.floor(parsed / 1000);
}

/**
 * GET/HEAD 的条件判断: If-None-Match 优先 (弱比较), 仅在其缺席时看 If-Modified-Since。
 * If-Modified-Since 按秒级比较, 资源 mtime <= 客户端时间则视为未修改。
 */
export function isNotModified(
  validators: LanResourceValidators,
  headers: Pick<LanConditionalHeaders, "ifNoneMatch" | "ifModifiedSince">,
): boolean {
  const ifNoneMatch = headers.ifNoneMatch?.trim();
  if (ifNoneMatch) return matchesIfNoneMatch(ifNoneMatch, validators.etag);
  const sinceSeconds = parseHttpDateSeconds(headers.ifModifiedSince);
  if (sinceSeconds === null) return false;
  return Math.floor(validators.mtimeMs / 1000) <= sinceSeconds;
}

/** If-Range: entity-tag 用强比较 (弱标签不匹配), 日期与 Last-Modified 秒级相等才算匹配。 */
export function ifRangeMatches(
  validators: LanResourceValidators,
  ifRange: string | undefined,
): boolean {
  if (!ifRange) return false;
  const trimmed = ifRange.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) return false;
  if (trimmed.startsWith('"')) return trimmed === validators.etag;
  const dateSeconds = parseHttpDateSeconds(trimmed);
  if (dateSeconds === null) return false;
  return Math.floor(validators.mtimeMs / 1000) === dateSeconds;
}

export interface LanFilePlan {
  status: 200 | 206 | 304 | 416;
  headers: Record<string, string>;
  range?: { start: number; end: number };
}

/**
 * 文件响应规划 (纯函数): 条件请求 → Range/If-Range → 200/206/304/416。
 * 顺序: 304 优先于 Range; If-Range 不匹配时忽略 Range 返回完整 200。
 * 图片 (allowRanges=false) 不处理 Range/If-Range, 但仍支持 304。
 */
export function planLanFileResponse(input: {
  size: number;
  mtimeMs: number;
  contentType: string;
  headers: LanConditionalHeaders;
  allowRanges: boolean;
}): LanFilePlan {
  const validators = lanResourceValidators(input.size, input.mtimeMs);
  const baseHeaders: Record<string, string> = {
    "Cache-Control": LAN_FILE_CACHE_CONTROL,
    "ETag": validators.etag,
    "Last-Modified": validators.lastModified,
    "Accept-Ranges": input.allowRanges ? "bytes" : "none",
  };
  if (isNotModified(validators, input.headers)) {
    return { status: 304, headers: baseHeaders };
  }
  const fullHeaders = (): Record<string, string> => ({
    ...baseHeaders,
    "Content-Type": input.contentType,
    "Content-Length": String(validators.size),
  });
  if (!input.allowRanges) {
    return { status: 200, headers: fullHeaders() };
  }
  const rangeHeader = input.headers.range;
  if (rangeHeader !== undefined && rangeHeader.trim() !== "") {
    const ifRange = input.headers.ifRange?.trim();
    const skipRange = Boolean(ifRange) && !ifRangeMatches(validators, ifRange);
    if (!skipRange) {
      const range = parseRangeHeader(rangeHeader, validators.size);
      if (range.kind === "invalid") {
        return {
          status: 416,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes */${validators.size}`,
            "Content-Length": "0",
          },
        };
      }
      if (range.kind === "range") {
        const length = range.end - range.start + 1;
        return {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Type": input.contentType,
            "Content-Length": String(length),
            "Content-Range": `bytes ${range.start}-${range.end}/${validators.size}`,
          },
          range: { start: range.start, end: range.end },
        };
      }
    }
  }
  return { status: 200, headers: fullHeaders() };
}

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
export function localIPv4Addresses(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const out: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (!entry.address || out.includes(entry.address)) continue;
      out.push(entry.address);
    }
  }
  return out;
}

export function buildLanUrls(port: number, token: string, addresses: string[]): { urls: string[]; hasLanAddress: boolean } {
  const hosts = addresses.length > 0 ? addresses : ["127.0.0.1"];
  return {
    urls: hosts.map((host) => `http://${host}:${port}/?token=${encodeURIComponent(token)}`),
    hasLanAddress: addresses.length > 0,
  };
}

/** target 是否在 root 内 (或就是 root 本身)。resolve 归一化后再比, 防 `..` 穿越。 */
export function isPathWithinRoot(root: string, target: string): boolean {
  if (!root || !target || target.includes("\0")) return false;
  const rootResolved = resolve(root);
  const targetResolved = resolve(target);
  const rootKey = process.platform === "win32" ? rootResolved.toLowerCase() : rootResolved;
  const targetKey = process.platform === "win32" ? targetResolved.toLowerCase() : targetResolved;
  if (targetKey === rootKey) return true;
  const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`;
  return targetKey.startsWith(prefix);
}

function isWithinLibraryRoot(rt: Runtime, target: string): boolean {
  return listLibraries(rt.db).some((library) => isPathWithinRoot(library.root, target));
}

function isAllowedImagePath(rt: Runtime, target: string): boolean {
  if (!isImagePath(target)) return false;
  if (isPathWithinRoot(resourceDir(rt), target)) return true;
  return isWithinLibraryRoot(rt, target);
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
  const target = resolve(row.path);
  if (!isWithinLibraryRoot(rt, target)) return null;
  return target;
}

export type LanImageKind = "cover" | "panorama";

async function validateImagePath(rt: Runtime, path: string): Promise<{ path: string; size: number; mtimeMs: number; contentType: string } | null> {
  const target = resolve(path);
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
        const found = await findSidecarImagesAsync(video.path, { timeoutMs: 400 }).catch(() => ({ poster: null, thumb: null }));
        if (found.poster) path = found.poster;
      }
    }
  } else {
    const wide = item.domain && item.domain !== "av" ? cachedWideThumb(rt, item) : cachedPanorama(rt, item);
    if (wide) path = wide.path;
  }
  return path ? validateImagePath(rt, path) : null;
}

/* ---------------- 浏览器按需转码 (ADR 0013) ---------------- */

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
export const MAX_CONCURRENT_TRANSCODES = 3;
/** HLS 分片转码单独计数: 播放器可能并发拉几段, 不能把 /transcode 的名额占满卡死其它会话。 */
export const MAX_CONCURRENT_HLS_SEGMENTS = 4;
/** 客户端侧建议的预读上限 (秒), 也用于服务端参数之外的可读文档。 */
export const TRANSCODE_MAX_BUFFER_SEC = 30;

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
/** 没有任何 segment/playlist 请求超过这么久, 就取消预取并 kill 预取 ffmpeg。 */
export const HLS_IDLE_CLEANUP_MS = (() => {
  // 允许测试/手工验证把空闲窗口调短; 生产默认 25s。
  const override = Number(process.env.KURA_HLS_IDLE_CLEANUP_MS);
  return Number.isFinite(override) && override >= 200 ? override : 25_000;
})();
let hlsIdleCleanupMs = HLS_IDLE_CLEANUP_MS;

/** 测试/手工验证用: 临时改空闲清理窗口 (ms, 至少 50); 传 null 恢复默认。 */
export function configureHlsIdleCleanup(ms: number | null): void {
  hlsIdleCleanupMs = typeof ms === "number" && Number.isFinite(ms) && ms >= 50 ? ms : HLS_IDLE_CLEANUP_MS;
}

export const LAN_TRANSCODE_HEADERS: Record<string, string> = {
  "Content-Type": "video/mp4",
  "Cache-Control": "no-store",
  "Accept-Ranges": "none",
};

export const LAN_HLS_PLAYLIST_HEADERS: Record<string, string> = {
  "Content-Type": "application/vnd.apple.mpegurl",
  "Cache-Control": "no-store",
};

// token 在 URL query 里, 所以分片只允许私有缓存 (手机浏览器/ExoPlayer 自己缓存), 不允许共享代理缓存。
export const LAN_HLS_SEGMENT_HEADERS: Record<string, string> = {
  "Content-Type": "video/mp2t",
  "Cache-Control": "private, max-age=3600",
};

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
  /** 内嵌网页播放器 embed 模式 (ADR 0025); 旧版电脑端缺该字段, 安卓据此回退普通网页。 */
  embedPlayer: boolean;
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
let activeTranscodes = 0;
const hlsSegmentCache = new Map<string, Buffer>();
let hlsSegmentCacheBytes = 0;
/** 累计 spawn 的 HLS 连续会话数 (改前每段一次; 改后整段顺序播放应只 spawn 1 次)。 */
let hlsSpawnedJobs = 0;
/** 连续 HLS 会话池: 每个会话一个连续 ffmpeg, 上限 MAX_CONCURRENT_HLS_SEGMENTS。 */
const hlsSessions: HlsSessionRecord[] = [];
/** 每个文件的 HLS 活跃度: 超过 HLS_IDLE_CLEANUP_MS 没请求就停掉该文件全部会话。 */
const hlsFileActivity = new Map<string, HlsFileActivity>();
const hlsPlanCache = new Map<string, HlsSegmentPlan>();
const HLS_PLAN_CACHE_MAX = 200;
const HLS_SEGMENT_WAIT_TIMEOUT_MS = 30_000;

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
function detectTranscodeTools(): TranscodeTools {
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

/** 清掉二进制探测、ffprobe 结果与 HLS 分片缓存 (测试/手动验证用)。 */
export function resetLanTranscodeCache(): void {
  cachedTranscodeTools = null;
  probeCache.clear();
  keyframeCache.clear();
  cancelAllHlsWork();
  hlsPlanCache.clear();
  hlsSegmentCache.clear();
  hlsSegmentCacheBytes = 0;
  hlsIdleCleanupMs = HLS_IDLE_CLEANUP_MS;
  resetHardwareEncoderProbe();
  resetLanSessionRecords();
}

/** 只清硬件编码探测结果, 不动正在播放的 HLS 会话/缓存 (设置切换用)。 */
export function resetLanHardwareEncoderCache(): void {
  resetHardwareEncoderProbe();
}

/**
 * 设置开启后异步预热硬编探测 (不 await、不阻塞启动/详情/首播)。
 * 探测完成前后的请求按已缓存结果选择; 未完成时当前会话先用软件。
 */
export function warmLanHardwareTranscode(enabled = true): void {
  if (!enabled) return;
  const tools = detectTranscodeTools();
  if (!tools.ffmpeg) return;
  void startHardwareEncoderProbe(tools.ffmpeg);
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
    embedPlayer: true,
  };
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

/* ---------------- 播放诊断 (只读, 按播放会话归属) ---------------- */

export type LanPlaybackMode = "direct" | "copy" | "remux" | "audio-only" | "transcode";

export interface LanPlaybackMediaInfo {
  videoCodec: string | null;
  pixFmt: string | null;
  width: number | null;
  height: number | null;
  audioCodec: string | null;
  profile: string | null;
  level: number | null;
  audioProfile: string | null;
}

export interface LanPlaybackOutputInfo extends LanPlaybackMediaInfo {
  audioChannels: number | null;
}

export interface LanPlaybackEncoderInfo {
  codec: "libx264" | "h264_nvenc" | "h264_qsv" | "h264_amf";
  hardware: boolean;
  label: string;
}

export interface LanPlaybackInfoSnapshot {
  source: LanPlaybackMediaInfo | null;
  mode: Exclude<LanPlaybackMode, "direct"> | null;
  encoder: LanPlaybackEncoderInfo | null;
  output: LanPlaybackOutputInfo | null;
  /** 只有可靠测得时才给数值; 当前实现未测转码速度, 恒 null (界面不编造)。 */
  speed: number | null;
}

interface LanSessionRecord {
  fileId: number;
  mode: Exclude<LanPlaybackMode, "direct">;
  encoder: HardwareEncoder | null;
  encoderKey: string;
  hardwareFailed: boolean;
  updatedAt: number;
}

const LAN_SESSION_MAX = 128;
const LAN_SESSION_TTL_MS = 10 * 60 * 1000;
const lanSessionRecords = new Map<string, LanSessionRecord>();

/** 会话 id 只是客户端随机生成的关联键: 限制字符与长度, 不接受任意字符串。 */
export function parseLanSessionId(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 64) return null;
  return /^[A-Za-z0-9_-]+$/.test(text) ? text : null;
}

function pruneLanSessions(now: number = Date.now()): void {
  for (const [key, rec] of lanSessionRecords) {
    if (now - rec.updatedAt > LAN_SESSION_TTL_MS) lanSessionRecords.delete(key);
  }
  while (lanSessionRecords.size > LAN_SESSION_MAX) {
    const oldest = lanSessionRecords.keys().next();
    if (oldest.done) break;
    lanSessionRecords.delete(oldest.value);
  }
}

function updateLanSession(
  sessionId: string | null | undefined,
  fileId: number,
  mode: Exclude<LanPlaybackMode, "direct">,
  encoder: HardwareEncoder | null,
  hardwareFailed = false,
): void {
  const id = parseLanSessionId(sessionId);
  if (!id || !Number.isInteger(fileId) || fileId <= 0) return;
  pruneLanSessions();
  const previous = lanSessionRecords.get(id);
  const same = previous && previous.fileId === fileId && previous.mode === mode;
  const failed = hardwareFailed || Boolean(same && previous.hardwareFailed);
  const chosen = failed ? null : encoder;
  lanSessionRecords.delete(id);
  lanSessionRecords.set(id, {
    fileId,
    mode,
    encoder: chosen,
    encoderKey: chosen ? chosen.id : "software",
    hardwareFailed: failed,
    updatedAt: Date.now(),
  });
}

function getLanSessionRecord(sessionId: string | null, fileId: number): LanSessionRecord | null {
  if (!sessionId) return null;
  pruneLanSessions();
  const rec = lanSessionRecords.get(sessionId);
  if (!rec || rec.fileId !== fileId || Date.now() - rec.updatedAt > LAN_SESSION_TTL_MS) return null;
  return rec;
}

function resetLanSessionRecords(): void {
  lanSessionRecords.clear();
}

function outputScale(probe: MediaProbeInfo | null): { width: number | null; height: number | null } {
  if (!probe || typeof probe.width !== "number" || typeof probe.height !== "number") {
    return { width: null, height: null };
  }
  if (probe.width <= 0 || probe.height <= 0) return { width: null, height: null };
  if (probe.width <= 1920) return { width: probe.width, height: probe.height };
  const scaled = Math.max(2, Math.round((probe.height * 1920) / probe.width / 2) * 2);
  return { width: 1920, height: scaled };
}

function sourceMediaInfo(probe: MediaProbeInfo | null): LanPlaybackMediaInfo | null {
  if (!probe) return null;
  return {
    videoCodec: probe.videoCodec,
    pixFmt: probe.pixFmt,
    width: probe.width,
    height: probe.height,
    audioCodec: probe.audioCodec,
    profile: probe.profile,
    level: probe.level,
    audioProfile: probe.audioProfile,
  };
}

function encoderInfo(encoder: HardwareEncoder | null): LanPlaybackEncoderInfo {
  if (!encoder) return { codec: "libx264", hardware: false, label: "libx264" };
  return { codec: encoder.codec, hardware: true, label: encoder.label };
}

/** 按实际路径/模式与探测结果给出输出编码/分辨率 (纯函数, 仅新端会话查询用)。 */
export function buildPlaybackOutputInfo(
  probe: MediaProbeInfo | null,
  mode: Exclude<LanPlaybackMode, "direct">,
  encoder: HardwareEncoder | null = null,
): LanPlaybackOutputInfo {
  const copy: LanPlaybackOutputInfo = {
    videoCodec: probe?.videoCodec ?? null,
    pixFmt: probe?.pixFmt ?? null,
    width: probe?.width ?? null,
    height: probe?.height ?? null,
    audioCodec: probe?.audioCodec ?? null,
    profile: probe?.profile ?? null,
    level: probe?.level ?? null,
    audioProfile: probe?.audioProfile ?? null,
    audioChannels: probe?.audioChannels ?? null,
  };
  if (mode === "transcode") {
    const scaled = outputScale(probe);
    return {
      videoCodec: "h264",
      pixFmt: "yuv420p",
      width: scaled.width,
      height: scaled.height,
      audioCodec: "aac",
      profile: "High",
      level: 42,
      audioProfile: "LC",
      audioChannels: 2,
    };
  }
  if (mode === "audio-only") {
    return {
      ...copy,
      audioCodec: "aac",
      audioProfile: "LC",
      audioChannels: 2,
    };
  }
  // copy / remux: 音视频都直接复制, 输出与源相同
  return copy;
}

function buildLanPlaybackInfo(
  rt: Runtime,
  url: URL,
  probe: MediaProbeInfo | null,
): LanPlaybackInfoSnapshot {
  const fileId = parseFileId(url.searchParams.get("fileId"));
  const sessionId = parseLanSessionId(url.searchParams.get("session"));
  const record = fileId !== null ? getLanSessionRecord(sessionId, fileId) : null;
  if (!record) {
    return { source: sourceMediaInfo(probe), mode: null, encoder: null, output: null, speed: null };
  }
  const isTranscode = record.mode === "transcode";
  const encoder = isTranscode ? (record.encoder ?? null) : null;
  return {
    source: sourceMediaInfo(probe),
    mode: record.mode,
    encoder: isTranscode ? encoderInfo(encoder) : null,
    output: buildPlaybackOutputInfo(probe, record.mode, encoder),
    speed: null,
  };
}

function resolveHlsEncoder(opts: {
  sessionId: string | null;
  fileId: number;
  mode: HlsPipelineMode;
  hardwareEnabled: boolean;
  ffmpeg: string;
}): HardwareEncoder | null {
  if (opts.mode !== "transcode" || !opts.hardwareEnabled) return null;
  if (opts.sessionId) {
    const rec = getLanSessionRecord(opts.sessionId, opts.fileId);
    if (rec && rec.mode === opts.mode) {
      if (rec.hardwareFailed) return null;
      return rec.encoder;
    }
  }
  return selectHardwareEncoder(opts.ffmpeg);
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
async function getKeyframeIndex(bin: string, path: string, size: number, mtimeMs: number): Promise<number[] | null> {
  const key = `${path}|${size}|${Math.round(mtimeMs)}`;
  if (keyframeCache.has(key)) return keyframeCache.get(key) ?? null;
  const value = await runFfprobeKeyframes(bin, path);
  rememberKeyframes(key, value);
  return value;
}

/** 解析请求里的 `start=<seconds>`: 非负有限数, 钳制到 [0, duration-0.5]; 非法回退 0。 */
export function clampTranscodeStart(value: unknown, durationSec: number | null): number {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!text) return 0;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // 服务端认不得真实时长时只拦一个离谱上界, 避免传进 ffmpeg 的垃圾参数
  const maxStart = durationSec !== null && Number.isFinite(durationSec) && durationSec > 0
    ? Math.max(0, durationSec - 0.5)
    : 24 * 3600;
  return Number(Math.min(n, maxStart).toFixed(3));
}

export interface BufferedRange {
  start: number;
  end: number;
}

/** 缓冲内秒跳的边界余量 (秒): 贴着区间头尾的点不算「已缓冲」, 避免跳到还没 append 完的位置。 */
export const SEEK_BUFFER_TOLERANCE = 0.05;

/**
 * 把跳转目标钳制到可播放区间 `[0, duration - 0.1]`: 负数 / NaN 回 0,
 * 末尾留 0.1s 避免跳到正好 duration 处直接触发 ended。
 */
export function clampPlaybackTarget(target: number, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  const max = Math.max(0, duration - 0.1);
  if (!Number.isFinite(target)) return 0;
  return Math.min(max, Math.max(0, target));
}

/** 连续 ±10s 快速按键/按钮时, 缓冲外短暂合并意图的窗口 (ms)。 */
export const SEEK_COALESCE_MS = 200;
/** ±10s 按键/按钮步长 (秒)。 */
export const SEEK_STEP_SEC = 10;

/**
 * 连续 ±10s 意图累加: 已有待提交预览目标时从它继续累加, 否则从当前位置起,
 * 每次累加后都按 clampPlaybackTarget 钳制到 `[0, duration-0.1]`。
 * 反向修正因此基于钳制后的预览目标 (与页面/Android 同一规则)。
 */
export function accumulateSeekTarget(
  pendingTarget: number | null | undefined,
  currentPosition: number,
  delta: number,
  duration: number,
): number {
  const base =
    typeof pendingTarget === "number" && Number.isFinite(pendingTarget)
      ? pendingTarget
      : Number.isFinite(currentPosition)
        ? currentPosition
        : 0;
  const step = Number.isFinite(delta) ? delta : 0;
  return clampPlaybackTarget(base + step, duration);
}

/**
 * 原生/ExoPlayer 的缓冲判定: 只知道 bufferedPosition 前沿, 不知道历史区间,
 * 所以只把 `[current - tolerance, bufferedPosition - tolerance]` 视为可立即跳;
 * 往回跳 (未知历史缓冲) 一律返回 false, 由调用方合并后真实 seek。
 */
export function isForwardTargetBuffered(
  current: number,
  bufferedPosition: number,
  target: number,
  tolerance: number = SEEK_BUFFER_TOLERANCE,
): boolean {
  if (!Number.isFinite(current) || !Number.isFinite(bufferedPosition) || !Number.isFinite(target)) return false;
  const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : 0;
  if (bufferedPosition - current <= tol * 2) return false;
  return target >= current - tol && target <= bufferedPosition - tol;
}

/** 画面内横拖一整屏宽度覆盖的时长上限 (秒): 短片全屏宽=全片, 中长片≈3 分钟,
 * 手指在 390px 屏上拖 10 秒级距离约 20px 就能精确落点。 */
export const LAN_SCRUB_SEEK_SPAN_SEC = 180;
/** 横拖判定阈值 (px): 位移小于它当作单击, 避免点击时手抖误触 scrub。 */
export const LAN_SCRUB_DRAG_THRESHOLD_PX = 10;
/** 播放中控制层自动淡出的静默时长 (ms, VidHub 式沉浸)。 */
export const LAN_CONTROLS_AUTOHIDE_MS = 3000;
/** 单击延迟 (ms): 用来和双击区分 — 显示且播放中要等这么久才隐藏控制层。 */
export const LAN_TAP_TOGGLE_DELAY_MS = 280;
/** 松手后 HUD 淡出保留时长 (ms)。 */
export const LAN_HUD_FADE_MS = 250;

/**
 * 画面内横向拖动 dx (px) 对应的目标绝对秒: `startAbs + dx / width * min(duration, span)`,
 * 再按 clampPlaybackTarget 钳到 `[0, duration - 0.1]`。
 * width 非法 / dx 非法时退回 startAbs (不跳), duration 非法回 0。
 * 内嵌页面里的 computeScrubTarget 与本函数同一规则。
 */
export function computeScrubTarget(
  startAbs: number,
  dx: number,
  width: number,
  duration: number,
  span: number = LAN_SCRUB_SEEK_SPAN_SEC,
): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  if (!Number.isFinite(startAbs)) return 0;
  if (!Number.isFinite(dx) || !Number.isFinite(width) || width <= 0) {
    return clampPlaybackTarget(startAbs, duration);
  }
  const spanSec = Number.isFinite(span) && span > 0 ? span : LAN_SCRUB_SEEK_SPAN_SEC;
  const seekSpan = Math.min(duration, spanSec);
  return clampPlaybackTarget(startAbs + (dx / width) * seekSpan, duration);
}

export type LanDragAxis = "none" | "horizontal" | "vertical";

/**
 * 画面手势方向判定: 超过阈值且 |dx| > |dy| 才算横向 scrub;
 * 垂直滑动回 "vertical" (不误触 scrub), 阈值内回 "none" (仍是单击)。
 */
export function classifyDragAxis(
  dx: number,
  dy: number,
  threshold: number = LAN_SCRUB_DRAG_THRESHOLD_PX,
): LanDragAxis {
  const ax = Number.isFinite(dx) ? Math.abs(dx) : 0;
  const ay = Number.isFinite(dy) ? Math.abs(dy) : 0;
  const limit = Number.isFinite(threshold) && threshold >= 0 ? threshold : LAN_SCRUB_DRAG_THRESHOLD_PX;
  if (ax <= limit && ay <= limit) return "none";
  if (ax > limit && ax > ay) return "horizontal";
  if (ay > limit) return "vertical";
  return "none";
}

/**
 * 转码模式「缓冲内秒跳」判定: 目标绝对秒相对本次转码起点 offset 的位置落在
 * player.buffered 的某个区间内时返回应设置的相对秒 (`target - offset`, MSE 时间轴是相对的),
 * 落在区间外 / 贴边 / ranges 为空时返回 null, 由调用方回退到从目标秒重建转码会话。
 * 区间两端各留 tolerance 余量, 太窄 (<= 2*tolerance) 的区间直接视为不可用。
 */
export function relativeSeekInBuffered(
  ranges: ReadonlyArray<BufferedRange> | null | undefined,
  offset: number,
  target: number,
  tolerance: number = SEEK_BUFFER_TOLERANCE,
): number | null {
  if (!ranges || ranges.length === 0) return null;
  if (!Number.isFinite(offset) || !Number.isFinite(target)) return null;
  const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : 0;
  const rel = target - offset;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (!range) continue;
    const start = Number(range.start);
    const end = Number(range.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (end - start <= tol * 2) continue;
    if (rel >= start + tol && rel <= end - tol) return rel;
  }
  return null;
}

/** 转码 MSE 预读目标 (秒): 领先播放点约 2 分钟, 让连续 ±10 秒跳/拖动大多落在缓冲内秒跳。
 * 代价是 1080p H.264 缓存在内存里约几十 MB; 同时转码会话数仍由服务端并发上限约束。 */
export const TRANSCODE_BUFFER_AHEAD_SEC = 120;
/** QuotaExceededError 回收旧数据时保留在播放点之后的回看余量 (秒)。 */
export const TRANSCODE_KEEP_BACK_SEC = 10;
/** 配额不足时会话预读目标的降级下限 (秒): 再低就失去缓冲内秒跳的意义。 */
export const TRANSCODE_MIN_BUFFER_AHEAD_SEC = 20;
/** 回收旧数据的最小可删跨度 (秒): 太小就不做无效 remove。 */
const QUOTA_EVICT_MIN_SPAN_SEC = 1;

/**
 * QuotaExceededError 时规划回收播放点之前旧数据的 remove 终点 (秒)。
 * 保留 keepBackSec 秒回看余量; 没有足够旧数据可删 (如刚起播 / 已回收过) 时返回 null,
 * 由调用方改走会话预读目标降级 + 等待播放消化。
 */
export function planQuotaEviction(
  bufferedStart: number,
  currentTime: number,
  keepBackSec: number = TRANSCODE_KEEP_BACK_SEC,
): number | null {
  if (!Number.isFinite(bufferedStart) || !Number.isFinite(currentTime)) return null;
  const keepBack = Number.isFinite(keepBackSec) && keepBackSec >= 0 ? keepBackSec : TRANSCODE_KEEP_BACK_SEC;
  const end = currentTime - keepBack;
  if (end <= 0) return null;
  if (end - bufferedStart < QUOTA_EVICT_MIN_SPAN_SEC) return null;
  return end;
}

/**
 * 配额仍不足时下调会话预读目标: 每次至少砍 10 秒, 且不高于「当前缓冲领先 - 10 秒」,
 * 不低于 minAheadSec, 避免原地打转或把缓冲目标降到失去秒跳意义。
 */
export function degradeBufferAhead(
  targetAheadSec: number,
  currentAheadSec: number,
  minAheadSec: number = TRANSCODE_MIN_BUFFER_AHEAD_SEC,
): number {
  const target = Number.isFinite(targetAheadSec) && targetAheadSec > 0 ? targetAheadSec : TRANSCODE_BUFFER_AHEAD_SEC;
  const floor = Number.isFinite(minAheadSec) && minAheadSec > 0
    ? Math.min(minAheadSec, target)
    : Math.min(TRANSCODE_MIN_BUFFER_AHEAD_SEC, target);
  const ahead = Number.isFinite(currentAheadSec) ? currentAheadSec : 0;
  let next = Math.min(target - 10, ahead - 10);
  if (!Number.isFinite(next)) next = target - 10;
  return Math.max(floor, Math.floor(next));
}

export interface TranscodeArgsInput {
  inputPath: string;
  startSec: number;
  width?: number | null;
  maxWidth?: number;
  /** 可选硬件编码器; 仅全转码 fMP4 使用, 不支持时传 null/省略即 libx264。 */
  hardware?: HardwareEncoder | null;
}

/**
 * 构建 ffmpeg 转码参数 (数组传参, 不经 shell, 参数里可能出现任意文件名)。
 * `-ss` 放在 `-i` 前: 转码输出时间戳从 ~0 开始, MSE 可以直接 append。
 * 输出 fMP4 (frag_keyframe+empty_moov+default_base_moof) → 可流式 pipe。
 */
export function buildTranscodeArgs(input: TranscodeArgsInput): string[] {
  const start = Number.isFinite(input.startSec) && input.startSec > 0 ? input.startSec : 0;
  const args: string[] = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  args.push("-ss", start.toFixed(3), "-i", input.inputPath);
  const maxWidth = input.maxWidth ?? 1920;
  // 4K 源降到 1080p 能明显减负; 用探测到的宽度, 没探测结果就不加滤镜
  if (typeof input.width === "number" && input.width > maxWidth) args.push("-vf", `scale=${maxWidth}:-2`);
  args.push("-map", "0:v:0?", "-map", "0:a:0?");
  if (input.hardware) {
    args.push(...hardwareVideoEncodeArgs(input.hardware));
  } else {
    args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "23");
  }
  args.push(
    "-pix_fmt", "yuv420p",
    "-profile:v", "high",
    "-level:v", "4.2",
    "-g", "48",
    "-keyint_min", "48",
    "-sc_threshold", "0",
    "-c:a", "aac",
    "-b:a", "128k",
    "-ac", "2",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-f", "mp4",
    "pipe:1",
  );
  return args;
}

export type LanStreamMode = "transcode" | "copy" | "invalid";

/** 解析 `/transcode/:id?mode=` 的查询参数: 空/transcode 走转码, copy 走原文件重封装, 其它非法。 */
export function parseLanStreamMode(value: unknown): LanStreamMode {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw || raw === "transcode") return "transcode";
  if (raw === "copy") return "copy";
  return "invalid";
}

export interface CopyStreamArgsInput {
  inputPath: string;
  startSec: number;
}

/**
 * 构建直连 MP4 的「只重封装不重编码」ffmpeg 参数 (数组传参, 不经 shell)。
 * 起点必须是关键帧 (调用方用 pickKeyframe 选出): `-ss` 在 `-i` 前 + `-c:v copy -c:a copy`,
 * 输出 fMP4 且时间戳从 ~0 开始, 0 秒内容对应原文件第 startSec 秒 (响应头 X-Kura-Stream-Offset)。
 * 不写任何 `-c:v libx264`/滤镜: 画质与源完全一致, CPU 只花在 demux/mux 上。
 */
export function buildCopyArgs(input: CopyStreamArgsInput): string[] {
  const start = Number.isFinite(input.startSec) && input.startSec > 0 ? input.startSec : 0;
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-ss",
    start.toFixed(3),
    "-i",
    input.inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c:v",
    "copy",
    "-c:a",
    "copy",
    "-movflags",
    "frag_keyframe+empty_moov+default_base_moof",
    "-f",
    "mp4",
    "pipe:1",
  ];
}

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

/* ---------------- HLS 连续会话池 (阶段 2, ADR 0018) ---------------- */

/** 每个文件的 HLS 活跃记录 (用于空闲清理会话)。 */
interface HlsFileActivity {
  identity: string;
  lastRequestAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface HlsSessionRecord {
  session: HlsContinuousSession;
  fileId: number;
  size: number;
  mtimeMs: number;
  path: string;
  identity: string;
  cacheIdentity: string;
  mode: HlsPipelineMode;
  plan: HlsSegmentPlan;
  encoder: HardwareEncoder | null;
  encoderKey: string;
  hardwareAttempted: boolean;
  createdAt: number;
}

/** 内存 LRU: 同一 fileId|size|mtime|mode|encoder|index 重复请求/回拖直接命中, 不再起 ffmpeg。 */
function hlsCacheKey(
  fileId: number,
  size: number,
  mtimeMs: number,
  index: number,
  mode: HlsPipelineMode = "transcode",
  encoderKey = "software",
): string {
  return `${fileId}|${size}|${mtimeMs}|${mode}|${encoderKey}|${index}`;
}

function getCachedHlsSegment(key: string): Buffer | null {
  const hit = hlsSegmentCache.get(key);
  if (!hit) return null;
  // 命中后重新插入到队尾, 维持 LRU 顺序
  hlsSegmentCache.delete(key);
  hlsSegmentCache.set(key, hit);
  return hit;
}

function putCachedHlsSegment(key: string, body: Buffer): void {
  if (body.byteLength === 0 || body.byteLength > HLS_SEGMENT_CACHE_MAX_BYTES) return;
  const existing = hlsSegmentCache.get(key);
  if (existing) {
    hlsSegmentCache.delete(key);
    hlsSegmentCacheBytes -= existing.byteLength;
  }
  while (
    hlsSegmentCache.size > 0 &&
    (hlsSegmentCache.size >= HLS_SEGMENT_CACHE_MAX_ENTRIES ||
      hlsSegmentCacheBytes + body.byteLength > HLS_SEGMENT_CACHE_MAX_BYTES)
  ) {
    const oldest = hlsSegmentCache.keys().next();
    if (oldest.done) break;
    const evicted = hlsSegmentCache.get(oldest.value);
    hlsSegmentCache.delete(oldest.value);
    if (evicted) hlsSegmentCacheBytes -= evicted.byteLength;
  }
  hlsSegmentCache.set(key, body);
  hlsSegmentCacheBytes += body.byteLength;
}

/** 预取窗口 (纯函数, 保留供兼容/单测): 当前段之后 startIndex+1 .. min(startIndex+ahead, segmentCount-1)。 */
export function hlsPrefetchWindow(
  startIndex: number,
  segmentCount: number,
  ahead: number = HLS_PREFETCH_AHEAD,
): number[] {
  const count = Number.isFinite(segmentCount) && segmentCount > 0 ? Math.floor(segmentCount) : 0;
  const start = Number.isFinite(startIndex) && startIndex > 0 ? Math.floor(startIndex) : 0;
  const span = Number.isFinite(ahead) && ahead > 0 ? Math.floor(ahead) : 0;
  const out: number[] = [];
  for (let i = start + 1; i < count && i <= start + span; i += 1) out.push(i);
  return out;
}

export interface HlsPrefetchPlanInput {
  startIndex: number;
  segmentCount: number;
  ahead?: number;
  /** 已经缓存 / 已在生成 / 已排队的段序号, 不重复排队。 */
  available?: Iterable<number>;
  /** 是否把 startIndex 本身也算进去 (playlist 预取开头一段时用)。 */
  includeStart?: boolean;
}

/** 预取计划 (纯函数): 窗口里去掉已缓存/在生成/已排队的段, 保持由近到远顺序。 */
export function planHlsPrefetch(input: HlsPrefetchPlanInput): number[] {
  const count = Number.isFinite(input.segmentCount) && input.segmentCount > 0 ? Math.floor(input.segmentCount) : 0;
  const start = Number.isFinite(input.startIndex) && input.startIndex > 0 ? Math.floor(input.startIndex) : 0;
  const taken = new Set<number>();
  for (const value of input.available ?? []) {
    if (Number.isInteger(value) && value >= 0) taken.add(value);
  }
  const window: number[] = [];
  if (input.includeStart && start < count) window.push(start);
  window.push(...hlsPrefetchWindow(start, count, input.ahead));
  return window.filter((index) => !taken.has(index));
}

export interface HlsPickJobKindInput {
  active: number;
  maxTotal: number;
  runningPrefetch: number;
  maxPrefetch: number;
  hasForeground: boolean;
  hasPrefetch: boolean;
}

/** 下一个该启动的任务类型 (纯函数, 兼容旧单测)。 */
export function pickHlsJobKind(input: HlsPickJobKindInput): "foreground" | "prefetch" | null {
  if (input.active >= input.maxTotal) return null;
  if (input.hasForeground) return "foreground";
  if (input.hasPrefetch && input.runningPrefetch < input.maxPrefetch) return "prefetch";
  return null;
}

/** 抢占候选 (纯函数, 兼容旧单测): 段序号最大的那个预取任务离播放点最远, 优先牺牲。 */
export function selectHlsPreemptVictim<T extends { index: number }>(victims: readonly T[]): T | null {
  let best: T | null = null;
  for (const victim of victims) {
    if (!best || victim.index > best.index) best = victim;
  }
  return best;
}

export interface HlsSchedulerSnapshot {
  active: number;
  runningPrefetch: number;
  queuedForeground: number;
  queuedPrefetch: number;
  cachedEntries: number;
  cachedBytes: number;
  /** 累计 spawn 的 HLS ffmpeg 数 (reset 后归零)。 */
  spawnedJobs: number;
  jobs: { key: string; index: number; origin: "foreground" | "prefetch"; waiters: number; state: "queued" | "running" | "settled" }[];
  /** 连续会话快照 (新增, 单测/实测断言背压与生命周期)。 */
  sessions?: {
    startIndex: number;
    lastEmittedIndex: number;
    emitted: number;
    paused: boolean;
    waiting: number;
    finished: boolean;
    cancelled: boolean;
  }[];
}

/** 调度器快照 (单测/实测用): 活动连续会话数 / 缓存 / 累计 spawn。 */
export function hlsSchedulerSnapshot(): HlsSchedulerSnapshot {
  const live = hlsSessions.filter((rec) => !rec.session.finished && !rec.session.cancelled);
  return {
    active: live.length,
    runningPrefetch: live.filter((rec) => rec.session.waitingCount === 0).length,
    queuedForeground: 0,
    queuedPrefetch: 0,
    cachedEntries: hlsSegmentCache.size,
    cachedBytes: hlsSegmentCacheBytes,
    spawnedJobs: hlsSpawnedJobs,
    jobs: live.map((rec) => ({
      key: `session:${rec.session.startIndex}`,
      index: rec.session.lastRequestedIndex,
      origin: rec.session.waitingCount > 0 ? "foreground" : "prefetch",
      waiters: rec.session.waitingCount,
      state: "running" as const,
    })),
    sessions: live.map((rec) => rec.session.snapshot()),
  };
}

function hlsFileIdentity(fileId: number, size: number, mtimeMs: number): string {
  return `${fileId}|${size}|${mtimeMs}`;
}

function hlsCacheIdentity(
  fileId: number,
  size: number,
  mtimeMs: number,
  mode: HlsPipelineMode,
  encoderKey = "software",
): string {
  return `${hlsFileIdentity(fileId, size, mtimeMs)}|${mode}|${encoderKey}`;
}

async function resolveHlsSegmentPlan(
  path: string,
  size: number,
  mtimeMs: number,
  probe: MediaProbeInfo,
): Promise<HlsSegmentPlan> {
  const key = `${path}|${size}|${Math.round(mtimeMs)}|${HLS_SEGMENT_SEC}`;
  const hit = hlsPlanCache.get(key);
  if (hit) return hit;
  let keyframes: number[] | null = null;
  if (isHlsCopyCandidate(probe)) {
    const tools = detectTranscodeTools();
    if (tools.ffprobe) keyframes = await getKeyframeIndex(tools.ffprobe, path, size, mtimeMs);
  }
  const plan = selectHlsPlan({ probe, keyframes, segSec: HLS_SEGMENT_SEC });
  if (hlsPlanCache.size >= HLS_PLAN_CACHE_MAX) {
    const oldest = hlsPlanCache.keys().next();
    if (!oldest.done) hlsPlanCache.delete(oldest.value);
  }
  hlsPlanCache.set(key, plan);
  return plan;
}

function removeHlsSessionRecord(record: HlsSessionRecord): void {
  const index = hlsSessions.indexOf(record);
  if (index >= 0) hlsSessions.splice(index, 1);
}

function startHlsContinuousSession(opts: {
  fileId: number;
  size: number;
  mtimeMs: number;
  path: string;
  probe: MediaProbeInfo;
  plan: HlsSegmentPlan;
  startIndex: number;
  allowedThrough: number;
  /** 仅 transcode 模式会传非空; 传入前由调用方 resolveHlsEncoder 选定并固定到会话。 */
  encoder: HardwareEncoder | null;
  sessionId: string | null;
}): HlsSessionRecord | null {
  const tools = detectTranscodeTools();
  if (!tools.ffmpeg) return null;
  const plan = opts.plan;
  const startIndex = Math.max(0, Math.min(plan.segments.length - 1, Math.floor(opts.startIndex)));
  const segment = plan.segments[startIndex];
  if (!segment) return null;
  const encoder = plan.mode === "transcode" ? opts.encoder : null;

  // 进程并发有界: 满额时只淘汰没人等且最久没访问的会话; 有人等的会话绝不误杀。
  while (hlsSessions.filter((r) => !r.session.finished && !r.session.cancelled).length >= MAX_CONCURRENT_HLS_SEGMENTS) {
    const victim = hlsSessions
      .filter((r) => !r.session.finished && !r.session.cancelled && r.session.waitingCount === 0)
      .sort((a, b) => a.session.lastAccessAt - b.session.lastAccessAt)[0];
    if (!victim) return null;
    victim.session.stop();
  }

  // 同一文件跳到新的起点时, 清掉已经闲置较久的旧会话, 避免同一段被两个会话重复生成;
  // 仍在有人等或刚访问过的会话保留 (不同播放端并发互不误杀)。
  const initialEncoderKey = encoder ? encoder.id : "software";
  const cacheIdentity = hlsCacheIdentity(
    opts.fileId,
    opts.size,
    opts.mtimeMs,
    plan.mode,
    initialEncoderKey,
  );
  const now = Date.now();
  for (const rec of [...hlsSessions]) {
    if (rec.cacheIdentity !== cacheIdentity) continue;
    if (rec.session.waitingCount > 0) continue;
    if (now - rec.session.lastAccessAt < 1500) continue;
    rec.session.stop();
  }

  const identity = hlsFileIdentity(opts.fileId, opts.size, opts.mtimeMs);
  const ffmpeg = tools.ffmpeg;
  const buildArgs = (hardware: HardwareEncoder | null): string[] =>
    buildHlsContinuousArgs({
      inputPath: opts.path,
      startSec: segment.startSec,
      mode: plan.mode,
      segmentDurationSec: plan.segmentDurationSec,
      frameRate: opts.probe.frameRate ?? null,
      width: opts.probe.width ?? null,
      baseOffsetSec: HLS_TS_BASE_OFFSET_SEC,
      hardware,
    });
  const args = buildArgs(encoder);
  const fallbackArgs = encoder ? buildArgs(null) : undefined;
  const boundaryPts = plan.segments.slice(startIndex + 1).map((seg) => HLS_TS_BASE_OFFSET_SEC + seg.startSec);
  let record: HlsSessionRecord | undefined;
  let activeEncoderKey = initialEncoderKey;
  const session = new HlsContinuousSession({
    ffmpeg,
    args,
    fallbackArgs,
    startIndex,
    segmentCount: plan.segments.length - startIndex,
    initialAllowedThrough: opts.allowedThrough,
    boundaryPts,
    onSegment: (index, body) => {
      putCachedHlsSegment(
        hlsCacheKey(opts.fileId, opts.size, opts.mtimeMs, index, plan.mode, activeEncoderKey),
        body,
      );
    },
    onHardwareFailure: () => {
      markHardwareEncoderFailed(ffmpeg, encoder);
      activeEncoderKey = "software";
      if (record) {
        record.encoder = null;
        record.encoderKey = "software";
        record.cacheIdentity = hlsCacheIdentity(
          opts.fileId,
          opts.size,
          opts.mtimeMs,
          plan.mode,
          "software",
        );
      }
      updateLanSession(opts.sessionId, opts.fileId, plan.mode, null, true);
    },
    onFinish: () => {
      if (record) removeHlsSessionRecord(record);
    },
  });
  record = {
    session,
    fileId: opts.fileId,
    size: opts.size,
    mtimeMs: opts.mtimeMs,
    path: opts.path,
    identity,
    cacheIdentity,
    mode: plan.mode,
    plan,
    encoder,
    encoderKey: activeEncoderKey,
    hardwareAttempted: encoder !== null,
    createdAt: now,
  };
  updateLanSession(opts.sessionId, opts.fileId, plan.mode, encoder, false);
  if (session.spawned) hlsSpawnedJobs += 1;
  if (session.finished || session.cancelled) return null;
  hlsSessions.push(record);
  return record;
}

function findHlsSessionForSegment(recordIdentity: string, index: number): HlsSessionRecord | null {
  let best: HlsSessionRecord | null = null;
  for (const rec of hlsSessions) {
    if (rec.cacheIdentity !== recordIdentity) continue;
    const session = rec.session;
    if (session.finished || session.cancelled) continue;
    if (index < session.startIndex || index > session.endIndex) continue;
    // 只能向前续写 (已经过去的段靠内存 LRU 命中; 没命中就重建新会话)。
    if (index <= session.lastEmittedIndex) continue;
    if (index > session.lastEmittedIndex + HLS_PREFETCH_AHEAD + 2) continue;
    if (
      !best ||
      session.startIndex > best.session.startIndex ||
      (session.startIndex === best.session.startIndex && session.lastAccessAt > best.session.lastAccessAt)
    ) {
      best = rec;
    }
  }
  return best;
}

function ensureHlsSessionForSegment(opts: {
  fileId: number;
  size: number;
  mtimeMs: number;
  path: string;
  probe: MediaProbeInfo;
  plan: HlsSegmentPlan;
  index: number;
  allowedThrough: number;
  encoder: HardwareEncoder | null;
  sessionId: string | null;
}): HlsSessionRecord | null {
  const encoderKey = opts.encoder ? opts.encoder.id : "software";
  const cacheIdentity = hlsCacheIdentity(opts.fileId, opts.size, opts.mtimeMs, opts.plan.mode, encoderKey);
  const existing = findHlsSessionForSegment(cacheIdentity, opts.index);
  if (existing) {
    updateLanSession(opts.sessionId, opts.fileId, opts.plan.mode, existing.encoder, !existing.encoder && existing.hardwareAttempted);
    return existing;
  }
  return startHlsContinuousSession({
    fileId: opts.fileId,
    size: opts.size,
    mtimeMs: opts.mtimeMs,
    path: opts.path,
    probe: opts.probe,
    plan: opts.plan,
    startIndex: opts.index,
    allowedThrough: opts.allowedThrough,
    encoder: opts.encoder,
    sessionId: opts.sessionId,
  });
}

function touchHlsActivity(identity: string): void {
  const existing = hlsFileActivity.get(identity);
  if (existing?.timer) clearTimeout(existing.timer);
  const record: HlsFileActivity = { identity, lastRequestAt: Date.now(), timer: null };
  record.timer = setTimeout(() => onHlsIdleTimeout(identity), hlsIdleCleanupMs);
  (record.timer as { unref?: () => void }).unref?.();
  hlsFileActivity.delete(identity);
  hlsFileActivity.set(identity, record);
}

/** 空闲超时: 停掉该文件所有会话 (包括等待中的请求, 避免挂起), 清定时器。 */
function onHlsIdleTimeout(identity: string): void {
  const record = hlsFileActivity.get(identity);
  if (!record) return;
  const idleFor = Date.now() - record.lastRequestAt;
  if (idleFor < hlsIdleCleanupMs) {
    record.timer = setTimeout(() => onHlsIdleTimeout(identity), hlsIdleCleanupMs - idleFor);
    (record.timer as { unref?: () => void }).unref?.();
    return;
  }
  record.timer = null;
  hlsFileActivity.delete(identity);
  for (const rec of [...hlsSessions]) {
    if (rec.identity === identity) rec.session.stop();
  }
}

/** 服务关停/测试重置: 杀掉所有 HLS 连续会话, 清队列与定时器, 计数归零。 */
function cancelAllHlsWork(): void {
  for (const record of hlsFileActivity.values()) {
    if (record.timer) clearTimeout(record.timer);
  }
  hlsFileActivity.clear();
  for (const rec of [...hlsSessions]) {
    rec.session.stop();
  }
  hlsSessions.length = 0;
  hlsSpawnedJobs = 0;
}

export type LanRoute =
  | { name: "page" }
  | { name: "manifest" }
  | { name: "api-items" }
  | { name: "api-item" }
  | { name: "api-facets" }
  | { name: "api-capabilities" }
  | { name: "api-playback-info" }
  | { name: "playback" }
  | { name: "image" }
  | { name: "video"; id: number | null }
  | { name: "transcode"; id: number | null }
  | { name: "hls-playlist"; id: number | null }
  | { name: "hls-segment"; id: number | null; index: number | null }
  | { name: "not-found" };

export function classifyLanRoute(pathname: string): LanRoute {
  if (pathname === "/" || pathname === "/index.html") return { name: "page" };
  if (pathname === "/manifest.webmanifest") return { name: "manifest" };
  if (pathname === "/api/items") return { name: "api-items" };
  if (pathname === "/api/item") return { name: "api-item" };
  if (pathname === "/api/facets") return { name: "api-facets" };
  if (pathname === "/api/capabilities") return { name: "api-capabilities" };
  if (pathname === "/api/playback-info") return { name: "api-playback-info" };
  if (pathname === "/playback") return { name: "playback" };
  if (pathname === "/image") return { name: "image" };
  const videoMatch = /^\/video\/([^/]+)$/.exec(pathname);
  if (videoMatch) {
    let raw: string;
    try {
      raw = decodeURIComponent(videoMatch[1]!);
    } catch {
      return { name: "video", id: null };
    }
    return { name: "video", id: parseFileId(raw) };
  }
  const transcodeMatch = /^\/transcode\/([^/]+)$/.exec(pathname);
  if (transcodeMatch) {
    let raw: string;
    try {
      raw = decodeURIComponent(transcodeMatch[1]!);
    } catch {
      return { name: "transcode", id: null };
    }
    return { name: "transcode", id: parseFileId(raw) };
  }
  // HLS (ADR 0016): /hls/:fileId/index.m3u8 与 /hls/:fileId/seg/:index.ts
  const hlsPlaylistMatch = /^\/hls\/([^/]+)\/index\.m3u8$/.exec(pathname);
  if (hlsPlaylistMatch) {
    let raw: string;
    try {
      raw = decodeURIComponent(hlsPlaylistMatch[1]!);
    } catch {
      return { name: "hls-playlist", id: null };
    }
    return { name: "hls-playlist", id: parseFileId(raw) };
  }
  const hlsSegmentMatch = /^\/hls\/([^/]+)\/seg\/([^/]+)\.ts$/.exec(pathname);
  if (hlsSegmentMatch) {
    let rawId: string;
    let rawIndex: string;
    try {
      rawId = decodeURIComponent(hlsSegmentMatch[1]!);
      rawIndex = decodeURIComponent(hlsSegmentMatch[2]!);
    } catch {
      return { name: "hls-segment", id: null, index: null };
    }
    return { name: "hls-segment", id: parseFileId(rawId), index: parseHlsSegmentIndex(rawIndex) };
  }
  return { name: "not-found" };
}

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export const LAN_FILTER_MULTI_LIMIT = 30;
export const LAN_FILTER_VALUE_MAX = 200;
/** /api/items 的 type 哨兵: 筛 content_type 为空的影视域条目 (facet 里的 value:"")。 */
export const LAN_UNTYPED_FILTER = "__untyped__";
/** 页面上这一组的显示标签。 */
export const LAN_UNTYPED_LABEL = "影视";
export const LAN_FACETS_DEFAULT_LIMIT = 80;
export const LAN_FACETS_MAX_LIMIT = 200;

/** 手机端 /api/items 的筛选参数: 与电脑端 listItems/countItems 同一套口径。 */
export type LanItemFilters = Omit<ListItemOptions, "limit" | "offset">;

function queryText(params: URLSearchParams, name: string): string | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  const value = raw.trim().slice(0, LAN_FILTER_VALUE_MAX);
  return value ? value : undefined;
}

function queryFlag(params: URLSearchParams, name: string): boolean {
  const raw = params.get(name);
  if (raw === null) return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * 多值参数用可重复 query 参数表达: `tags=a&tags=b`、`actors=x&actors=y`。
 * 逗号不拆 —— 标签/演员名里本身可能有逗号。最多 30 个值, 每个值最多 200 字符。
 */
function queryMulti(params: URLSearchParams, name: string): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of params.getAll(name)) {
    const value = raw.trim().slice(0, LAN_FILTER_VALUE_MAX);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= LAN_FILTER_MULTI_LIMIT) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 解析 /api/items 的筛选参数, 非法值忽略而不报错 (手机端筛选面板的选项可能随库变化)。
 * `favorite=1` / `cracked=1` / `missing=poster`; `tags` 多选 AND, `actors` 多选 OR。
 */
export function parseLanFilters(params: URLSearchParams): LanItemFilters {
  const filters: LanItemFilters = {};
  const q = queryText(params, "q");
  if (q) filters.q = q;
  const type = queryText(params, "type");
  if (type === LAN_UNTYPED_FILTER) filters.untyped = true;
  else if (type && (CONTENT_TYPES as readonly string[]).includes(type)) filters.type = type;
  const state = queryText(params, "state");
  if (state === "unscraped" || state === "scraped" || state === "exhausted") filters.state = state;
  const studio = queryText(params, "studio");
  if (studio) filters.studio = studio;
  const label = queryText(params, "label");
  if (label) filters.label = label;
  const series = queryText(params, "series");
  if (series) filters.series = series;
  const director = queryText(params, "director");
  if (director) filters.director = director;
  const tags = queryMulti(params, "tags");
  if (tags) filters.tags = tags;
  const actors = queryMulti(params, "actors");
  if (actors) filters.actors = actors;
  if (queryFlag(params, "favorite")) filters.favorite = true;
  if (queryFlag(params, "cracked")) filters.cracked = true;
  if ((params.get("missing") ?? "").trim() === "poster") filters.missing = "poster";
  return filters;
}

export function listLanItems(rt: Runtime, params: URLSearchParams) {
  const filters = parseLanFilters(params);
  const limit = clampInt(params.get("limit"), 24, 1, 50);
  const offset = clampInt(params.get("offset"), 0, 0, 1_000_000);
  const items = listItems(rt, { ...filters, limit, offset });
  const total = countItems(rt, filters);
  return { items, total, limit, offset, filters };
}

/** 手机筛选面板的候选值; 与电脑端同一份 itemFacets(), limit 收在 1..200。 */
export function listLanFacets(rt: Runtime, params: URLSearchParams = new URLSearchParams()) {
  const limit = clampInt(params.get("limit"), LAN_FACETS_DEFAULT_LIMIT, 1, LAN_FACETS_MAX_LIMIT);
  return { ...itemFacets(rt, { limit }), limit };
}

export interface LanPlaybackPayload {
  fileId: number;
  positionSec: number;
  durationSec: number;
  finished?: boolean;
}

/**
 * 解析 POST /playback 的 JSON 体。非法就返回 null (路由层统一回 400)。
 * fileId 只接受正整数 (数字或纯数字字符串); position/duration 必须是有限数字,
 * duration 必须 >0; finished 可省略, 给了必须是布尔。
 */
export function parseLanPlaybackPayload(value: unknown): LanPlaybackPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const fileId = parseFileId(record.fileId);
  if (fileId === null) return null;
  if (typeof record.positionSec !== "number" || !Number.isFinite(record.positionSec)) return null;
  if (typeof record.durationSec !== "number" || !Number.isFinite(record.durationSec) || record.durationSec <= 0) {
    return null;
  }
  const payload: LanPlaybackPayload = {
    fileId,
    positionSec: record.positionSec,
    durationSec: record.durationSec,
  };
  if (record.finished !== undefined) {
    if (typeof record.finished !== "boolean") return null;
    payload.finished = record.finished;
  }
  return payload;
}

/** 读取有长度上限的请求体; 超限后停止收集并让路由回 413。 */
function readBoundedBody(
  req: IncomingMessage,
  limit: number,
): Promise<{ body: Buffer | null; tooLarge: boolean }> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: { body: Buffer | null; tooLarge: boolean }): void => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      resolveBody(result);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.byteLength;
      if (size > limit) {
        finish({ body: null, tooLarge: true });
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => finish({ body: Buffer.concat(chunks), tooLarge: false });
    const onError = (): void => finish({ body: null, tooLarge: false });
    const onAborted = (): void => finish({ body: null, tooLarge: false });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

async function handlePlaybackPost(rt: Runtime, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_PLAYBACK_BODY_BYTES) {
    req.resume();
    sendJson(res, 413, { error: "请求体过大" });
    return;
  }
  const read = await readBoundedBody(req, MAX_PLAYBACK_BODY_BYTES);
  if (!read.body) {
    sendJson(res, read.tooLarge ? 413 : 400, { error: read.tooLarge ? "请求体过大" : "无法读取请求体" });
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(read.body.toString("utf8"));
  } catch {
    sendJson(res, 400, { error: "请求体不是合法 JSON" });
    return;
  }
  const payload = parseLanPlaybackPayload(raw);
  if (!payload) {
    sendJson(res, 400, { error: "参数不合法" });
    return;
  }
  try {
    const progress = recordPlayback(rt, payload);
    sendJson(res, 200, { ok: true, progress });
  } catch (err) {
    if (err instanceof AppError && err.exitCode === EXIT.NOT_FOUND) {
      sendJson(res, 404, { error: err.message });
      return;
    }
    if (err instanceof AppError && err.exitCode === EXIT.USAGE) {
      sendJson(res, 400, { error: err.message });
      return;
    }
    throw err;
  }
}

function summaryOf(item: ReturnType<typeof listItems>[number]) {
  const domain = item.domain ?? "av";
  return {
    key: item.key,
    number: item.number ?? item.key,
    title: item.title ?? item.titleOriginal ?? "",
    contentType: item.contentType,
    contentTypeLabel: CONTENT_TYPE_LABEL[item.contentType] ?? item.contentType,
    domain,
    domainLabel: DOMAIN_LABEL[domain] ?? domain,
    release_date: item.release_date ?? "",
    studio: item.studio ?? "",
    actors: (item.actors ?? []).slice(0, 8),
    tags: (item.tags ?? []).slice(0, 10),
    cracked: item.cracked === true,
  };
}

async function listApi(rt: Runtime, url: URL) {
  const result = listLanItems(rt, url.searchParams);
  // 一页条目一次聚合 (media_files left join playback_progress), 不逐条查 SQL。
  const playback = summarizeItemsPlayback(
    rt,
    result.items.map((item) => item.number ?? item.key),
  );
  const rows = await Promise.all(
    result.items.map(async (item) => {
      const hasCover = Boolean(await resolveItemImagePath(rt, item.key, "cover"));
      const summary = playback.get(item.number ?? item.key) ?? { watched: false, resume: null };
      return {
        ...summaryOf(item),
        watched: summary.watched,
        resume: summary.resume,
        cover: hasCover ? `/image?key=${encodeURIComponent(item.key)}&kind=cover` : null,
      };
    }),
  );
  return { items: rows, total: result.total, limit: result.limit, offset: result.offset };
}

async function itemApi(rt: Runtime, url: URL) {
  const key = (url.searchParams.get("key") ?? "").trim();
  if (!key) return null;
  const item = getItem(rt, key);
  if (!item) return null;
  const files = rt.db.all<{ id: number; path: string; size: number; season: number | null; episode: number | null }>(
    "select rowid as id, path, size, season, episode from media_files where number = ? order by path",
    [key],
  );
  const [cover, panorama] = await Promise.all([
    resolveItemImagePath(rt, key, "cover"),
    resolveItemImagePath(rt, key, "panorama"),
  ]);
  // 只在详情页探测真实编码 (列表页不探测, 避免大库首屏变慢)。
  const caps = transcodeCapabilities();
  const fallbackDuration =
    typeof item.duration_min === "number" && item.duration_min > 0 ? item.duration_min * 60 : null;
  const progressMap = getPlaybackMap(
    rt,
    files.map((row) => row.id),
  );
  const fileRows = await Promise.all(
    files.map(async (row) => {
      // 只探测库根内已登记的文件; 脏行不喂给 ffprobe
      const resolved = resolveRegisteredVideoPath(rt, row.id);
      const probe = resolved ? await probeMedia(resolved) : null;
      const directPlay = classifyDirectPlay(probe, resolved ?? row.path);
      // 直连 H.264/AAC 且 ffmpeg 可用时给 MSE 重封装 codecs; 否则 null 走原生直连
      const copyCodecs = directPlay && caps.ffmpeg && resolved ? buildCopyCodecs(probe, resolved) : null;
      // 安卓选源用的真实编码 + HLS 可用性 (复用同一次 probe, 不额外扫片; 旧客户端忽略新增字段)
      const playbackMeta = buildFilePlaybackMeta(probe, resolved !== null, caps);
      const progress = progressMap.get(row.id) ?? null;
      return {
        id: row.id,
        name: basename(row.path),
        size: row.size,
        season: row.season ?? null,
        episode: row.episode ?? null,
        url: `/video/${row.id}`,
        directPlay,
        copyCodecs,
        transcode: !directPlay && caps.transcode,
        media: playbackMeta.media,
        hls: playbackMeta.hls,
        hlsReason: playbackMeta.hlsReason,
        durationSec: probe?.durationSec ?? fallbackDuration,
        progress: progress
          ? {
              positionSec: progress.positionSec,
              durationSec: progress.durationSec,
              finished: progress.finished,
              updatedAt: progress.updatedAt,
            }
          : null,
      };
    }),
  );
  const playbackEntries: PlaybackFileEntry[] = files.map((row) => {
    const progress = progressMap.get(row.id) ?? null;
    return {
      fileId: row.id,
      positionSec: progress?.positionSec ?? null,
      durationSec: progress?.durationSec ?? null,
      finished: progress?.finished ?? false,
      updatedAt: progress?.updatedAt ?? null,
    };
  });
  const playbackSummary = summarizeItemPlayback(playbackEntries);
  return {
    ...summaryOf(item),
    watched: playbackSummary.watched,
    resume: playbackSummary.resume,
    titleOriginal: item.titleOriginal ?? "",
    plot: item.plot ?? "",
    duration_min: item.duration_min ?? null,
    label: item.label ?? "",
    series: item.series ?? "",
    directors: item.directors ?? [],
    actors: item.actors ?? [],
    tags: item.tags ?? [],
    cover: cover ? `/image?key=${encodeURIComponent(key)}&kind=cover` : null,
    panorama: panorama ? `/image?key=${encodeURIComponent(key)}&kind=panorama` : null,
    files: fileRows,
  };
}

export interface LanServerInfo {
  port: number;
  urls: string[];
  hasLanAddress: boolean;
  close(): Promise<void>;
}

export interface StartLanServerOptions {
  token: string;
  /**
   * 起始端口; 缺省 DEFAULT_LAN_PORT (48620)。只供测试/内部覆盖, 必须是 1–65535
   * 的整数 (传 0 明确拒绝, 不允许系统随机/临时端口)。
   */
  port?: number;
  /** 连续尝试个数; 缺省 LAN_PORT_ATTEMPTS (20)。 */
  portAttempts?: number;
  host?: string;
  /** 测试注入: 实际监听实现 (默认 node server.listen)。 */
  listen?: (server: Server, port: number, host: string) => Promise<void>;
  /** 平台判断/端口占用诊断; 默认仅 win32 做有界 netstat/tasklist。 */
  platform?: NodeJS.Platform;
  /** 测试注入: 只读诊断占用者。 */
  diagnosePortOccupancy?: (input: {
    ports: readonly number[];
    platform: NodeJS.Platform;
  }) => Promise<LanPortOccupant[] | null>;
  /**
   * 调试/仅诊断模式传 false: 确认旧 Kura 时只给清晰错误, 不结束进程。
   * 默认 true (仅确认是 Kura 且不在保护名单时才会结束)。
   */
  allowTerminateOldKura?: boolean;
  /** 测试注入: 当前进程 PID; 默认 process.pid。 */
  selfPid?: number;
  /** 测试注入: 父进程 PID (沿此向上收集祖先进程); 默认 process.ppid。 */
  parentPid?: number;
  /** 测试注入: 保护 PID 集合 (当前/父/祖先进程与系统 PID); 默认自动收集。 */
  protectedPids?: readonly number[];
  /** 测试注入: 结束已确认旧 Kura 进程; 默认按平台先优雅再强制。 */
  terminateOldKura?: (
    target: OldKuraCleanupTarget,
    context: TerminateLanProcessContext,
  ) => Promise<TerminateLanProcessResult>;
  /** 清理各阶段超时 (有界); 测试可缩短。 */
  cleanup?: Partial<LanCleanupTimeouts>;
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ port, host });
  });
}

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function discardServer(server: Server): void {
  // listen 失败后 server 没进入 listening, close 可能抛 ERR_SERVER_NOT_RUNNING; 清监听器防遗留。
  server.removeAllListeners();
  try {
    server.close();
  } catch {
    // 忽略未运行/已关闭。
  }
  (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  (server as Server & { closeIdleConnections?: () => void }).closeIdleConnections?.();
}

interface FixedPortPlan {
  ports: number[];
  rangeStart: number;
  rangeEnd: number;
}

/**
 * 固定端口计划: 默认 48620–48639, 顺序不变; 不生成范围外的系统/随机端口。
 * `port` 只作显式覆盖 (测试/自定义起始端口), 0 与非法值直接拒绝。
 */
function planFixedPorts(options: StartLanServerOptions): FixedPortPlan {
  const attempts = options.portAttempts ?? LAN_PORT_ATTEMPTS;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new AppError("局域网播放端口尝试次数无效", EXIT.INTERNAL);
  }
  const explicit = options.port;
  let rangeStart: number;
  if (explicit === undefined) {
    rangeStart = DEFAULT_LAN_PORT;
  } else {
    if (!Number.isInteger(explicit) || explicit < 1 || explicit > 65535) {
      throw new AppError("局域网播放端口参数无效", EXIT.INTERNAL);
    }
    rangeStart = explicit;
  }
  const ports: number[] = [];
  for (let i = 0; i < attempts; i++) {
    const port = rangeStart + i;
    if (port > 65535) break;
    ports.push(port);
  }
  if (ports.length === 0) throw new AppError("局域网播放端口参数无效", EXIT.INTERNAL);
  return { ports, rangeStart: ports[0]!, rangeEnd: ports[ports.length - 1]! };
}

async function diagnoseSafe(
  diagnose: (input: { ports: readonly number[]; platform: NodeJS.Platform }) => Promise<LanPortOccupant[] | null>,
  ports: readonly number[],
  platform: NodeJS.Platform,
): Promise<LanPortOccupant[] | null> {
  try {
    return await diagnose({ ports, platform });
  } catch {
    // 诊断失败静默降级, 不阻塞固定范围继续尝试/最终报错。
    return null;
  }
}

/**
 * 启动内嵌服务 (ADR 0012 / ADR 0022)。
 *
 * 端口只走固定范围: 默认 48620–48639 顺序尝试, 尽量总是用 48620 让手机既有地址可用;
 * 不再回退系统随机/临时端口。某个候选端口 EADDRINUSE/EACCES 时做一次有界只读诊断:
 * 若确认是旧 Kura 进程 (非当前/父祖先/系统 PID), 先优雅后强制结束它, 再从范围第一个
 * 端口 (优先 48620) 重试并验证可正常监听; 非 Kura/未知进程与系统保留端口绝不结束,
 * 只给清晰诊断。token 鉴权/白名单/只读边界不变。
 */
export async function startLanServer(
  rt: Runtime,
  options: StartLanServerOptions,
): Promise<LanServerInfo> {
  if (!options.token) throw new AppError("手机播放缺少访问 token", EXIT.INTERNAL);
  // 先把 ffmpeg/ffprobe 探测一遍 (同步最多几秒), 别把首屏请求卡在探测上。
  detectTranscodeTools();
  // 可选硬编探测在后台跑, 不 await: 首次播放可能先用软件, 探测完成后后续会话再用硬编。
  if (rt.settings?.lanHardwareTranscode === true) warmLanHardwareTranscode(true);
  const plan = planFixedPorts(options);
  const host = options.host ?? "0.0.0.0";
  const token = options.token;
  const listenImpl = options.listen ?? listen;
  const platform = options.platform ?? process.platform;
  const allowTerminate = options.allowTerminateOldKura !== false;
  const selfPid = options.selfPid ?? process.pid;
  const cleanupTimeouts = resolveLanCleanupTimeouts(options.cleanup);
  const diagnose =
    options.diagnosePortOccupancy ??
    ((input: { ports: readonly number[]; platform: NodeJS.Platform }) =>
      diagnoseWindowsLanPortOccupancy({
        ports: input.ports,
        platform: input.platform,
        timeoutMs: cleanupTimeouts.diagnoseTimeoutMs,
      }));
  const terminateOldKura =
    options.terminateOldKura ??
    ((target: OldKuraCleanupTarget, context: TerminateLanProcessContext) =>
      terminateLanProcess(target.pid, {
        platform: context.platform,
        processName: target.processName,
        commandTimeoutMs: context.commandTimeoutMs,
        gracefulTimeoutMs: context.gracefulTimeoutMs,
        forceTimeoutMs: context.forceTimeoutMs,
        pollIntervalMs: context.pollIntervalMs,
      }));

  const createLanHttpServer = (): Server =>
    createServer((req, res) => {
      void handleLanRequest(rt, token, req, res).catch(() => {
        if (!res.headersSent) sendText(res, 500, "internal error", req.method === "HEAD");
        else res.destroy();
      });
    });

  const succeed = (server: Server, boundPort: number): LanServerInfo => {
    let address: ReturnType<Server["address"]> = null;
    try {
      address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : boundPort;
      const addresses = localIPv4Addresses();
      const built = buildLanUrls(actualPort, token, addresses);
      let closed = false;
      const close = (): Promise<void> => {
        if (closed) return Promise.resolve();
        closed = true;
        // 服务关了就别留孤儿 HLS 预取 ffmpeg / 定时器
        cancelAllHlsWork();
        return new Promise((resolveClose) => {
          let settled = false;
          const done = (): void => {
            if (settled) return;
            settled = true;
            resolveClose();
          };
          try {
            server.close(done);
          } catch {
            done();
          }
          (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
          (server as Server & { closeIdleConnections?: () => void }).closeIdleConnections?.();
        });
      };
      return { port: actualPort, urls: built.urls, hasLanAddress: built.hasLanAddress, close };
    } catch (err) {
      discardServer(server);
      throw err;
    }
  };

  let lastCode: string | undefined;
  let cleanupRounds = 0;
  // undefined = 还没诊断过; null = 诊断失败/不可用; 数组 = 最近一次诊断结果。
  let latestOccupants: LanPortOccupant[] | null | undefined;
  let index = 0;

  while (index < plan.ports.length) {
    const port = plan.ports[index]!;
    const server = createLanHttpServer();
    let listenError: unknown = null;
    try {
      await listenImpl(server, port, host);
    } catch (err) {
      listenError = err;
    }
    if (listenError === null) {
      return succeed(server, port);
    }

    lastCode = errorCode(listenError) ?? lastCode;
    discardServer(server);
    if (lastCode !== "EADDRINUSE" && lastCode !== "EACCES") throw listenError;

    if (cleanupRounds < 1) {
      cleanupRounds += 1;
      const occupants = await diagnoseSafe(diagnose, plan.ports, platform);
      latestOccupants = occupants;
      if (occupants && occupants.length > 0) {
        // 只有存在可能是 Kura 的候选时才收集父/祖先进程链 (Windows 上有界), 避免每次冲突都耗时。
        const hasKuraCandidate = occupants.some((occupant) => occupant.kind === "kura");
        const protectedPids =
          options.protectedPids ??
          (hasKuraCandidate
            ? await collectProtectedPids({
                selfPid,
                parentPid: options.parentPid ?? process.ppid,
                platform,
                timeoutMs: cleanupTimeouts.diagnoseTimeoutMs,
              })
            : [selfPid, process.ppid]);
        const decision = decideOldKuraCleanup({
          occupants,
          selfPid,
          protectedPids,
          allowTerminate,
        });
        if (decision.refused.length > 0) {
          const first = decision.refused[0]!;
          throw new AppError(
            buildOldKuraCleanupFailureMessage({ targets: decision.refused, reason: first.reason }),
            EXIT.RETRYABLE,
            {
              rangeStart: plan.rangeStart,
              rangeEnd: plan.rangeEnd,
              ...(lastCode ? { code: lastCode } : {}),
              pids: decision.refused.map((target) => target.pid),
            },
          );
        }
        if (decision.targets.length > 0) {
          const failures: Array<{ target: OldKuraCleanupTarget; result: TerminateLanProcessResult }> = [];
          for (const target of decision.targets) {
            let result: TerminateLanProcessResult;
            try {
              result = await terminateOldKura(target, {
                platform,
                processName: target.processName,
                commandTimeoutMs: cleanupTimeouts.commandTimeoutMs,
                gracefulTimeoutMs: cleanupTimeouts.gracefulTimeoutMs,
                forceTimeoutMs: cleanupTimeouts.forceTimeoutMs,
                pollIntervalMs: cleanupTimeouts.pollIntervalMs,
              });
            } catch {
              result = { pid: target.pid, ok: false, method: "none", reason: "failed" };
            }
            if (!result.ok) failures.push({ target, result });
          }
          if (failures.length > 0) {
            throw new AppError(
              buildOldKuraCleanupFailureMessage({
                targets: failures.map((failure) => failure.target),
                reason: "terminate-failed",
                detail: failures[0]!.result.reason ?? "failed",
              }),
              EXIT.RETRYABLE,
              {
                rangeStart: plan.rangeStart,
                rangeEnd: plan.rangeEnd,
                ...(lastCode ? { code: lastCode } : {}),
                pids: failures.map((failure) => failure.target.pid),
              },
            );
          }
          // 旧 Kura 已退出: 丢弃旧诊断, 从固定范围的第一个端口 (优先 48620) 重试并验证能监听。
          latestOccupants = undefined;
          index = 0;
          continue;
        }
      }
    }
    index += 1;
  }

  if (latestOccupants === undefined) {
    latestOccupants = await diagnoseSafe(diagnose, plan.ports, platform);
  }
  const occupants = latestOccupants ?? [];
  const message = buildLanStartFailureMessage({
    rangeStart: plan.rangeStart,
    rangeEnd: plan.rangeEnd,
    lastCode,
    occupants,
    platform,
    cleanupAttempted: cleanupRounds > 0,
  });
  throw new AppError(message, EXIT.RETRYABLE, {
    startPort: plan.rangeStart,
    attempts: plan.ports.length,
    ...(lastCode ? { code: lastCode } : {}),
    ...(occupants.length > 0
      ? {
          occupants: occupants.map((occupant) => ({
            pid: occupant.pid,
            ports: occupant.ports,
            processName: occupant.processName,
            kind: occupant.kind,
          })),
        }
      : {}),
  });
}

function sendText(res: ServerResponse, status: number, text: string, head = false): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
  });
  res.end(head ? undefined : body);
}

function sendJson(res: ServerResponse, status: number, data: unknown, head = false): void {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
  });
  res.end(head ? undefined : body);
}

function sendHtml(res: ServerResponse, html: string, head = false): void {
  const body = Buffer.from(html, "utf8");
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      // media-src 要允许 blob: —— MSE 转码播放把 MediaSource 挂成 blob URL 喂给 <video>;
      // worker-src 单独放开 'self': script-src 只有 'unsafe-inline', 否则 /sw.js 注册会被 CSP 拦下
      "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; worker-src 'self'; connect-src 'self'",
  });
  res.end(head ? undefined : body);
}

/** 流式读块大小: 256KB–1MB 之间, 兼顾并发内存与拖动时的吞吐。 */
const STREAM_HIGH_WATER_MARK = 512 * 1024;

function headerText(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.join(", ");
  return value;
}

function conditionalHeadersFromRequest(req: IncomingMessage): LanConditionalHeaders {
  return {
    ifNoneMatch: headerText(req.headers["if-none-match"]),
    ifModifiedSince: headerText(req.headers["if-modified-since"]),
    ifRange: headerText(req.headers["if-range"]),
    range: headerText(req.headers.range),
  };
}

async function streamFile(
  res: ServerResponse,
  path: string,
  start?: number,
  end?: number,
): Promise<void> {
  // 先把 headers 推出去并关掉 Nagle, 避免小包等待与浏览器/播放器迟迟不开始拉流。
  res.socket?.setNoDelay(true);
  res.flushHeaders();
  const stream = start === undefined
    ? createReadStream(path, { highWaterMark: STREAM_HIGH_WATER_MARK })
    : createReadStream(path, { start, end, highWaterMark: STREAM_HIGH_WATER_MARK });
  const destroy = (): void => {
    stream.destroy();
  };
  res.on("close", destroy);
  try {
    await pipeline(stream, res);
  } catch {
    // 客户端断开 / 读盘失败: pipeline 已销毁流, 这里只收尾。
    stream.destroy();
  } finally {
    res.off("close", destroy);
  }
}

/** ffmpeg 退出前 stderr 的最后一行 (截短), 用于 500 文本诊断。 */
function lastStderrLine(tail: string): string {
  const lines = tail.trim().split(/\r?\n/).filter((line) => line.trim() !== "");
  const last = lines.length > 0 ? lines[lines.length - 1]! : "";
  return last.trim().slice(-180);
}

/**
 * 把 ffmpeg stdout 流式 pipe 到 HTTP 响应 (转码与重封装共用)。
 * - 不落盘、不缓存整段; 客户端断开/请求中止时立刻杀子进程 (避免僵尸 ffmpeg 空转 CPU)。
 * - 没向客户端写过任何字节前失败 → 还能回干净的 503/500 文本; 写过就只能 end。
 * - onRelease 只会被调用一次 (成功退出/失败/spawn 抛错都释放并发名额)。
 */
function streamFfmpegResponse(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  ffmpeg: string;
  args: string[];
  headers: Record<string, string>;
  failureLabel: string;
  failureMessage: string;
  onRelease: () => void;
  /** 硬编主尝试失败时回退的软件参数; 只在尚未向客户端写过任何字节时同请求重试。 */
  fallbackArgs?: string[];
  /** 主尝试失败 (探测假阳性/运行期硬编失败) 通知调用方禁用硬编; 只调一次。 */
  onHardwareFailure?: () => void;
}): void {
  const { req, res, headers } = opts;
  let child: ReturnType<typeof spawn> | null = null;
  let headersWritten = false;
  let bytesWritten = 0;
  let stderrTail = "";
  let finished = false;
  let usedFallback = false;
  let hardwareFailureNotified = false;

  const killChild = (): void => {
    const current = child;
    if (!current || current.exitCode !== null || current.signalCode !== null) return;
    try {
      current.kill("SIGKILL");
    } catch {
      // 已退出
    }
  };
  const releaseChild = (target: ReturnType<typeof spawn>): void => {
    try {
      target.stdout?.pause();
      target.stdout?.removeAllListeners("data");
      target.stdout?.destroy();
      target.stderr?.removeAllListeners("data");
      target.stderr?.destroy();
    } catch {
      // ignore
    }
  };
  // 客户端断开 / 取消 / 响应出错: 杀掉 ffmpeg, 不留下空转的转码/重封装进程
  const onResponseClose = (): void => {
    if (!res.writableEnded) killChild();
  };
  const onDrain = (): void => {
    child?.stdout?.resume();
  };
  res.on("close", onResponseClose);
  res.on("error", killChild);
  res.on("drain", onDrain);
  req.on("aborted", killChild);

  const cleanup = (): void => {
    res.off("close", onResponseClose);
    res.off("error", killChild);
    res.off("drain", onDrain);
    req.off("aborted", killChild);
  };

  const finishSuccess = (): void => {
    if (finished) return;
    finished = true;
    cleanup();
    opts.onRelease();
    if (!headersWritten) {
      if (bytesWritten === 0) {
        // 起点落在文件末尾之类: 没有可播内容, 回空 200 让客户端自行收尾
        res.writeHead(200, headers);
        res.end();
        return;
      }
      const tail = lastStderrLine(stderrTail);
      sendText(res, 500, tail ? `${opts.failureLabel}: ${tail}` : opts.failureMessage, false);
      return;
    }
    if (!res.writableEnded) res.end();
  };

  const finishFailure = (): void => {
    if (finished) return;
    finished = true;
    cleanup();
    opts.onRelease();
    if (!headersWritten) sendText(res, 503, "无法启动 ffmpeg", false);
    else if (!res.writableEnded) res.end();
  };

  const finishFailedBeforeData = (spawnError: boolean): void => {
    if (finished) return;
    finished = true;
    cleanup();
    opts.onRelease();
    if (headersWritten) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (spawnError) {
      sendText(res, 503, "无法启动 ffmpeg", false);
      return;
    }
    const tail = lastStderrLine(stderrTail);
    sendText(res, 500, tail ? `${opts.failureLabel}: ${tail}` : opts.failureMessage, false);
  };

  const handleAttemptFailure = (isFallback: boolean, spawnError: boolean): void => {
    if (finished) return;
    if (!isFallback && !hardwareFailureNotified) {
      hardwareFailureNotified = true;
      opts.onHardwareFailure?.();
    }
    // 只重试一次, 且只在尚未给客户端发出任何内容 (没写响应头/字节) 时同请求回退软件,
    // 不把软件输出拼到半截硬编流后面。
    if (!isFallback && opts.fallbackArgs && !usedFallback && !headersWritten && bytesWritten === 0) {
      usedFallback = true;
      stderrTail = "";
      spawnAttempt(opts.fallbackArgs, true);
      return;
    }
    if (!headersWritten && bytesWritten === 0) {
      finishFailedBeforeData(spawnError);
      return;
    }
    finishFailure();
  };

  const spawnAttempt = (args: string[], isFallback: boolean): void => {
    let spawned: ReturnType<typeof spawn>;
    try {
      spawned = spawn(opts.ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch {
      handleAttemptFailure(isFallback, true);
      return;
    }
    child = spawned;
    spawned.stdout?.on("data", (chunk: Buffer) => {
      if (child !== spawned || finished) return;
      if (res.destroyed) {
        killChild();
        return;
      }
      bytesWritten += chunk.byteLength;
      if (!headersWritten) {
        headersWritten = true;
        res.socket?.setNoDelay(true);
        res.writeHead(200, headers);
      }
      // 写不进去就暂停读 ffmpeg stdout, 靠 backpressure 压住产出速度
      if (!res.write(chunk)) spawned.stdout?.pause();
    });
    spawned.stderr?.on("data", (chunk: Buffer) => {
      if (child !== spawned) return;
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-800);
    });
    spawned.on("error", () => {
      if (child !== spawned) return;
      child = null;
      releaseChild(spawned);
      handleAttemptFailure(isFallback, true);
    });
    spawned.on("close", (code) => {
      if (child !== spawned) return;
      child = null;
      releaseChild(spawned);
      if (code === 0) finishSuccess();
      else handleAttemptFailure(isFallback, false);
    });
  };

  spawnAttempt(opts.args, false);
}

/**
 * 按需转码流: 用系统 ffmpeg 现转 H.264/AAC fMP4 并流式 pipe 给客户端。
 * - 不落盘、不缓存整段; 客户端断开/请求中止时立刻杀子进程 (避免僵尸 ffmpeg 空转 CPU)。
 * - 并发上限 MAX_CONCURRENT_TRANSCODES, 超出 503。
 * - 没向客户端写过任何字节前失败 → 还能回干净的 503/500 文本; 写过就只能 end。
 */
async function handleTranscodeRequest(
  rt: Runtime,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  fileId: number | null,
  head: boolean,
): Promise<void> {
  const mode = parseLanStreamMode(url.searchParams.get("mode"));
  if (mode === "copy") {
    await handleCopyStreamRequest(rt, url, req, res, fileId, head);
    return;
  }
  if (mode === "invalid") {
    sendText(res, 400, "不支持的播放模式", head);
    return;
  }
  const tools = detectTranscodeTools();
  if (!tools.ffmpeg) {
    sendText(res, 503, "电脑端未找到 ffmpeg，无法转码播放", head);
    return;
  }
  const ffmpegPath = tools.ffmpeg;
  const path = fileId === null ? null : resolveRegisteredVideoPath(rt, fileId);
  if (!path) {
    sendText(res, 404, "not found", head);
    return;
  }
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      sendText(res, 404, "not found", head);
      return;
    }
  } catch {
    sendText(res, 404, "not found", head);
    return;
  }
  if (head) {
    res.writeHead(200, LAN_TRANSCODE_HEADERS);
    res.end();
    return;
  }
  if (activeTranscodes >= MAX_CONCURRENT_TRANSCODES) {
    sendText(res, 503, "转码任务已满，请稍后重试", head);
    return;
  }
  // 先占坑再 await: 否则并发请求会在探测阶段全部越过上限检查
  activeTranscodes++;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    activeTranscodes = Math.max(0, activeTranscodes - 1);
  };

  const sessionId = parseLanSessionId(url.searchParams.get("session"));
  let args: string[];
  let fallbackArgs: string[] | undefined;
  let hardware: HardwareEncoder | null = null;
  try {
    const probe = await probeMedia(path);
    const startSec = clampTranscodeStart(url.searchParams.get("start"), probe?.durationSec ?? null);
    hardware =
      rt.settings?.lanHardwareTranscode === true ? selectHardwareEncoder(ffmpegPath) : null;
    args = buildTranscodeArgs({
      inputPath: path,
      startSec,
      width: probe?.width ?? null,
      hardware,
    });
    fallbackArgs = hardware
      ? buildTranscodeArgs({
          inputPath: path,
          startSec,
          width: probe?.width ?? null,
          hardware: null,
        })
      : undefined;
  } catch {
    release();
    if (!res.headersSent) sendText(res, 503, "无法启动 ffmpeg", false);
    else res.destroy();
    return;
  }
  if (fileId !== null) updateLanSession(sessionId, fileId, "transcode", hardware, false);
  streamFfmpegResponse({
    req,
    res,
    ffmpeg: ffmpegPath,
    args,
    headers: LAN_TRANSCODE_HEADERS,
    failureLabel: "转码失败",
    failureMessage: "转码失败，请重试或改用外部播放器。",
    onRelease: release,
    fallbackArgs,
    onHardwareFailure: hardware
      ? () => {
          markHardwareEncoderFailed(ffmpegPath, hardware);
          if (fileId !== null) updateLanSession(sessionId, fileId, "transcode", null, true);
        }
      : undefined,
  });
}

/**
 * 直连 H.264/AAC MP4 的「只重封装不重编码」流 (mode=copy):
 * ffmpeg `-c:v copy -c:a copy` 从 <=start 的关键帧开始重封装 fMP4, 画质与源一致。
 * 响应头 X-Kura-Stream-Offset 告诉客户端流内容实际从原视频第几秒开始 (MSE offset)。
 * 只对 directPlay 且 copyCodecs 可用的文件开放; 其它 415/404 明文拒绝。
 * 并发名额与转码共用 MAX_CONCURRENT_TRANSCODES, 客户端断开同样立刻 kill。
 */
async function handleCopyStreamRequest(
  rt: Runtime,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  fileId: number | null,
  head: boolean,
): Promise<void> {
  const tools = detectTranscodeTools();
  if (!tools.ffmpeg) {
    sendText(res, 503, "电脑端未找到 ffmpeg，无法使用原文件缓冲播放", head);
    return;
  }
  if (!tools.ffprobe) {
    sendText(res, 415, "电脑端缺少 ffprobe，无法读取关键帧，请改用普通播放", head);
    return;
  }
  const path = fileId === null ? null : resolveRegisteredVideoPath(rt, fileId);
  if (!path) {
    sendText(res, 404, "not found", head);
    return;
  }
  let size: number;
  let mtimeMs: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      sendText(res, 404, "not found", head);
      return;
    }
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch {
    sendText(res, 404, "not found", head);
    return;
  }
  const probe = await probeMedia(path);
  if (!probe || !classifyDirectPlay(probe, path) || !buildCopyCodecs(probe, path)) {
    sendText(res, 415, "该文件不支持原文件重封装缓冲，请改用普通播放", head);
    return;
  }
  const startSec = clampTranscodeStart(url.searchParams.get("start"), probe.durationSec);
  // 从头播 (start<=0) 永远从关键帧 0 起, 不需要全片关键帧扫描:
  // 网页直连 H.264 冷启动/重播因此不等待 ffprobe 扫完整个文件, 也不因扫描失败而无法起播。
  // 非零续播/seek 才需要真实关键帧索引; 阶段 2 HLS 的分段索引仍走 getKeyframeIndex 原列表。
  let kf = 0;
  if (startSec > 0) {
    const keyframes = await getKeyframeIndex(tools.ffprobe, path, size, mtimeMs);
    if (!keyframes) {
      sendText(res, 415, "无法读取原文件关键帧，请改用普通播放", head);
      return;
    }
    // 非零原始 PTS 的源: 关键帧绝对时间减去容器格式起点后再与相对 startSec 比较,
    // 否则会误回退到 0, 响应偏移与客户端定位都不准确。
    const relativeKeyframes = normalizeKeyframePts(
      keyframes,
      probe.formatStartTime ?? probe.videoStartTime ?? null,
    );
    kf = pickKeyframe(relativeKeyframes, startSec);
  }
  const offsetHeader = formatStreamOffset(kf);
  const headers: Record<string, string> = {
    ...LAN_TRANSCODE_HEADERS,
    "X-Kura-Stream-Offset": offsetHeader,
  };
  if (head) {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  if (activeTranscodes >= MAX_CONCURRENT_TRANSCODES) {
    sendText(res, 503, "转码任务已满，请稍后重试", head);
    return;
  }
  activeTranscodes++;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    activeTranscodes = Math.max(0, activeTranscodes - 1);
  };
  const args = buildCopyArgs({ inputPath: path, startSec: kf });
  if (fileId !== null) {
    updateLanSession(parseLanSessionId(url.searchParams.get("session")), fileId, "copy", null, false);
  }
  streamFfmpegResponse({
    req,
    res,
    ffmpeg: tools.ffmpeg,
    args,
    headers,
    failureLabel: "重封装失败",
    failureMessage: "重封装失败，请重试或改用外部播放器。",
    onRelease: release,
  });
}

/**
 * HLS 播放列表 (ADR 0016 / 0018): `GET /hls/:fileId/index.m3u8?token=...`。
 * 分段计划真正由关键帧/帧率派生 (而非简单 ceil(duration/4)), 所以 EXTINF 与尾段
 * 和实际连续编码器切出来的段一致。HEAD 只给 playlist, 不启动任何转码会话。
 * GET 拿到 playlist 后按预取窗口启动/续推单会话预读 (开头 HLS_PLAYLIST_PREFETCH_SEGMENTS 段), 让起播尽快建立领先。
 */
async function handleHlsPlaylistRequest(
  rt: Runtime,
  url: URL,
  token: string,
  res: ServerResponse,
  fileId: number | null,
  head: boolean,
): Promise<void> {
  const tools = detectTranscodeTools();
  if (!tools.ffmpeg || !tools.ffprobe) {
    sendText(res, 503, "电脑端未找到 ffmpeg/ffprobe，无法转码播放", head);
    return;
  }
  const path = fileId === null ? null : resolveRegisteredVideoPath(rt, fileId);
  if (!path) {
    sendText(res, 404, "not found", head);
    return;
  }
  let size: number;
  let mtimeMs: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      sendText(res, 404, "not found", head);
      return;
    }
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch {
    sendText(res, 404, "not found", head);
    return;
  }
  const probe = await probeMedia(path);
  const duration = probe?.durationSec ?? null;
  if (!probe || typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
    sendText(res, 400, "无法读取视频时长，无法转码播放", head);
    return;
  }
  const plan = await resolveHlsSegmentPlan(path, size, mtimeMs, probe);
  const playlist = buildHlsPlaylistFromPlan(token, plan);
  const body = Buffer.from(playlist, "utf8");
  res.writeHead(200, {
    ...LAN_HLS_PLAYLIST_HEADERS,
    "Content-Length": String(body.byteLength),
  });
  res.end(head ? undefined : body);
  if (head || fileId === null) return;
  const identity = hlsFileIdentity(fileId, size, mtimeMs);
  touchHlsActivity(identity);
  // 可选续播/非零起点提示: 只影响服务端从哪一段开始预取, 不改变播放列表的完整 VOD 时间轴,
  // 也不改变分片 URL/绝对时间戳; 旧客户端不带 start 时仍从片头开始预取。
  const startSec = clampTranscodeStart(url.searchParams.get("start"), duration);
  const startIndex = pickHlsStartSegmentIndex(plan.segments, startSec);
  const lastAllowed = Math.min(plan.segments.length - 1, startIndex + HLS_PLAYLIST_PREFETCH_SEGMENTS - 1);
  const sessionId = parseLanSessionId(url.searchParams.get("session"));
  const encoder = head
    ? null
    : resolveHlsEncoder({
        sessionId,
        fileId,
        mode: plan.mode,
        hardwareEnabled: rt.settings?.lanHardwareTranscode === true,
        ffmpeg: tools.ffmpeg,
      });
  const encoderKey = encoder ? encoder.id : "software";
  const cacheIdentity = hlsCacheIdentity(fileId, size, mtimeMs, plan.mode, encoderKey);
  const existing = hlsSessions.find(
    (rec) =>
      rec.cacheIdentity === cacheIdentity &&
      !rec.session.finished &&
      !rec.session.cancelled &&
      rec.session.startIndex <= startIndex &&
      startIndex <= rec.session.endIndex &&
      (rec.session.startIndex === startIndex || startIndex <= rec.session.lastEmittedIndex + 1),
  );
  if (existing) {
    existing.session.allowThrough(lastAllowed);
    updateLanSession(
      sessionId,
      fileId,
      plan.mode,
      existing.encoder,
      !existing.encoder && existing.hardwareAttempted,
    );
    return;
  }
  startHlsContinuousSession({
    fileId,
    size,
    mtimeMs,
    path,
    probe,
    plan,
    startIndex,
    allowedThrough: lastAllowed,
    encoder,
    sessionId,
  });
}

/**
 * 等一个连续会话产出指定分片的结果, 同时盯客户端断开:
 * 断开时立刻取消本请求; 如果这会话已没有任何等待者, 立即 stop 释放子进程,
 * 不等下一次空闲超时 (不同播放端还有请求在等时不会误杀)。
 */
function awaitHlsSegment(
  session: HlsContinuousSession,
  index: number,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<HlsSegmentOutcome> {
  if (res.destroyed || res.writableEnded || req.destroyed) {
    if (session.waitingCount === 0 && !session.finished) session.stop();
    return Promise.resolve({ ok: false, reason: "cancelled" });
  }
  return new Promise<HlsSegmentOutcome>((resolve) => {
    let done = false;
    const finish = (outcome: HlsSegmentOutcome): void => {
      if (done) return;
      done = true;
      res.off("close", onResClose);
      res.off("error", onResError);
      req.off("aborted", onAbort);
      resolve(outcome);
    };
    const { promise, cancel } = session.waitFor(index, HLS_SEGMENT_WAIT_TIMEOUT_MS);
    const abort = (): void => {
      cancel();
      if (session.waitingCount === 0 && !session.finished) session.stop();
      finish({ ok: false, reason: "cancelled" });
    };
    const onResClose = (): void => {
      if (!res.writableEnded) abort();
    };
    const onResError = (): void => abort();
    const onAbort = (): void => abort();
    res.on("close", onResClose);
    res.on("error", onResError);
    req.on("aborted", onAbort);
    promise.then((outcome) => finish(outcome));
  });
}

/**
 * HLS 分片: `GET /hls/:fileId/seg/:index.ts?token=...`。
 * 先看内存 LRU (命中立即返回, 不发新 ffmpeg); 未命中就找覆盖该段的连续会话
 * (顺序播放复用同一个 ffmpeg), 没有则从该段按需重建会话 (跳转/重启)。
 * 同一段多个并发请求共享同一等待者, 只有完整段才写缓存/回客户端, 绝不发半成品。
 */
async function handleHlsSegmentRequest(
  rt: Runtime,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  fileId: number | null,
  index: number | null,
  head: boolean,
): Promise<void> {
  if (fileId === null) {
    sendText(res, 404, "not found", head);
    return;
  }
  if (index === null) {
    sendText(res, 400, "bad segment index", head);
    return;
  }
  const tools = detectTranscodeTools();
  if (!tools.ffmpeg) {
    sendText(res, 503, "电脑端未找到 ffmpeg，无法转码播放", head);
    return;
  }
  const path = resolveRegisteredVideoPath(rt, fileId);
  if (!path) {
    sendText(res, 404, "not found", head);
    return;
  }
  let size: number;
  let mtimeMs: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      sendText(res, 404, "not found", head);
      return;
    }
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch {
    sendText(res, 404, "not found", head);
    return;
  }
  const probe = await probeMedia(path);
  const duration = probe?.durationSec ?? null;
  if (!probe || typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
    sendText(res, 400, "无法读取视频时长，无法转码播放", head);
    return;
  }
  const plan = await resolveHlsSegmentPlan(path, size, mtimeMs, probe);
  if (res.destroyed || req.destroyed) return;
  if (index >= plan.segments.length) {
    sendText(res, 404, "not found", head);
    return;
  }
  const identity = hlsFileIdentity(fileId, size, mtimeMs);
  const sessionId = parseLanSessionId(url.searchParams.get("session"));
  const resolvedEncoder = head
    ? null
    : resolveHlsEncoder({
        sessionId,
        fileId,
        mode: plan.mode,
        hardwareEnabled: rt.settings?.lanHardwareTranscode === true,
        ffmpeg: tools.ffmpeg,
      });
  const cacheIdentity = hlsCacheIdentity(
    fileId,
    size,
    mtimeMs,
    plan.mode,
    resolvedEncoder ? resolvedEncoder.id : "software",
  );
  const key = hlsCacheKey(
    fileId,
    size,
    mtimeMs,
    index,
    plan.mode,
    resolvedEncoder ? resolvedEncoder.id : "software",
  );
  const cached = getCachedHlsSegment(key);
  if (head) {
    if (cached) {
      res.writeHead(200, {
        ...LAN_HLS_SEGMENT_HEADERS,
        "Content-Length": String(cached.byteLength),
      });
    } else {
      res.writeHead(200, LAN_HLS_SEGMENT_HEADERS);
    }
    res.end();
    return;
  }
  touchHlsActivity(identity);
  if (cached) {
    // 若同一播放会话仍在，顺带推进预读窗口; 不在也不为一个缓存命中重新起进程。
    const live = hlsSessions.find(
      (rec) => rec.cacheIdentity === cacheIdentity && !rec.session.finished && !rec.session.cancelled,
    );
    if (live) live.session.allowThrough(index + HLS_PREFETCH_AHEAD);
    res.writeHead(200, {
      ...LAN_HLS_SEGMENT_HEADERS,
      "Content-Length": String(cached.byteLength),
    });
    res.end(cached);
    return;
  }
  let record = ensureHlsSessionForSegment({
    fileId,
    size,
    mtimeMs,
    path,
    probe,
    plan,
    index,
    allowedThrough: index + HLS_PREFETCH_AHEAD,
    encoder: resolvedEncoder,
    sessionId,
  });
  if (!record) {
    sendText(res, 503, "HLS 转码并发已满，请稍后重试", head);
    return;
  }
  record.session.allowThrough(index + HLS_PREFETCH_AHEAD);
  // 在等待前把允许预读窗口推进到当前段 + 预读前瞻。
  let outcome = await awaitHlsSegment(record.session, index, req, res);
  if (res.destroyed || res.writableEnded || req.destroyed) {
    if (record.session.waitingCount === 0 && !record.session.finished) record.session.stop();
    return;
  }
  // 硬编已经产出过完整分段后才失败: 不在旧会话/半截流上继续拼, 从同一段序号安全重建软件会话;
  // 全局已 markHardwareEncoderFailed, 重建会选 libx264, 且只会重试这一次。
  if (
    !outcome.ok &&
    outcome.reason === "failed" &&
    record.hardwareAttempted &&
    !record.session.fallbackAttempted &&
    !res.destroyed &&
    !res.writableEnded &&
    !req.destroyed
  ) {
    const retryRecord = ensureHlsSessionForSegment({
      fileId,
      size,
      mtimeMs,
      path,
      probe,
      plan,
      index,
      allowedThrough: index + HLS_PREFETCH_AHEAD,
      encoder: null,
      sessionId,
    });
    if (retryRecord) {
      record = retryRecord;
      record.session.allowThrough(index + HLS_PREFETCH_AHEAD);
      outcome = await awaitHlsSegment(record.session, index, req, res);
      if (res.destroyed || res.writableEnded || req.destroyed) {
        if (record.session.waitingCount === 0 && !record.session.finished) record.session.stop();
        return;
      }
    }
  }
  if (outcome.ok && outcome.body) {
    res.writeHead(200, {
      ...LAN_HLS_SEGMENT_HEADERS,
      "Content-Length": String(outcome.body.byteLength),
    });
    res.end(outcome.body);
    return;
  }
  if (outcome.reason === "empty") {
    // 起点落在文件末尾之类: 没有可播内容, 回空 200 让客户端自行收尾
    res.writeHead(200, LAN_HLS_SEGMENT_HEADERS);
    res.end();
    return;
  }
  if (outcome.reason === "cancelled") {
    sendText(res, 503, "分片转码已取消，请重试", head);
    return;
  }
  if (outcome.reason === "timeout") {
    if (record.session.waitingCount === 0 && !record.session.finished) record.session.stop();
    sendText(res, 504, "分片转码超时，请重试", head);
    return;
  }
  if (outcome.reason === "spawn") {
    sendText(res, 503, "无法启动 ffmpeg", head);
    return;
  }
  if (outcome.reason === "finished") {
    sendText(res, 500, "分片转码提前结束，请重试", head);
    return;
  }
  const tail = lastStderrLine(outcome.stderrTail ?? "");
  sendText(
    res,
    500,
    tail ? `分片转码失败: ${tail}` : "分片转码失败，请重试或改用外部播放器。",
    head,
  );
}

async function handleLanRequest(rt: Runtime, token: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const head = method === "HEAD";
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    sendText(res, 400, "bad request", head);
    return;
  }

  // 公开静态资产 (图标 / sw.js) 在鉴权之前分流: 浏览器取图标、注册 Service Worker
  // 都不会带 query token。只认写死的精确路径, 其余路由照旧先鉴权 —— 没 token 连存在都看不出。
  const publicAsset = findLanPublicAsset(url.pathname);
  if (publicAsset) {
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Length": "0" });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": publicAsset.contentType,
      "Content-Length": String(publicAsset.body.byteLength),
      "Cache-Control": publicAsset.cacheControl,
    });
    res.end(head ? undefined : publicAsset.body);
    return;
  }

  // 先鉴权再路由: 没带 token 的请求看不到任何库内容, 连路由是否存在也看不出来。
  if (!authorizeLanRequest(url, token)) {
    sendText(res, 404, "not found", head);
    return;
  }
  // ADR 0014 唯一写入口: 只放行 POST /playback; 其它路径任何非 GET/HEAD 仍 405。
  if (url.pathname === "/playback") {
    if (method !== "POST") {
      res.writeHead(405, { Allow: "POST", "Content-Length": "0" });
      res.end();
      return;
    }
    await handlePlaybackPost(rt, req, res);
    return;
  }
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Length": "0" });
    res.end();
    return;
  }

  const route = classifyLanRoute(url.pathname);
  if (route.name === "page") {
    sendHtml(res, renderLanPlayerPage(token), head);
    return;
  }
  if (route.name === "manifest") {
    // manifest 里带当前 token 的 start_url, 所以和页面一样要求 token 且禁止缓存
    const body = Buffer.from(JSON.stringify(buildLanManifest(token)), "utf8");
    res.writeHead(200, {
      "Content-Type": LAN_MANIFEST_CONTENT_TYPE,
      "Content-Length": String(body.byteLength),
      "Cache-Control": LAN_MANIFEST_CACHE_CONTROL,
    });
    res.end(head ? undefined : body);
    return;
  }
  if (route.name === "api-items") {
    sendJson(res, 200, await listApi(rt, url), head);
    return;
  }
  if (route.name === "api-item") {
    const detail = await itemApi(rt, url);
    if (!detail) {
      sendJson(res, 404, { error: "条目不存在" }, head);
      return;
    }
    sendJson(res, 200, detail, head);
    return;
  }
  if (route.name === "api-facets") {
    sendJson(res, 200, listLanFacets(rt, url.searchParams), head);
    return;
  }
  if (route.name === "api-capabilities") {
    sendJson(res, 200, transcodeCapabilities(), head);
    return;
  }
  if (route.name === "api-playback-info") {
    const fileId = parseFileId(url.searchParams.get("fileId"));
    if (fileId === null) {
      sendJson(res, 400, { error: "bad fileId" }, head);
      return;
    }
    const path = resolveRegisteredVideoPath(rt, fileId);
    if (!path) {
      sendJson(res, 404, { error: "not found" }, head);
      return;
    }
    const probe = await probeMedia(path);
    sendJson(res, 200, buildLanPlaybackInfo(rt, url, probe), head);
    return;
  }
  if (route.name === "image") {
    const key = (url.searchParams.get("key") ?? "").trim();
    const kind: LanImageKind = url.searchParams.get("kind") === "panorama" ? "panorama" : "cover";
    const found = key ? await resolveItemImagePath(rt, key, kind) : null;
    if (!found) {
      sendText(res, 404, "not found", head);
      return;
    }
    const plan = planLanFileResponse({
      size: found.size,
      mtimeMs: found.mtimeMs,
      contentType: found.contentType,
      headers: conditionalHeadersFromRequest(req),
      allowRanges: false,
    });
    res.writeHead(plan.status, plan.headers);
    if (head || plan.status === 304 || plan.status === 416) {
      res.end();
      return;
    }
    await streamFile(res, found.path);
    return;
  }
  if (route.name === "video") {
    const path = route.id === null ? null : resolveRegisteredVideoPath(rt, route.id);
    if (!path) {
      sendText(res, 404, "not found", head);
      return;
    }
    let size: number;
    let mtimeMs: number;
    try {
      const info = await stat(path);
      if (!info.isFile()) {
        sendText(res, 404, "not found", head);
        return;
      }
      size = info.size;
      mtimeMs = info.mtimeMs;
    } catch {
      sendText(res, 404, "not found", head);
      return;
    }
    const plan = planLanFileResponse({
      size,
      mtimeMs,
      contentType: contentTypeForPath(path),
      headers: conditionalHeadersFromRequest(req),
      allowRanges: true,
    });
    res.writeHead(plan.status, plan.headers);
    if (head || plan.status === 304 || plan.status === 416) {
      res.end();
      return;
    }
    if (plan.status === 206 && plan.range) {
      await streamFile(res, path, plan.range.start, plan.range.end);
      return;
    }
    await streamFile(res, path);
    return;
  }
  if (route.name === "transcode") {
    await handleTranscodeRequest(rt, url, req, res, route.id, head);
    return;
  }
  if (route.name === "hls-playlist") {
    await handleHlsPlaylistRequest(rt, url, token, res, route.id, head);
    return;
  }
  if (route.name === "hls-segment") {
    await handleHlsSegmentRequest(rt, url, req, res, route.id, route.index, head);
    return;
  }
  sendText(res, 404, "not found", head);
}

const HTML_ATTR_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtmlAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ATTR_ESCAPES[ch] ?? ch);
}

/**
 * 渲染播放页: 把 manifest 占位符替换成带当前 token 的地址 (纯函数, 便于单测)。
 * 页面本身只由这里产出, 缓存的是静态模板, 不把 token 拼进任何缓存键。
 */
export function renderLanPlayerPage(token: string): string {
  return LAN_PLAYER_PAGE.replace("__MANIFEST_HREF__", escapeHtmlAttr(lanManifestHref(token)));
}

const LAN_PLAYER_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#090B0F">
<meta name="application-name" content="Kura">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Kura">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="__MANIFEST_HREF__">
<title>Kura 远程播放</title>
<style>
:root {
  color-scheme: dark;
  --bg: #090B0F;
  --surface: #11151C;
  --surface-2: #171C26;
  --text: #F4F6FA;
  --muted: #A2ADBF;
  --faint: #778296;
  --accent: #7C96FF;
  --ink: #0A0D14;
  --ok: #58D39B;
  --warm: #E6B56B;
  --violet: #8E7CF0;
  --rose: #C77D9A;
  --teal: #4FB0C6;
  --sand: #D9C7A3;
  --danger: #FF7B72;
  --line: rgba(244, 246, 250, 0.08);
  --line-strong: rgba(244, 246, 250, 0.14);
  --glass: rgba(17, 21, 28, 0.72);
  --radius-sm: 10px;
  --radius: 16px;
  --radius-lg: 24px;
  --pill: 999px;
  --shadow-1: 0 1px 2px rgba(0, 0, 0, 0.32), 0 8px 24px rgba(0, 0, 0, 0.24);
  --shadow-2: 0 2px 4px rgba(0, 0, 0, 0.36), 0 20px 56px rgba(0, 0, 0, 0.42);
  --font-display: "Space Grotesk", "Inter", "Noto Sans SC", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
  --font-body: "Inter", "Noto Sans SC", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-body);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  min-height: 100vh;
}
body::before {
  content: "";
  position: fixed;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(720px 420px at 18% -8%, rgba(124, 150, 255, 0.12), transparent 65%),
    radial-gradient(560px 360px at 92% 8%, rgba(199, 125, 154, 0.07), transparent 64%);
}
body.modal-open { overflow: hidden; }
button, input { font: inherit; }
button { cursor: pointer; }
a { color: inherit; text-decoration: none; }
::selection { background: rgba(124, 150, 255, 0.32); color: var(--text); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 8px; }
svg { display: block; flex: none; }
/* hidden 属性是布尔语义: 作者样式里的 .sheet{display:flex} / .badge{display:inline-flex}
   会覆盖 UA 的 [hidden]{display:none}, 所以这里必须强制隐藏所有带 hidden 的元素。 */
[hidden] { display: none !important; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }

/* ---------- buttons & controls ---------- */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 16px;
  border-radius: 12px;
  border: 1px solid transparent;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.01em;
  white-space: nowrap;
  transition: transform 180ms ease, background-color 180ms ease, border-color 180ms ease, color 180ms ease;
}
.btn:active { transform: scale(0.97); }
.btn:disabled { opacity: 0.55; cursor: default; }
.btn-primary { background: var(--accent); color: var(--ink); }
.btn-primary:hover { background: rgba(124, 150, 255, 0.88); }
.btn-ghost { background: rgba(244, 246, 250, 0.05); border-color: var(--line); color: var(--text); }
.btn-ghost:hover { background: rgba(244, 246, 250, 0.1); border-color: var(--line-strong); }
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: rgba(244, 246, 250, 0.04);
  color: var(--muted);
  flex: none;
  transition: transform 180ms ease, background-color 180ms ease, color 180ms ease;
}
.icon-btn:hover { background: rgba(244, 246, 250, 0.09); color: var(--text); }
.icon-btn:active { transform: scale(0.96); }
.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 4px;
  border-radius: var(--pill);
  background: var(--accent);
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 0 12px;
  border-radius: var(--pill);
  border: 1px solid var(--line);
  background: rgba(10, 13, 20, 0.55);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  backdrop-filter: blur(8px);
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 12px;
  border-radius: var(--pill);
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--muted);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 180ms ease, border-color 180ms ease, color 180ms ease, transform 180ms ease;
}
.chip:hover { color: var(--text); border-color: var(--line-strong); }
.chip:active { transform: scale(0.97); }
.chip.on { color: var(--text); border-color: rgba(124, 150, 255, 0.55); background: rgba(124, 150, 255, 0.14); }
.chip .n { color: var(--faint); font-size: 12px; font-weight: 500; }
.chip-x { color: var(--faint); font-size: 14px; margin-left: 2px; }
.chip-clear { border-color: transparent; background: transparent; color: var(--accent); padding: 0 8px; }
.chip-clear:hover { color: var(--text); background: rgba(244, 246, 250, 0.06); }

/* ---------- layout ---------- */
.shell {
  position: relative;
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr);
  min-height: 100vh;
}
.rail {
  position: sticky;
  top: 0;
  height: 100vh;
  padding: 28px 20px 20px;
  border-right: 1px solid var(--line);
  background: linear-gradient(180deg, rgba(17, 21, 28, 0.86), rgba(9, 11, 15, 0.9));
  display: flex;
  flex-direction: column;
  gap: 28px;
}
.brand { display: flex; align-items: center; gap: 12px; padding: 0 4px; }
.brand-mark {
  width: 40px;
  height: 40px;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--accent);
  color: var(--ink);
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 700;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3), 0 8px 20px rgba(124, 150, 255, 0.25);
  flex: none;
}
.brand-title { font-family: var(--font-display); font-size: 20px; font-weight: 700; letter-spacing: 0.02em; line-height: 1.2; }
.brand-sub { color: var(--faint); font-size: 12px; margin-top: 2px; }
.rail-nav { display: flex; flex-direction: column; gap: 4px; flex: 1; min-height: 0; overflow-y: auto; scrollbar-width: thin; }
.rail-label { color: var(--faint); font-size: 12px; font-weight: 600; letter-spacing: 0.08em; padding: 20px 12px 8px; }
.nav-item {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: var(--muted);
  font-size: 14px;
  font-weight: 500;
  text-align: left;
  transition: background-color 180ms ease, color 180ms ease;
}
.nav-item:hover { background: rgba(244, 246, 250, 0.06); color: var(--text); }
.nav-item.on { background: rgba(124, 150, 255, 0.14); color: var(--text); }
.nav-item .nav-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-item .nav-n { margin-left: auto; color: var(--faint); font-family: var(--font-display); font-size: 12px; }
.nav-item.on .nav-n { color: var(--accent); }
.rail-foot { border-top: 1px solid var(--line); padding-top: 16px; display: flex; flex-direction: column; gap: 8px; }
.conn { display: flex; align-items: center; gap: 8px; color: var(--text); font-size: 13px; font-weight: 500; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 4px rgba(88, 211, 155, 0.14); flex: none; }
.rail-note { color: var(--faint); font-size: 12px; line-height: 1.5; padding-left: 16px; }

.content { min-width: 0; padding: 24px 40px 56px; }
.topbar { display: flex; align-items: center; gap: 12px; margin-bottom: 32px; }
.m-brand { display: none; }
.search {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  max-width: 560px;
  min-height: 44px;
  padding: 0 16px;
  border-radius: 14px;
  border: 1px solid var(--line);
  background: rgba(17, 21, 28, 0.78);
  color: var(--faint);
  transition: border-color 180ms ease, background-color 180ms ease;
}
.search:focus-within { border-color: rgba(124, 150, 255, 0.55); background: var(--surface); }
.search input {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font-size: 14px;
}
.search input::placeholder { color: var(--faint); }
.search kbd {
  font-family: var(--font-body);
  font-size: 12px;
  color: var(--faint);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 2px 8px;
  background: rgba(244, 246, 250, 0.04);
}
.top-actions { display: flex; align-items: center; gap: 8px; margin-left: auto; }
.lib-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 20px; }
.eyebrow { color: var(--muted); font-size: 12px; font-weight: 600; letter-spacing: 0.08em; margin: 0 0 8px; }
.lib-head h1 { font-family: var(--font-display); font-size: clamp(28px, 3vw, 36px); font-weight: 600; letter-spacing: -0.01em; line-height: 1.1; margin: 0; }
.lib-count { color: var(--faint); font-size: 13px; white-space: nowrap; margin: 0; }
.lib-count strong { color: var(--text); font-family: var(--font-display); font-size: 15px; }
.active-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 24px; }
.active-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 0 12px 0 16px;
  border-radius: var(--pill);
  border: 1px solid rgba(124, 150, 255, 0.32);
  background: rgba(124, 150, 255, 0.1);
  color: var(--text);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 180ms ease, border-color 180ms ease, transform 180ms ease;
}
.active-chip:hover { border-color: rgba(124, 150, 255, 0.55); }
.active-chip:active { transform: scale(0.97); }
.active-chip .chip-x { color: var(--muted); }

/* ---------- poster cards ---------- */
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(212px, 1fr)); gap: 28px 24px; }
.card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  width: 100%;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  border-radius: var(--radius);
  outline: none;
}
.card:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: var(--radius); }
.poster {
  position: relative;
  display: block;
  aspect-ratio: 2 / 3;
  overflow: hidden;
  border-radius: var(--radius);
  border: 1px solid var(--line);
  background: var(--surface-2);
  box-shadow: var(--shadow-1);
  transition: transform 220ms cubic-bezier(0.34, 1.3, 0.64, 1), box-shadow 220ms ease, border-color 220ms ease;
}
.card:hover .poster { transform: translateY(-4px); border-color: var(--line-strong); box-shadow: var(--shadow-2); }
.poster::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 0;
  background:
    radial-gradient(62% 46% at 74% 26%, var(--art-glow), transparent 70%),
    radial-gradient(48% 36% at 20% 78%, rgba(244, 246, 250, 0.08), transparent 70%),
    linear-gradient(168deg, var(--surface-2) 0%, var(--bg) 92%);
}
.poster::after {
  content: "";
  position: absolute;
  width: 70%;
  aspect-ratio: 1;
  right: -24%;
  top: 14%;
  border-radius: 50%;
  border: 1px solid rgba(244, 246, 250, 0.12);
  box-shadow: 0 0 0 24px rgba(244, 246, 250, 0.025), 0 0 0 56px rgba(244, 246, 250, 0.018);
  z-index: 0;
}
.art-a { --art-glow: rgba(124, 150, 255, 0.5); }
.art-b { --art-glow: rgba(199, 125, 154, 0.5); }
.art-c { --art-glow: rgba(88, 211, 155, 0.4); }
.art-d { --art-glow: rgba(230, 181, 107, 0.48); }
.art-e { --art-glow: rgba(142, 124, 240, 0.5); }
.art-f { --art-glow: rgba(79, 176, 198, 0.46); }
.art-g { --art-glow: rgba(217, 199, 163, 0.4); }
.art-h { --art-glow: rgba(162, 173, 191, 0.4); }
.poster-top { position: absolute; inset: 12px 12px auto; display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; z-index: 3; }
.poster-pills { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.pill-watched { min-height: 22px; padding: 0 8px; font-size: 11px; background: rgba(88, 211, 155, 0.18); border-color: rgba(88, 211, 155, 0.42); color: var(--ok); }
/* 破解标记: 深色字压暖底, 在任何海报图上都保持高对比; 与已看/类型/年份分开摆, 不挤顶部一排。 */
.pill-cracked { min-height: 24px; padding: 0 9px; font-size: 12px; font-weight: 700; letter-spacing: 0.02em; background: var(--warm); border-color: var(--warm); color: var(--ink); backdrop-filter: none; white-space: nowrap; }
.poster-flags { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.poster-progress { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; z-index: 4; background: rgba(9, 11, 15, 0.55); pointer-events: none; }
.poster-progress > span { display: block; height: 100%; background: var(--accent); border-radius: 0 2px 2px 0; }
.poster-year { color: rgba(244, 246, 250, 0.7); font-family: var(--font-display); font-size: 12px; font-weight: 600; }
.poster-num {
  position: absolute;
  right: 12px;
  top: 40%;
  z-index: 1;
  font-family: var(--font-display);
  font-size: clamp(56px, 6vw, 76px);
  font-weight: 700;
  line-height: 0.9;
  letter-spacing: -0.04em;
  color: rgba(244, 246, 250, 0.08);
  user-select: none;
}
.poster-img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; z-index: 2; }
.poster-foot {
  position: absolute;
  inset: auto 0 0;
  padding: 56px 16px 16px;
  background: linear-gradient(180deg, transparent, rgba(9, 11, 15, 0.88) 62%);
  z-index: 3;
}
.poster-code { color: rgba(244, 246, 250, 0.72); font-family: var(--font-display); font-size: 12px; font-weight: 600; letter-spacing: 0.08em; margin-bottom: 4px; }
.poster-title {
  font-family: var(--font-display);
  font-size: 19px;
  font-weight: 600;
  line-height: 1.24;
  letter-spacing: -0.01em;
  color: var(--text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.play-hint {
  position: absolute;
  left: 50%;
  top: 46%;
  width: 56px;
  height: 56px;
  margin: -28px 0 0 -28px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(244, 246, 250, 0.92);
  color: var(--ink);
  z-index: 4;
  opacity: 0;
  transform: scale(0.86);
  transition: opacity 180ms ease, transform 200ms cubic-bezier(0.34, 1.4, 0.64, 1);
}
.card:hover .play-hint, .card:focus-visible .play-hint { opacity: 1; transform: scale(1); }
.card-info { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 0 4px; }
.card-title { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.4; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.card-sub { margin: 0; color: var(--faint); font-size: 12px; line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---------- states ---------- */
@keyframes pulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 0.9; } }
@keyframes spin { to { transform: rotate(360deg); } }
.skeleton { pointer-events: none; }
.skeleton .poster { background: var(--surface-2); border: 0; box-shadow: none; animation: pulse 1.4s ease-in-out infinite; }
.skeleton .poster::before, .skeleton .poster::after { display: none; }
.skeleton .card-title, .skeleton .card-sub { display: block; color: transparent; border-radius: 6px; background: var(--surface-2); animation: pulse 1.4s ease-in-out infinite; width: 78%; min-height: 18px; }
.skeleton .card-sub { width: 46%; min-height: 14px; margin-top: 4px; }
.empty {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 40px 20px;
  text-align: center;
  color: var(--muted);
  font-size: 14px;
  line-height: 1.7;
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius);
  background: rgba(17, 21, 28, 0.5);
}
.empty h3 { margin: 0; font-family: var(--font-display); font-size: 16px; font-weight: 600; color: var(--text); }
.empty p { margin: 0; max-width: 420px; }
.empty .btn { margin-top: 8px; }
.banner { margin: 0 0 16px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); color: var(--muted); font-size: 13px; line-height: 1.5; }
.banner.warn { color: var(--warm); border-color: rgba(230, 181, 107, 0.34); background: rgba(230, 181, 107, 0.06); }
.status { color: var(--faint); font-size: 12px; margin: 10px 0 0; text-align: center; }
.status:empty { display: none; }
.status.warn { color: var(--warm); }
.more { width: 100%; margin-top: 20px; }

/* ---------- mobile header ---------- */
.m-chips { display: none; }

/* ---------- filter sheet ---------- */
.scrim { position: fixed; inset: 0; z-index: 40; background: rgba(9, 11, 15, 0.72); backdrop-filter: blur(4px); }
.sheet {
  position: fixed;
  z-index: 50;
  left: 50%;
  bottom: 0;
  transform: translateX(-50%);
  width: 100%;
  max-width: 560px;
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--line);
  border-bottom: 0;
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  box-shadow: var(--shadow-2);
}
.sheet-head { display: flex; align-items: center; justify-content: space-between; padding: 16px 20px 12px; border-bottom: 1px solid var(--line); }
.sheet-head h2 { margin: 0; font-family: var(--font-display); font-size: 20px; font-weight: 600; }
.sheet-body { overflow-y: auto; padding: 16px 20px 8px; display: flex; flex-direction: column; gap: 24px; -webkit-overflow-scrolling: touch; }
.sheet-body::-webkit-scrollbar { width: 6px; }
.sheet-body::-webkit-scrollbar-thumb { background: rgba(244, 246, 250, 0.12); border-radius: var(--pill); }
.fgroup { margin: 0; }
.fgroup h3 { margin: 0 0 12px; font-size: 13px; font-weight: 600; color: var(--muted); display: flex; align-items: center; gap: 8px; }
.fgroup h3 small { color: var(--faint); font-size: 12px; font-weight: 400; }
.chip-row { display: flex; flex-wrap: wrap; gap: 8px; }
.fsearch { width: 100%; min-height: 44px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface-2); color: var(--text); padding: 0 12px; outline: none; }
.fsearch:focus { border-color: rgba(124, 150, 255, 0.55); }
.fsearch::placeholder { color: var(--faint); }
.fempty { color: var(--faint); font-size: 12px; padding: 4px 0; }
.filter-status { text-align: left; margin: 0; }
.sheet-foot { display: flex; gap: 12px; padding: 12px 20px calc(20px + env(safe-area-inset-bottom)); border-top: 1px solid var(--line); background: var(--surface); }
.sheet-foot .btn { flex: 1; }

/* ---------- watch / detail ---------- */
.watch { position: relative; padding: 16px 0 56px; }
.watch-wrap { max-width: 1080px; margin: 0 auto; }
.watch-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
.crumb { color: var(--faint); font-family: var(--font-display); font-size: 13px; letter-spacing: 0.04em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stage {
  position: relative;
  aspect-ratio: 16 / 9;
  border-radius: var(--radius-lg);
  overflow: hidden;
  background: var(--surface-2);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-2);
}
.stage.has-src { background: #000; }
.stage.has-src .stage-art { visibility: hidden; }
.stage-art {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  background:
    radial-gradient(52% 70% at 76% 28%, rgba(230, 181, 107, 0.42), transparent 68%),
    radial-gradient(46% 60% at 18% 74%, rgba(124, 150, 255, 0.36), transparent 70%),
    linear-gradient(160deg, var(--surface-2) 0%, var(--bg) 88%);
}
.stage-bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 1; opacity: 0.9; }
.stage-art::before {
  content: "";
  position: absolute;
  right: 8%;
  top: -18%;
  width: 46%;
  aspect-ratio: 1;
  border-radius: 50%;
  border: 1px solid rgba(244, 246, 250, 0.14);
  box-shadow: 0 0 0 40px rgba(244, 246, 250, 0.03), 0 0 0 96px rgba(244, 246, 250, 0.02);
  z-index: 0;
}
.stage-art::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 2;
  background: linear-gradient(180deg, rgba(9, 11, 15, 0.36) 0%, transparent 28%, transparent 54%, rgba(9, 11, 15, 0.86) 100%);
}
.stage-num {
  position: absolute;
  left: 6%;
  top: 38%;
  z-index: 1;
  font-family: var(--font-display);
  font-size: clamp(96px, 15vw, 190px);
  font-weight: 700;
  line-height: 0.8;
  letter-spacing: -0.05em;
  color: rgba(244, 246, 250, 0.08);
  user-select: none;
}
.stage-title {
  position: absolute;
  left: 6%;
  top: 32%;
  z-index: 3;
  max-width: 54%;
  font-family: var(--font-display);
  font-size: clamp(24px, 4.2vw, 52px);
  font-weight: 600;
  line-height: 1.15;
  letter-spacing: -0.02em;
  color: var(--text);
  text-wrap: balance;
}
.stage video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; display: block; background: transparent; z-index: 1; }
/* 画面手势层: video 之上、顶部胶囊/控制条/中心按钮之下; 整块接管单击/双击/横拖 */
.gesture-layer {
  position: absolute;
  inset: 0;
  z-index: 2;
  touch-action: none;
  -ms-touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
  background: transparent;
}
.stage-top { position: absolute; inset: 16px 16px auto; display: flex; align-items: center; justify-content: space-between; gap: 12px; z-index: 3; pointer-events: none; transition: opacity 200ms ease; }
/* 顶部渐变遮罩: 纯装饰, 保证胶囊文字在亮画面上可读 */
.stage-top::before {
  content: "";
  position: absolute;
  left: -16px;
  right: -16px;
  top: -16px;
  bottom: -24px;
  z-index: -1;
  pointer-events: none;
  background: linear-gradient(180deg, rgba(9, 11, 15, 0.6) 0%, rgba(9, 11, 15, 0.24) 52%, transparent 100%);
}
.live-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--pill);
  background: var(--glass);
  border: 1px solid var(--line);
  font-size: 12px;
  font-weight: 600;
  backdrop-filter: blur(10px);
}
.pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 4px rgba(88, 211, 155, 0.18); flex: none; }
.quality {
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  padding: 0 12px;
  border-radius: var(--pill);
  background: var(--glass);
  border: 1px solid var(--line);
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
  backdrop-filter: blur(10px);
  white-space: nowrap;
}
.player-buffer {
  position: absolute;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 0 12px;
  border-radius: var(--pill);
  background: rgba(9, 11, 15, 0.8);
  border: 1px solid var(--line-strong);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  backdrop-filter: blur(8px);
  pointer-events: none;
}
.spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid rgba(244, 246, 250, 0.25); border-top-color: var(--text); animation: spin 800ms linear infinite; flex: none; }
.player-error {
  position: absolute;
  left: 50%;
  top: 56px;
  transform: translateX(-50%);
  z-index: 5;
  max-width: 82%;
  padding: 10px 16px;
  border-radius: 12px;
  background: rgba(9, 11, 15, 0.84);
  border: 1px solid rgba(230, 181, 107, 0.42);
  color: var(--warm);
  font-size: 13px;
  line-height: 1.5;
  text-align: center;
  pointer-events: none;
}
.center-play {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 64px;
  height: 64px;
  margin: -32px 0 0 -32px;
  border-radius: 50%;
  border: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(244, 246, 250, 0.94);
  color: var(--ink);
  box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3), 0 16px 40px rgba(0, 0, 0, 0.4);
  z-index: 4;
  transition: transform 180ms ease, background-color 180ms ease, opacity 200ms ease;
}
.center-play:hover { transform: scale(1.05); background: var(--text); }
.center-play:active { transform: scale(0.97); }
.controls { position: absolute; inset: auto 0 0; z-index: 3; padding: 0 20px 16px; display: flex; flex-direction: column; gap: 8px; transition: opacity 200ms ease; }
.controls::before { content: ""; position: absolute; left: 0; right: 0; top: -64px; bottom: 0; z-index: -1; pointer-events: none; opacity: 0; background: linear-gradient(180deg, transparent 0%, rgba(9, 11, 15, 0.42) 42%, rgba(9, 11, 15, 0.86) 100%); transition: opacity 200ms ease; }
.stage.has-src .controls::before { opacity: 1; }
/* VidHub 式沉浸: 播放中无操作 3s 后淡出顶部胶囊/控件/中心按钮, 隐藏时不可点; 缓冲/错误/提示/HUD 不受影响 */
.stage.controls-hidden .stage-top,
.stage.controls-hidden .controls,
.stage.controls-hidden .center-play { opacity: 0; pointer-events: none; }
.stage.controls-hidden .controls::before { opacity: 0; }
.timeline { position: relative; height: 20px; display: flex; align-items: center; cursor: pointer; touch-action: none; user-select: none; -webkit-user-select: none; }
.track { position: relative; width: 100%; height: 4px; border-radius: var(--pill); background: rgba(244, 246, 250, 0.18); }
.timeline .buffered { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; border-radius: var(--pill); background: rgba(244, 246, 250, 0.32); }
.timeline .played { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; border-radius: var(--pill); background: var(--accent); }
.timeline .knob {
  position: absolute;
  left: 0%;
  top: 50%;
  width: 16px;
  height: 16px;
  margin: -8px 0 0 -8px;
  border-radius: 50%;
  background: var(--text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 4px 12px rgba(0, 0, 0, 0.4);
}
.ctrl-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.ctrl-group { display: flex; align-items: center; gap: 4px; }
.ctrl {
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: var(--text);
  transition: background-color 180ms ease, transform 180ms ease;
}
.ctrl:hover { background: rgba(244, 246, 250, 0.1); }
.ctrl:active { transform: scale(0.95); }
.time { font-family: var(--font-display); font-size: 13px; font-weight: 500; margin-left: 8px; white-space: nowrap; color: var(--text); }
.time #time-total { color: var(--muted); }
.speed {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 48px;
  height: 44px;
  padding: 0 12px;
  border-radius: 12px;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-family: var(--font-display);
  font-size: 13px;
  font-weight: 600;
}
.speed:hover { background: rgba(244, 246, 250, 0.1); color: var(--text); }
.watch-info { display: grid; grid-template-columns: 188px minmax(0, 1fr); gap: 32px; align-items: start; margin-top: 28px; }
.watch-poster .poster { box-shadow: var(--shadow-1); }
.watch-main { min-width: 0; }
.watch-tagline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
.watch-main .eyebrow { margin-bottom: 8px; color: var(--warm); }
.watch-main .watch-tagline .eyebrow { margin: 0; }
.watch-main h1 { font-family: var(--font-display); font-size: clamp(26px, 3.2vw, 36px); font-weight: 600; line-height: 1.15; letter-spacing: -0.015em; margin: 0 0 8px; word-break: break-word; }
.watch-code { color: var(--muted); font-family: var(--font-display); font-size: 14px; margin: 0 0 16px; word-break: break-word; }
.plot { color: var(--muted); font-size: 15px; line-height: 1.75; margin: 0 0 20px; max-width: 660px; white-space: pre-wrap; word-break: break-word; }
.watch-actions { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 28px; }
.meta-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px 24px; margin: 0 0 28px; padding: 20px 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
.meta-grid dt { color: var(--faint); font-size: 12px; margin-bottom: 4px; }
.meta-grid dd { margin: 0; color: var(--text); font-size: 14px; line-height: 1.5; word-break: break-word; }
.files-title { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 12px; }
.files-title h3 { margin: 0; font-family: var(--font-display); font-size: 16px; font-weight: 600; }
.files-title span { color: var(--faint); font-size: 12px; white-space: nowrap; }
.files { display: flex; flex-direction: column; gap: 10px; }
.file-row { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-radius: var(--radius); border: 1px solid var(--line); background: var(--surface); }
.file-ico { width: 40px; height: 40px; border-radius: 10px; background: rgba(124, 150, 255, 0.14); color: var(--accent); display: inline-flex; align-items: center; justify-content: center; flex: none; }
.file-info { flex: 1; min-width: 0; }
.file-name { font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-meta { color: var(--faint); font-size: 12px; margin-top: 2px; }
.file-progress { color: var(--muted); font-size: 12px; margin-top: 4px; }
.file-progress.is-watched { color: var(--ok); }
.file-hint { color: var(--warm); font-size: 12px; margin-top: 4px; line-height: 1.45; }
.file-hint.is-error { color: var(--danger); }
.file-actions { display: flex; align-items: center; gap: 8px; }
.file-actions .btn { min-height: 44px; }
#detail-body > .empty { grid-column: 1 / -1; }

.player-hint {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  z-index: 6;
  max-width: min(82%, 320px);
  padding: 10px 16px;
  border-radius: 12px;
  background: rgba(9, 11, 15, 0.86);
  border: 1px solid var(--line-strong);
  color: var(--text);
  font-size: 13px;
  line-height: 1.5;
  text-align: center;
  pointer-events: none;
  backdrop-filter: blur(8px);
}
/* 画面横拖定位 HUD: 居中、暗色玻璃、等宽数字 */
.seek-hud {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  z-index: 5;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 32px);
  padding: 14px 22px;
  border-radius: 16px;
  background: rgba(9, 11, 15, 0.74);
  border: 1px solid var(--line-strong);
  box-shadow: 0 2px 4px rgba(0, 0, 0, 0.3), 0 16px 40px rgba(0, 0, 0, 0.42);
  color: var(--text);
  pointer-events: none;
  -webkit-backdrop-filter: blur(14px);
  backdrop-filter: blur(14px);
  opacity: 1;
  transition: opacity 180ms ease;
}
.seek-hud.is-fading { opacity: 0; }
.seek-hud-main { display: flex; align-items: baseline; gap: 8px; white-space: nowrap; }
.seek-hud-time { font-family: var(--font-display); font-size: 34px; font-weight: 600; line-height: 1.05; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
.seek-hud-total { font-family: var(--font-display); font-size: 14px; font-weight: 500; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.seek-hud-delta {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  padding: 0 10px;
  border-radius: var(--pill);
  background: rgba(244, 246, 250, 0.12);
  border: 1px solid var(--line);
  color: var(--text);
  font-family: var(--font-display);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
#landscape-btn { display: none; }
#landscape-btn.is-active { background: rgba(244, 246, 250, 0.16); }
.stage:fullscreen {
  width: 100vw;
  height: 100vh;
  aspect-ratio: auto;
  border-radius: 0;
  border: 0;
  margin: 0;
  background: #000;
}
.stage:-webkit-full-screen {
  width: 100vw;
  height: 100vh;
  aspect-ratio: auto;
  border-radius: 0;
  border: 0;
  margin: 0;
  background: #000;
}
.stage:fullscreen video, .stage:-webkit-full-screen video { object-fit: contain; background: #000; }
.stage:fullscreen .stage-top, .stage:-webkit-full-screen .stage-top {
  inset: max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) auto max(12px, env(safe-area-inset-left));
}
.stage:fullscreen .controls, .stage:-webkit-full-screen .controls {
  padding: 0 max(12px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
}
.stage:fullscreen .player-buffer, .stage:-webkit-full-screen .player-buffer {
  top: max(12px, env(safe-area-inset-top));
}
.stage:fullscreen .player-error, .stage:-webkit-full-screen .player-error {
  top: calc(max(12px, env(safe-area-inset-top)) + 44px);
}

/* ---------- 播放信息面板 (只读诊断) ---------- */
.stage-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.info-btn {
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--glass);
  color: var(--text);
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 700;
  line-height: 1;
  pointer-events: auto;
  backdrop-filter: blur(10px);
  transition: background-color 180ms ease, transform 180ms ease;
}
.info-btn:hover { background: rgba(244, 246, 250, 0.12); }
.info-btn:active { transform: scale(0.96); }
.stage.controls-hidden .info-btn { pointer-events: none; }
.info-scrim {
  position: fixed;
  inset: 0;
  z-index: 6;
  background: rgba(9, 11, 15, 0.44);
  -webkit-backdrop-filter: blur(2px);
  backdrop-filter: blur(2px);
}
.info-panel {
  position: fixed;
  z-index: 7;
  top: 12px;
  right: 12px;
  bottom: 12px;
  width: min(360px, calc(100% - 24px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid var(--line-strong);
  background: rgba(17, 21, 28, 0.95);
  color: var(--text);
  box-shadow: var(--shadow-2);
  -webkit-backdrop-filter: blur(18px);
  backdrop-filter: blur(18px);
  pointer-events: auto;
}
.info-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 8px 12px 16px;
  border-bottom: 1px solid var(--line);
  flex: none;
}
.info-title { font-family: var(--font-display); font-size: 16px; font-weight: 600; }
.info-energy { font-size: 12px; color: var(--muted); }
.info-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
  min-height: 0;
}
.info-row { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 12px; align-items: start; }
.info-label { color: var(--faint); font-size: 12px; line-height: 1.5; }
.info-value { color: var(--text); font-size: 13px; line-height: 1.5; word-break: break-word; font-variant-numeric: tabular-nums; }
.info-note { margin: 2px 0 0; color: var(--faint); font-size: 12px; line-height: 16px; }
.stage:fullscreen .info-panel, .stage:-webkit-full-screen .info-panel {
  top: max(12px, env(safe-area-inset-top));
  right: max(12px, env(safe-area-inset-right));
  bottom: max(12px, env(safe-area-inset-bottom));
}
@media (max-width: 900px) {
  .info-panel {
    top: auto;
    left: 8px;
    right: 8px;
    bottom: 8px;
    width: auto;
    max-height: calc(100% - 16px);
    border-radius: 20px;
  }
  .info-head { padding: 12px 8px 12px 16px; }
  .info-body { padding: 16px; }
}
@media (max-width: 480px) {
  .info-row { grid-template-columns: 82px minmax(0, 1fr); gap: 10px; }
}

/* ---------- responsive ---------- */
@media (min-width: 901px) {
  .sheet {
    bottom: auto;
    top: 50%;
    transform: translate(-50%, -50%);
    width: min(640px, calc(100vw - 48px));
    max-width: none;
    max-height: 84vh;
    border-bottom: 1px solid var(--line);
    border-radius: var(--radius-lg);
  }
}
@media (max-width: 1120px) {
  .shell { grid-template-columns: 220px minmax(0, 1fr); }
  .content { padding: 24px 28px 48px; }
  .grid { grid-template-columns: repeat(auto-fill, minmax(184px, 1fr)); gap: 24px 20px; }
}
@media (max-width: 900px) {
  .only-desktop { display: none; }
  .shell { display: block; }
  .rail { display: none; }
  .content { padding: 0 16px calc(40px + env(safe-area-inset-bottom)); }
  .topbar {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: "brand reload" "search filter";
    gap: 12px 8px;
    align-items: center;
    margin-bottom: 16px;
  }
  .m-brand { display: flex; align-items: center; gap: 12px; grid-area: brand; min-width: 0; }
  .m-brand .brand-mark { width: 36px; height: 36px; border-radius: 10px; font-size: 19px; }
  .m-brand-title { font-family: var(--font-display); font-size: 20px; font-weight: 700; line-height: 1.1; }
  .m-status { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 12px; margin-top: 4px; }
  .m-status .dot { width: 6px; height: 6px; box-shadow: none; }
  .topbar .search { grid-area: search; max-width: none; padding: 0 12px; gap: 8px; border-radius: 12px; background: var(--surface); }
  .topbar .search kbd { display: none; }
  .top-actions { display: contents; }
  #reload { grid-area: reload; }
  #filter-open { grid-area: filter; background: var(--surface); font-weight: 500; padding: 0 12px; }
  .m-chips { display: flex; gap: 8px; overflow-x: auto; margin: 0 -16px 16px; padding: 0 16px; scrollbar-width: none; }
  .m-chips::-webkit-scrollbar { display: none; }
  .m-chips .chip { flex: 0 0 auto; min-height: 40px; }
  .lib-head { margin-bottom: 16px; }
  .lib-head h1 { font-size: 24px; }
  .lib-count { font-size: 12px; }
  .active-bar { flex-wrap: nowrap; overflow-x: auto; margin: 0 -16px 16px; padding: 0 16px; scrollbar-width: none; }
  .active-bar::-webkit-scrollbar { display: none; }
  .active-bar .active-chip { flex: 0 0 auto; min-height: 40px; font-size: 12px; padding: 0 12px; }
  .active-bar .chip-clear { flex: 0 0 auto; min-height: 40px; }
  .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px 12px; }
  .grid .card:hover .poster { transform: none; border-color: var(--line); box-shadow: var(--shadow-1); }
  .grid .poster { border-radius: 14px; }
  .grid .poster-title { font-size: 16px; }
  .grid .poster-foot { padding: 44px 12px 12px; }
  .grid .poster-top { inset: 12px 12px auto; }
  .grid .poster-num { font-size: 56px; right: 8px; }
  .grid .card-info { padding: 0 2px; }
  .grid .card-title { font-size: 13px; }

  .sheet { max-width: none; border-left: 0; border-right: 0; border-radius: var(--radius-lg) var(--radius-lg) 0 0; }

  .watch { padding: 12px 0 calc(40px + env(safe-area-inset-bottom)); }
  .watch-wrap { max-width: none; padding: 0 16px; }
  .watch-bar { padding: 4px 0 12px; margin-bottom: 0; }
  .crumb { font-size: 12px; }
  .stage { border-radius: 0; border-left: 0; border-right: 0; border-top: 0; margin: 0 -16px; border-bottom: 1px solid var(--line); box-shadow: none; }
  .stage-top { inset: 12px 12px auto; }
  .stage-title { top: 30%; font-size: 21px; max-width: 50%; line-height: 1.15; }
  .stage-num { font-size: 96px; top: 42%; }
  .center-play { width: 56px; height: 56px; margin: -28px 0 0 -28px; }
  .controls { padding: 0 12px 8px; gap: 4px; }
  .timeline { height: 24px; }
  .time { font-size: 12px; margin-left: 4px; }
  .ctrl-row { gap: 4px; }
  .ctrl { width: 44px; }
  #landscape-btn { display: inline-flex; }
  .speed { min-width: 44px; padding: 0 8px; }
  .player-buffer { top: 12px; }
  .player-error { top: 52px; }
  .stage-top::before { left: -12px; right: -12px; top: -12px; }
  .seek-hud { padding: 12px 18px; gap: 4px; border-radius: 14px; }
  .seek-hud-time { font-size: 28px; }
  .seek-hud-total { font-size: 12px; }
  .watch-info { grid-template-columns: minmax(0, 1fr); gap: 0; margin-top: 20px; }
  .watch-poster { display: none; }
  .watch-main h1 { font-size: 24px; }
  .plot { font-size: 14px; }
  .watch-actions { margin-bottom: 24px; flex-direction: column; align-items: stretch; }
  .watch-actions .btn { width: 100%; flex: none; }
  .meta-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; padding: 16px 0; margin-bottom: 24px; }
  .file-row { padding: 12px; flex-wrap: wrap; }
  .file-info { flex: 1 1 calc(100% - 56px); }
  .file-actions { flex: 1 1 100%; }
  .file-actions .btn { flex: 1; min-width: 0; padding: 0 10px; font-size: 13px; }
}
/* 窄屏 (手机竖屏): 播放/暂停 + 后退/前进 + 时间 + 倍速/全屏 挤在一行,
   390px 下放不下画中画按钮; 手机浏览器本来也没有画中画 API, 窄屏直接隐藏它。 */
@media (max-width: 480px) {
  #pip-btn { display: none; }
  .controls { padding: 0 8px 8px; }
  .ctrl-row { gap: 0; }
  .ctrl-group { gap: 0; }
  .time { margin-left: 0; font-size: 11px; letter-spacing: -0.03em; }
  .seek-hud { max-width: calc(100% - 24px); padding: 10px 14px; }
  .seek-hud-time { font-size: 26px; }
}
@media (max-width: 380px) {
  .time { font-size: 10px; }
}
/* 作为独立 App (display-mode: standalone) 打开时页面延伸到状态栏与底部手势条之下,
   内容要自己避让安全区; 浏览器标签页里打开时不命中, 原布局不变。 */
@media (display-mode: standalone) {
  html, body { overscroll-behavior-y: none; }
  .content { padding-top: calc(24px + env(safe-area-inset-top)); }
  .watch { padding-top: calc(16px + env(safe-area-inset-top)); }
}
@media (display-mode: standalone) and (max-width: 900px) {
  .content { padding-top: env(safe-area-inset-top); }
  .watch { padding-top: calc(12px + env(safe-area-inset-top)); }
}

/* ---------- 内嵌 embed 播放页 (ADR 0025) ----------
   只给 Android WebView 播放页用: 隐藏列表/详情/筛选, 让播放器铺满整个视口。
   普通浏览器不带 embed=1 时下面的规则都不命中, 页面原行为不变。 */
.embed-exit {
  display: none;
  position: fixed;
  z-index: 20;
  top: max(12px, env(safe-area-inset-top));
  left: max(12px, env(safe-area-inset-left));
  min-height: 44px;
  align-items: center;
  gap: 6px;
  padding: 0 14px;
  border-radius: 12px;
  border: 1px solid var(--line-strong);
  background: rgba(17, 21, 28, 0.78);
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  backdrop-filter: blur(10px);
}
.embed-exit:active { transform: scale(0.97); }
.embed-error {
  position: fixed;
  z-index: 19;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  text-align: center;
  background: var(--bg);
  color: var(--text);
}
.embed-error[hidden] { display: none !important; }
.embed-error h2 { margin: 0; font-family: var(--font-display); font-size: 18px; }
.embed-error p { margin: 0; max-width: 420px; color: var(--muted); font-size: 14px; line-height: 1.7; }
body.embed { background: #000; overflow: hidden; }
body.embed::before { display: none; }
body.embed .shell,
body.embed .watch-bar,
body.embed .watch-info,
body.embed #filter-scrim,
body.embed #filter-panel,
body.embed #list-view { display: none !important; }
body.embed .embed-exit { display: inline-flex; }
body.embed .watch { padding: 0; }
body.embed .watch-wrap { max-width: none; padding: 0; }
body.embed #detail-view { padding: 0; }
body.embed .stage {
  position: fixed;
  inset: 0;
  z-index: 2;
  width: 100vw;
  height: 100vh;
  height: 100dvh;
  aspect-ratio: auto;
  margin: 0;
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
body.embed .stage-top {
  inset: max(12px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) auto max(12px, env(safe-area-inset-left));
}
body.embed .controls {
  padding: 0 max(12px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
}
body.embed .player-buffer { top: max(12px, env(safe-area-inset-top)); }
body.embed .player-error { top: calc(max(12px, env(safe-area-inset-top)) + 44px); }
body.embed .info-panel {
  top: max(12px, env(safe-area-inset-top));
  right: max(12px, env(safe-area-inset-right));
  bottom: max(12px, env(safe-area-inset-bottom));
}
body.embed.bridge-host #fs-btn { display: none; }
body.embed.bridge-host #pip-btn { display: none; }
body.embed.bridge-host #embed-exit { display: inline-flex; }
@media (max-width: 480px) {
  body.embed .time { font-size: 12px; letter-spacing: 0; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
}
</style>
</head>
<body>

<button id="embed-exit" class="embed-exit" type="button" aria-label="返回详情">返回</button>
<div id="embed-error" class="embed-error" role="alert" hidden></div>

<div class="shell" id="list-view">
  <aside class="rail">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">K</span>
      <div>
        <div class="brand-title">Kura</div>
        <div class="brand-sub">远程播放</div>
      </div>
    </div>
    <nav class="rail-nav" id="rail-nav" aria-label="媒体库"></nav>
    <div class="rail-foot">
      <div class="conn"><span class="dot" aria-hidden="true"></span> 局域网已连接</div>
      <div class="rail-note">只读访问电脑端 Kura 媒体库，退出电脑端即断开。</div>
    </div>
  </aside>

  <main class="content">
    <header class="topbar">
      <div class="m-brand">
        <span class="brand-mark" aria-hidden="true">K</span>
        <div>
          <div class="m-brand-title">Kura</div>
          <div class="m-status"><span class="dot" aria-hidden="true"></span> 局域网已连接</div>
        </div>
      </div>
      <form id="search-form" class="search" role="search">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
        <input id="search-input" type="search" placeholder="搜番号 / 标题 / 演员 / 标签" autocomplete="off" aria-label="搜索影片">
        <kbd>/</kbd>
        <button type="submit" class="sr-only">搜索</button>
      </form>
      <div class="top-actions">
        <button id="filter-open" class="btn btn-ghost" type="button" aria-label="筛选">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/></svg>
          <span class="btn-label">筛选</span>
          <span id="filter-count" class="badge" hidden></span>
        </button>
        <button id="reload" class="icon-btn" type="button" aria-label="刷新">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M20 11a8 8 0 10-2.3 5.7"/><path d="M20 4v7h-7"/></svg>
        </button>
      </div>
    </header>

    <div id="quick-chips" class="m-chips" aria-label="快捷筛选"></div>

    <section class="lib-head">
      <div>
        <p class="eyebrow only-desktop">局域网媒体库</p>
        <h1 id="lib-title">全部影片</h1>
      </div>
      <p class="lib-count" id="lib-count"></p>
    </section>

    <div id="active-filters" class="active-bar" hidden aria-label="已选筛选"></div>
    <div id="banner" class="banner" hidden></div>
    <div id="cards" class="grid"></div>
    <div id="list-status" class="status" aria-live="polite"></div>
    <button id="more" class="btn btn-ghost more" type="button" hidden>加载更多</button>
  </main>
</div>

<section class="watch" id="detail-view" hidden>
  <div class="watch-wrap">
    <div class="watch-bar">
      <button id="back" class="btn btn-ghost" type="button">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
        <span class="btn-label">返回媒体库</span>
      </button>
      <span id="detail-crumb" class="crumb"></span>
    </div>

    <div id="player-box" class="stage" role="group" aria-label="播放器">
      <div class="stage-art" aria-hidden="true">
        <img id="stage-bg" class="stage-bg" alt="" hidden>
        <span id="stage-num" class="stage-num"></span>
        <span id="stage-title" class="stage-title"></span>
      </div>
      <video id="player" playsinline webkit-playsinline preload="auto"></video>
      <div id="gesture-layer" class="gesture-layer" aria-hidden="true"></div>
      <div class="stage-top">
        <span class="live-pill"><span class="pulse" aria-hidden="true"></span><span id="player-state-text">已暂停</span></span>
        <div class="stage-actions">
          <span id="quality-label" class="quality">原文件直连</span>
          <button id="info-btn" class="info-btn" type="button" aria-label="播放信息" title="播放信息" aria-expanded="false" aria-controls="info-panel">i</button>
        </div>
      </div>
      <div id="player-buffer" class="player-buffer" hidden><span class="spinner" aria-hidden="true"></span>缓冲中…</div>
      <div id="player-error" class="player-error" hidden></div>
      <div id="player-hint" class="player-hint" role="status" aria-live="polite" hidden></div>
      <div id="info-scrim" class="info-scrim" hidden></div>
      <section id="info-panel" class="info-panel" role="dialog" aria-modal="true" aria-label="播放信息" hidden>
        <div class="info-head">
          <span class="info-title">播放信息</span>
          <button id="info-close" class="icon-btn" type="button" aria-label="关闭播放信息">×</button>
        </div>
        <div id="info-body" class="info-body"></div>
      </section>
      <div id="seek-hud" class="seek-hud" aria-hidden="true" hidden>
        <div class="seek-hud-main"><span id="seek-hud-time" class="seek-hud-time">00:00</span><span id="seek-hud-total" class="seek-hud-total">/ --:--</span></div>
        <span id="seek-hud-delta" class="seek-hud-delta">快进 +00:00</span>
      </div>
      <button id="center-play" class="center-play" type="button" aria-label="播放">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
      </button>
      <div class="controls">
        <div id="timeline" class="timeline" role="slider" aria-label="播放进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">
          <div class="track">
            <span id="tl-buffered" class="buffered"></span>
            <span id="tl-played" class="played"></span>
            <span id="tl-knob" class="knob"></span>
          </div>
        </div>
        <div class="ctrl-row">
          <div class="ctrl-group">
            <button id="play-toggle" class="ctrl" type="button" aria-label="播放">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>
            </button>
            <button id="back-10" class="ctrl" type="button" aria-label="后退 10 秒">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 10a8 8 0 1114.5 4.7"/><path d="M4 4v6h6"/></svg>
            </button>
            <button id="forward-10" class="ctrl" type="button" aria-label="前进 10 秒">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M20 10a8 8 0 10-14.5 4.7"/><path d="M20 4v6h-6"/></svg>
            </button>
            <span class="time"><span id="time-current">00:00</span> <span id="time-total">/ --:--</span></span>
          </div>
          <div class="ctrl-group">
            <button id="speed-btn" class="speed" type="button" aria-label="播放速度">1×</button>
            <button id="pip-btn" class="ctrl" type="button" aria-label="画中画">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="6" height="4" rx="1"/></svg>
            </button>
            <button id="landscape-btn" class="ctrl" type="button" aria-label="横屏播放" aria-pressed="false" title="横屏播放">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="7" y="3" width="10" height="18" rx="2"/><path d="M10 6h4"/><path d="M3 10a9 9 0 0 1 4-4"/><path d="M21 14a9 9 0 0 1-4 4"/></svg>
            </button>
            <button id="fs-btn" class="ctrl" type="button" aria-label="全屏">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>
            </button>
          </div>
        </div>
      </div>
    </div>

    <div id="detail-body" class="watch-info"></div>
  </div>
</section>

<div id="filter-scrim" class="scrim" hidden></div>
<aside id="filter-panel" class="sheet" role="dialog" aria-modal="true" aria-label="筛选" hidden>
  <header class="sheet-head">
    <h2>筛选</h2>
    <button id="filter-close" class="icon-btn" type="button" aria-label="关闭筛选">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
    </button>
  </header>
  <div id="filter-body" class="sheet-body">
    <div id="filter-status" class="status filter-status" hidden></div>
    <section class="fgroup">
      <h3>快捷</h3>
      <div id="f-quick" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>状态 <small>单选</small></h3>
      <div id="f-state" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>类型 <small>单选</small></h3>
      <div id="f-type" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>搜候选</h3>
      <input id="filter-search" class="fsearch" type="search" placeholder="搜片商 / 厂牌 / 系列 / 导演 / 标签 / 演员" autocomplete="off" aria-label="搜片商厂牌系列导演标签演员">
    </section>
    <section class="fgroup">
      <h3>片商 <small>单选</small></h3>
      <div id="f-studio" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>厂牌 <small>单选</small></h3>
      <div id="f-label" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>系列 <small>单选</small></h3>
      <div id="f-series" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>导演 <small>单选</small></h3>
      <div id="f-director" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>标签 <small>多选 · 同时包含</small></h3>
      <div id="f-tags" class="chip-row"></div>
    </section>
    <section class="fgroup">
      <h3>演员 <small>多选 · 任一</small></h3>
      <div id="f-actors" class="chip-row"></div>
    </section>
  </div>
  <footer class="sheet-foot">
    <button id="filter-clear" class="btn btn-ghost" type="button">清空全部</button>
    <button id="filter-apply" class="btn btn-primary" type="button">完成</button>
  </footer>
</aside>

<script>
(function () {
  "use strict";
  var token = new URLSearchParams(location.search).get("token") || "";
  var TYPE_LABEL = {
    censored: "有码",
    uncensored: "无码",
    fc2: "FC2",
    chinese: "国产",
    amateur: "素人",
    western: "欧美",
    anime: "动漫",
    ugc: "UGC（本地）"
  };
  // 页面内部用哨兵值表示 facet 里 content_type 为空的影视域条目; "" 只表示未选类型。
  var UNTYPED_VALUE = "${LAN_UNTYPED_FILTER}";
  var UNTYPED_LABEL = "${LAN_UNTYPED_LABEL}";
  var TYPE_ART = { censored: "a", uncensored: "c", fc2: "f", chinese: "b", amateur: "d", western: "e", anime: "g", ugc: "h" };
  var STATE_LABEL = { unscraped: "未刮削", scraped: "已刮削", exhausted: "抓取失败" };
  var MULTI_LIMIT = 30;
  var RATES = [1, 1.25, 1.5, 2];

  // 静态图标常量: 只用 SVG 片段, 不拼接任何条目字段。
  var ICONS = {
    play: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>',
    pause: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
    grid: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
    star: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3.6l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.8l5.9-.8z"/></svg>',
    bolt: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M13 3l-8 11h6l-1 7 9-12h-6z"/></svg>',
    image: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5-9 9"/></svg>',
    link: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M10 14a5 5 0 007.1 0l2.1-2.1a5 5 0 00-7.1-7.1L11 5.9"/><path d="M14 10a5 5 0 00-7.1 0L4.8 12.1a5 5 0 007.1 7.1L13 18.1"/></svg>',
    film: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z" fill="currentColor" stroke="none"/></svg>'
  };

  function emptyFilters() {
    return { type: "", state: "", studio: "", label: "", series: "", director: "", tags: [], actors: [], favorite: false, cracked: false, missing: false };
  }
  function cloneFilters(f) {
    f = f || {};
    return {
      type: f.type || "",
      state: f.state || "",
      studio: f.studio || "",
      label: f.label || "",
      series: f.series || "",
      director: f.director || "",
      tags: Array.isArray(f.tags) ? f.tags.slice() : [],
      actors: Array.isArray(f.actors) ? f.actors.slice() : [],
      favorite: f.favorite === true,
      cracked: f.cracked === true,
      missing: f.missing === true
    };
  }
  function isAllFilters(f) {
    return !f.type && !f.state && !f.studio && !f.label && !f.series && !f.director &&
      f.tags.length === 0 && f.actors.length === 0 && !f.favorite && !f.cracked && !f.missing;
  }

  var state = {
    offset: 0,
    limit: 24,
    q: "",
    total: 0,
    libraryTotal: null,
    loading: false,
    loadSeq: 0,
    listLoaded: false,
    listScrollY: 0,
    filters: emptyFilters(),
    draft: emptyFilters(),
    facets: null,
    facetsLoading: false,
    facetsError: "",
    filterQuery: ""
  };

  var listView = document.getElementById("list-view");
  var detailView = document.getElementById("detail-view");
  var cardsEl = document.getElementById("cards");
  var statusEl = document.getElementById("list-status");
  var bannerEl = document.getElementById("banner");
  var moreBtn = document.getElementById("more");
  var searchInput = document.getElementById("search-input");
  var activeFiltersEl = document.getElementById("active-filters");
  var filterOpenBtn = document.getElementById("filter-open");
  var filterCountEl = document.getElementById("filter-count");
  var filterPanel = document.getElementById("filter-panel");
  var filterScrim = document.getElementById("filter-scrim");
  var filterBody = document.getElementById("filter-body");
  var filterStatusEl = document.getElementById("filter-status");
  var filterSearch = document.getElementById("filter-search");
  var railNav = document.getElementById("rail-nav");
  var quickChipsEl = document.getElementById("quick-chips");
  var libTitleEl = document.getElementById("lib-title");
  var libCountEl = document.getElementById("lib-count");
  var detailBody = document.getElementById("detail-body");
  var detailCrumb = document.getElementById("detail-crumb");

  var playerBox = document.getElementById("player-box");
  var player = document.getElementById("player");
  var stageBg = document.getElementById("stage-bg");
  var stageNum = document.getElementById("stage-num");
  var stageTitle = document.getElementById("stage-title");
  var playerStateText = document.getElementById("player-state-text");
  var playerBuffer = document.getElementById("player-buffer");
  var playerError = document.getElementById("player-error");
  var centerPlayBtn = document.getElementById("center-play");
  var playToggleBtn = document.getElementById("play-toggle");
  var back10Btn = document.getElementById("back-10");
  var forward10Btn = document.getElementById("forward-10");
  var timeline = document.getElementById("timeline");
  var tlPlayed = document.getElementById("tl-played");
  var tlBuffered = document.getElementById("tl-buffered");
  var tlKnob = document.getElementById("tl-knob");
  var timeCurrent = document.getElementById("time-current");
  var timeTotal = document.getElementById("time-total");
  var speedBtn = document.getElementById("speed-btn");
  var pipBtn = document.getElementById("pip-btn");
  var fsBtn = document.getElementById("fs-btn");
  var landscapeBtn = document.getElementById("landscape-btn");
  var playerHint = document.getElementById("player-hint");
  var qualityLabel = document.getElementById("quality-label");
  var infoBtn = document.getElementById("info-btn");
  var infoScrim = document.getElementById("info-scrim");
  var infoPanel = document.getElementById("info-panel");
  var infoClose = document.getElementById("info-close");
  var infoBody = document.getElementById("info-body");
  var gestureLayer = document.getElementById("gesture-layer");
  var seekHud = document.getElementById("seek-hud");
  var seekHudTime = document.getElementById("seek-hud-time");
  var seekHudTotal = document.getElementById("seek-hud-total");
  var seekHudDelta = document.getElementById("seek-hud-delta");

  function authUrl(path) {
    return path + (path.indexOf("?") >= 0 ? "&" : "?") + "token=" + encodeURIComponent(token);
  }

  function fetchApi(path) {
    return fetch(authUrl(path), { headers: { Accept: "application/json" } }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (text) {
          var message = "请求失败 (" + res.status + ")";
          if (text && text.length < 120 && text.indexOf("<") < 0) message += " " + text;
          throw new Error(message);
        });
      }
      return res.json();
    });
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function svgIcon(name) {
    var holder = document.createElement("span");
    holder.innerHTML = ICONS[name] || "";
    return holder.firstChild || document.createElement("span");
  }
  function pad2(value) {
    var n = Math.floor(Number(value) || 0);
    return n < 10 ? "0" + n : String(n);
  }
  function formatSize(bytes) {
    var n = Number(bytes) || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + " GB";
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
    return n + " B";
  }
  function formatTime(value) {
    if (value === null || value === undefined || value === "") return "--:--";
    var sec = Number(value);
    if (!isFinite(sec) || sec < 0) return "--:--";
    sec = Math.floor(sec);
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    if (h > 0) return pad2(h) + ":" + pad2(m) + ":" + pad2(s);
    return pad2(m) + ":" + pad2(s);
  }
  function parseDateYear(value) {
    var text = String(value || "");
    return text.length >= 4 ? text.slice(0, 4) : "";
  }
  function normalizeTypeValue(value) {
    var text = value === null || value === undefined ? "" : String(value);
    return text === "" ? UNTYPED_VALUE : text;
  }
  function typeFilterValue(value) {
    return value === "" || value === null || value === undefined ? "" : normalizeTypeValue(value);
  }
  function typeLabel(value) {
    if (value === UNTYPED_VALUE) return UNTYPED_LABEL;
    return TYPE_LABEL[value] || value || "";
  }
  function itemTypeLabel(item) {
    if (!item) return "";
    var label = item.contentTypeLabel || typeLabel(item.contentType);
    if (label) return label;
    return item.domainLabel || "";
  }
  function artClass(item) {
    return "art-" + (TYPE_ART[item.contentType] || "a");
  }
  function lastDigits(text) {
    var s = String(text || "");
    var best = "";
    var cur = "";
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch >= "0" && ch <= "9") {
        cur += ch;
      } else {
        if (cur) best = cur;
        cur = "";
      }
    }
    if (cur) best = cur;
    if (!best) return "";
    if (best.length > 3) best = best.slice(best.length - 3);
    while (best.length < 3) best = "0" + best;
    return best;
  }
  function posterNumText(item) {
    var digits = lastDigits(item.number || item.key || "");
    if (digits) return digits;
    return String(item.number || item.key || "").slice(0, 3).toUpperCase();
  }
  function posterTitle(item) {
    return item.title || item.number || item.key || "";
  }
  function posterCode(item) {
    return item.number || item.key || "";
  }
  function cardMeta(item) {
    var parts = [];
    var year = parseDateYear(item.release_date);
    if (year) parts.push(year);
    if (item.studio) parts.push(item.studio);
    if (parts.length === 0) {
      var typeText = itemTypeLabel(item);
      if (typeText) parts.push(typeText);
    }
    return parts.join(" · ");
  }
  function fileExtension(name) {
    var s = String(name || "");
    var idx = s.lastIndexOf(".");
    if (idx <= 0 || idx === s.length - 1) return "";
    return s.slice(idx + 1, idx + 6);
  }

  function showBanner(message, warn) {
    if (!message) {
      bannerEl.hidden = true;
      bannerEl.textContent = "";
      bannerEl.className = "banner";
      return;
    }
    bannerEl.hidden = false;
    bannerEl.textContent = message;
    bannerEl.className = warn ? "banner warn" : "banner";
  }

  function posterProgressNode(resume) {
    if (!resume) return null;
    var duration = Number(resume.durationSec);
    var position = Number(resume.positionSec);
    if (!isFinite(duration) || duration <= 0 || !isFinite(position)) return null;
    var pct = Math.min(100, Math.max(0, (position / duration) * 100));
    var bar = el("span", "poster-progress");
    bar.setAttribute("aria-hidden", "true");
    var fill = el("span", "");
    fill.style.width = pct.toFixed(2) + "%";
    bar.appendChild(fill);
    return bar;
  }

  function updatePosterPlayback(poster, info) {
    if (!poster) return;
    var watched = Boolean(info && info.watched === true);
    var top = poster.querySelector(".poster-top");
    var pills = poster.querySelector(".poster-pills");
    if (watched) {
      if (!top) {
        top = el("span", "poster-top");
        poster.insertBefore(top, poster.firstChild);
      }
      if (!pills) {
        pills = el("span", "poster-pills");
        top.insertBefore(pills, top.firstChild);
      }
      if (!pills.querySelector(".pill-watched")) pills.appendChild(el("span", "pill pill-watched", "已看"));
    } else if (pills) {
      var badge = pills.querySelector(".pill-watched");
      if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
    }
    var oldBar = poster.querySelector(".poster-progress");
    if (oldBar && oldBar.parentNode) oldBar.parentNode.removeChild(oldBar);
    var nextBar = posterProgressNode(info && info.resume ? info.resume : null);
    if (nextBar) poster.appendChild(nextBar);
  }

  function buildPoster(item) {
    var poster = el("span", "poster " + artClass(item));
    var typeText = itemTypeLabel(item);
    var year = parseDateYear(item.release_date);
    if (typeText || year || (item && item.watched === true)) {
      var top = el("span", "poster-top");
      var pills = el("span", "poster-pills");
      if (typeText) pills.appendChild(el("span", "pill", typeText));
      if (item && item.watched === true) pills.appendChild(el("span", "pill pill-watched", "已看"));
      if (pills.firstChild) top.appendChild(pills);
      if (year) top.appendChild(el("span", "poster-year", year));
      poster.appendChild(top);
    }
    poster.appendChild(el("span", "poster-num", posterNumText(item)));
    var foot = el("span", "poster-foot");
    if (item && item.cracked === true) {
      var flags = el("span", "poster-flags");
      flags.appendChild(el("span", "pill pill-cracked", "破解"));
      foot.appendChild(flags);
    }
    foot.appendChild(el("span", "poster-code", posterCode(item)));
    foot.appendChild(el("span", "poster-title", posterTitle(item)));
    poster.appendChild(foot);
    if (item.cover) {
      var img = document.createElement("img");
      img.className = "poster-img";
      img.loading = "lazy";
      img.alt = "";
      img.src = authUrl(item.cover);
      img.addEventListener("error", function () {
        if (img.parentNode) img.parentNode.removeChild(img);
      });
      poster.appendChild(img);
    }
    var progressBar = posterProgressNode(item && item.resume ? item.resume : null);
    if (progressBar) poster.appendChild(progressBar);
    return poster;
  }

  function updateItemCard(key, info) {
    if (!cardsEl) return;
    var cards = cardsEl.querySelectorAll(".card");
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute("data-item-key") === key) {
        updatePosterPlayback(cards[i].querySelector(".poster"), info);
        break;
      }
    }
  }

  function renderCard(item) {
    var card = document.createElement("button");
    card.type = "button";
    card.className = "card";
    card.setAttribute("data-item-key", item.key);
    card.appendChild(buildPoster(item));
    var info = el("span", "card-info");
    info.appendChild(el("span", "card-title", posterTitle(item)));
    info.appendChild(el("span", "card-sub", cardMeta(item)));
    card.appendChild(info);
    card.addEventListener("click", function () {
      location.hash = "item=" + encodeURIComponent(item.key);
    });
    return card;
  }

  function renderSkeletons() {
    clear(cardsEl);
    for (var i = 0; i < 8; i++) {
      var card = el("div", "card skeleton");
      card.appendChild(el("span", "poster"));
      var info = el("span", "card-info");
      info.appendChild(el("span", "card-title"));
      info.appendChild(el("span", "card-sub"));
      card.appendChild(info);
      cardsEl.appendChild(card);
    }
  }

  function renderEmpty(filtered) {
    var box = el("div", "empty");
    if (filtered) {
      box.appendChild(el("h3", "", "没有符合条件的影片"));
      box.appendChild(el("p", "", "试试移除筛选或换个关键词。"));
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-ghost";
      btn.textContent = "清空筛选";
      btn.addEventListener("click", function () { resetAll(); });
      box.appendChild(btn);
    } else {
      box.appendChild(el("h3", "", "库里还没有影片"));
      box.appendChild(el("p", "", "请先在电脑端的 Kura 里扫描、刮削，再回来刷新。"));
    }
    cardsEl.appendChild(box);
  }

  function activeFiltersCount() {
    var f = state.filters;
    var n = 0;
    if (f.type) n++;
    if (f.state) n++;
    if (f.studio) n++;
    if (f.label) n++;
    if (f.series) n++;
    if (f.director) n++;
    n += f.tags.length + f.actors.length;
    if (f.favorite) n++;
    if (f.cracked) n++;
    if (f.missing) n++;
    return n;
  }
  function updateFilterButton() {
    var n = activeFiltersCount();
    if (n > 0) {
      filterCountEl.hidden = false;
      filterCountEl.textContent = String(n);
      filterOpenBtn.setAttribute("aria-label", "筛选（已选 " + n + " 项）");
    } else {
      filterCountEl.hidden = true;
      filterCountEl.textContent = "";
      filterOpenBtn.setAttribute("aria-label", "筛选");
    }
  }

  function facetList(key) {
    var facets = state.facets;
    var list = facets && Array.isArray(facets[key]) ? facets[key] : [];
    return list.filter(function (item) { return item && item.value !== undefined && item.value !== null; });
  }
  function typeCounts() {
    var map = {};
    facetList("type").forEach(function (item) {
      var value = normalizeTypeValue(item.value);
      var count = Number(item.count) || 0;
      map[value] = (Object.prototype.hasOwnProperty.call(map, value) ? map[value] : 0) + count;
    });
    return map;
  }
  function visibleTypes() {
    var counts = typeCounts();
    var out = [];
    var seen = {};
    Object.keys(TYPE_LABEL).forEach(function (value) {
      seen[value] = true;
      var count = Object.prototype.hasOwnProperty.call(counts, value) ? counts[value] : null;
      if (state.facets && !(count > 0) && state.filters.type !== value) return;
      out.push({ value: value, count: count });
    });
    Object.keys(counts).forEach(function (value) {
      if (seen[value]) return;
      if (!(counts[value] > 0) && state.filters.type !== value) return;
      out.push({ value: value, count: counts[value] });
    });
    // facets 还没回来时，已选中的「影视」也要出现在侧栏里（否则看不到怎么取消）。
    if (state.filters.type === UNTYPED_VALUE && !Object.prototype.hasOwnProperty.call(counts, UNTYPED_VALUE)) {
      out.push({ value: UNTYPED_VALUE, count: null });
    }
    return out;
  }
  function libraryTotal() {
    if (state.facets) {
      var sum = 0;
      facetList("type").forEach(function (item) { sum += Number(item.count) || 0; });
      if (sum > 0) return sum;
    }
    return state.libraryTotal !== null ? state.libraryTotal : null;
  }

  function updateHeader() {
    var f = state.filters;
    var title = "全部影片";
    if (f.favorite) title = "收藏";
    else if (f.cracked) title = "破解版";
    else if (f.missing) title = "缺封面";
    else if (f.type) title = typeLabel(f.type);
    else if (f.state) title = STATE_LABEL[f.state] || f.state;
    else if (f.tags.length === 1) title = "标签: " + f.tags[0];
    else if (f.actors.length === 1) title = "演员: " + f.actors[0];
    else if (f.studio) title = f.studio;
    else if (f.series) title = f.series;
    else if (f.label) title = f.label;
    else if (f.director) title = f.director;
    libTitleEl.textContent = title;
    clear(libCountEl);
    libCountEl.appendChild(document.createTextNode("共 "));
    var strong = document.createElement("strong");
    strong.textContent = String(state.total || 0);
    libCountEl.appendChild(strong);
    libCountEl.appendChild(document.createTextNode(" 部"));
    libCountEl.appendChild(el("span", "only-desktop", " · 仅显示当前筛选"));
  }

  function renderActiveFilters() {
    clear(activeFiltersEl);
    var f = state.filters;
    var chips = [];
    if (state.q) {
      chips.push({ label: "搜索: " + state.q, remove: function () { state.q = ""; searchInput.value = ""; } });
    }
    if (f.type) chips.push({ label: "类型: " + typeLabel(f.type), remove: function () { f.type = ""; } });
    if (f.state) chips.push({ label: "状态: " + (STATE_LABEL[f.state] || f.state), remove: function () { f.state = ""; } });
    if (f.studio) chips.push({ label: "片商: " + f.studio, remove: function () { f.studio = ""; } });
    if (f.label) chips.push({ label: "厂牌: " + f.label, remove: function () { f.label = ""; } });
    if (f.series) chips.push({ label: "系列: " + f.series, remove: function () { f.series = ""; } });
    if (f.director) chips.push({ label: "导演: " + f.director, remove: function () { f.director = ""; } });
    f.tags.forEach(function (value) {
      chips.push({ label: "标签: " + value, remove: function () { f.tags = f.tags.filter(function (v) { return v !== value; }); } });
    });
    f.actors.forEach(function (value) {
      chips.push({ label: "演员: " + value, remove: function () { f.actors = f.actors.filter(function (v) { return v !== value; }); } });
    });
    if (f.favorite) chips.push({ label: "只看收藏", remove: function () { f.favorite = false; } });
    if (f.cracked) chips.push({ label: "只看破解", remove: function () { f.cracked = false; } });
    if (f.missing) chips.push({ label: "只看缺封面", remove: function () { f.missing = false; } });
    if (chips.length === 0) {
      activeFiltersEl.hidden = true;
      updateFilterButton();
      return;
    }
    activeFiltersEl.hidden = false;
    chips.forEach(function (chip) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "active-chip";
      button.appendChild(document.createTextNode(chip.label));
      button.appendChild(el("span", "chip-x", "×"));
      button.addEventListener("click", function () {
        chip.remove();
        finishFilterChange(true);
      });
      activeFiltersEl.appendChild(button);
    });
    var clearBtn = el("button", "chip chip-clear", "清空筛选");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", function () { resetAll(); });
    activeFiltersEl.appendChild(clearBtn);
    updateFilterButton();
  }

  function renderNav() {
    var f = state.filters;
    var scrollTop = railNav.scrollTop;
    clear(railNav);
    function addItem(label, count, active, iconName, onClick) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nav-item" + (active ? " on" : "");
      if (iconName) btn.appendChild(svgIcon(iconName));
      btn.appendChild(el("span", "nav-text", label));
      if (count !== null && count !== undefined) btn.appendChild(el("span", "nav-n", String(count)));
      if (active) btn.setAttribute("aria-current", "page");
      btn.addEventListener("click", onClick);
      railNav.appendChild(btn);
    }
    addItem("全部影片", libraryTotal(), isAllFilters(f), "grid", function () { resetAll(); });
    addItem("收藏", state.facets ? state.facets.favorites : null, f.favorite === true, "star", function () { navFlag("favorite"); });
    addItem("破解版", state.facets ? state.facets.cracked : null, f.cracked === true, "bolt", function () { navFlag("cracked"); });
    addItem("缺封面", state.facets ? state.facets.missingPoster : null, f.missing === true, "image", function () { navFlag("missing"); });
    railNav.appendChild(el("div", "rail-label", "类型"));
    visibleTypes().forEach(function (t) {
      addItem(typeLabel(t.value), t.count, f.type === t.value, null, function () {
        if (state.filters.type === t.value) state.filters.type = "";
        else state.filters.type = t.value;
        finishFilterChange(true);
      });
    });
    railNav.scrollTop = scrollTop;
  }

  function renderQuickChips() {
    var scrollLeft = quickChipsEl.scrollLeft;
    clear(quickChipsEl);
    var f = state.filters;
    function addChip(label, active, onClick) {
      var c = document.createElement("button");
      c.type = "button";
      c.className = "chip" + (active ? " on" : "");
      c.textContent = label;
      c.setAttribute("aria-pressed", active ? "true" : "false");
      c.addEventListener("click", onClick);
      quickChipsEl.appendChild(c);
    }
    addChip("全部", isAllFilters(f), function () { resetAll(); });
    addChip("收藏", f.favorite === true, function () { navFlag("favorite"); });
    addChip("破解", f.cracked === true, function () { navFlag("cracked"); });
    addChip("缺封面", f.missing === true, function () { navFlag("missing"); });
    visibleTypes().forEach(function (t) {
      addChip(typeLabel(t.value), f.type === t.value, function () {
        if (state.filters.type === t.value) state.filters.type = "";
        else state.filters.type = t.value;
        finishFilterChange(true);
      });
    });
    quickChipsEl.scrollLeft = scrollLeft;
  }

  function resetAll() {
    state.filters = emptyFilters();
    state.q = "";
    searchInput.value = "";
    state.filterQuery = "";
    filterSearch.value = "";
    state.draft = emptyFilters();
    finishFilterChange(true);
  }

  function navFlag(key) {
    var f = state.filters;
    var otherQuick = key === "favorite" ? (f.cracked || f.missing) : key === "cracked" ? (f.favorite || f.missing) : (f.favorite || f.cracked);
    var otherFilters = f.type || f.state || f.studio || f.label || f.series || f.director || f.tags.length > 0 || f.actors.length > 0;
    var onlyThis = f[key] === true && !otherQuick && !otherFilters;
    var next = emptyFilters();
    if (!onlyThis) next[key] = true;
    state.filters = next;
    finishFilterChange(true);
  }

  function finishFilterChange(scrollToTop) {
    renderActiveFilters();
    renderNav();
    renderQuickChips();
    updateFilterButton();
    updateHeader();
    if (scrollToTop) window.scrollTo(0, 0);
    loadItems(true);
  }

  function buildItemsPath(offset) {
    var parts = ["limit=" + state.limit, "offset=" + offset];
    function add(key, value) {
      if (value === undefined || value === null || value === "" || value === false) return;
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    }
    add("q", state.q);
    var f = state.filters;
    add("type", typeFilterValue(f.type));
    add("state", f.state);
    add("studio", f.studio);
    add("label", f.label);
    add("series", f.series);
    add("director", f.director);
    f.tags.forEach(function (value) { add("tags", value); });
    f.actors.forEach(function (value) { add("actors", value); });
    if (f.favorite) add("favorite", "1");
    if (f.cracked) add("cracked", "1");
    if (f.missing) add("missing", "poster");
    return "/api/items?" + parts.join("&");
  }

  function loadItems(reset) {
    if (!reset && state.loading) return;
    if (reset) {
      state.offset = 0;
      state.total = 0;
      state.listLoaded = false;
      moreBtn.hidden = true;
      moreBtn.disabled = false;
      moreBtn.textContent = "加载更多";
      showBanner("", false);
      renderSkeletons();
      updateHeader();
    }
    var seq = ++state.loadSeq;
    state.loading = true;
    statusEl.textContent = "加载中…";
    if (!reset) {
      moreBtn.disabled = true;
      moreBtn.textContent = "加载中…";
    }
    fetchApi(buildItemsPath(state.offset)).then(function (data) {
      if (seq !== state.loadSeq) return;
      var items = data.items || [];
      if (reset) clear(cardsEl);
      state.total = data.total || 0;
      if (!state.q && activeFiltersCount() === 0) state.libraryTotal = state.total;
      items.forEach(function (item) { cardsEl.appendChild(renderCard(item)); });
      state.offset += items.length;
      state.listLoaded = true;
      statusEl.textContent = "";
      if (state.total === 0) {
        renderEmpty(Boolean(state.q) || activeFiltersCount() > 0);
      }
      moreBtn.disabled = false;
      moreBtn.textContent = "加载更多";
      moreBtn.hidden = state.offset >= state.total || items.length === 0;
      updateHeader();
      renderNav();
      renderQuickChips();
    }).catch(function (err) {
      if (seq !== state.loadSeq) return;
      statusEl.textContent = "";
      moreBtn.disabled = false;
      moreBtn.textContent = "加载更多";
      moreBtn.hidden = state.offset >= state.total;
      if (reset) clear(cardsEl);
      showBanner("加载失败：" + (err && err.message ? err.message : String(err)) + "。请确认电脑端 Kura 还开着、手机和电脑在同一 Wi-Fi。", true);
    }).then(function () {
      if (seq === state.loadSeq) state.loading = false;
    });
  }

  function optionChip(label, count, active, onClick) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "chip" + (active ? " on" : "");
    button.setAttribute("aria-pressed", active ? "true" : "false");
    button.appendChild(document.createTextNode(label));
    if (count !== undefined && count !== null) button.appendChild(el("span", "n", String(count)));
    button.addEventListener("click", onClick);
    return button;
  }

  function filterMatches(value) {
    if (!state.filterQuery) return true;
    return String(value).toLowerCase().indexOf(state.filterQuery) >= 0;
  }

  function renderSingle(containerId, list, selected, onPick) {
    var box = document.getElementById(containerId);
    clear(box);
    var merged = [];
    var seen = {};
    (list || []).forEach(function (item) {
      if (!item || item.value === undefined || item.value === null) return;
      var value = String(item.value);
      if (seen[value]) return;
      seen[value] = true;
      merged.push({ value: value, count: item.count });
    });
    if (selected && !seen[selected]) merged.unshift({ value: selected, count: null });
    var shown = 0;
    merged.forEach(function (item) {
      if (!filterMatches(item.value) && item.value !== selected) return;
      shown++;
      box.appendChild(optionChip(item.value, item.count, item.value === selected, function () {
        onPick(item.value === selected ? "" : item.value);
        renderFilterPanel();
      }));
    });
    if (shown === 0) box.appendChild(el("span", "fempty", state.filterQuery ? "没有匹配的候选" : "暂无候选"));
  }

  function renderMulti(containerId, list, selected, onToggle) {
    var box = document.getElementById(containerId);
    clear(box);
    var merged = [];
    var seen = {};
    (list || []).forEach(function (item) {
      if (!item || item.value === undefined || item.value === null) return;
      var value = String(item.value);
      if (seen[value]) return;
      seen[value] = true;
      merged.push({ value: value, count: item.count });
    });
    selected.forEach(function (value) {
      if (seen[value]) return;
      seen[value] = true;
      merged.unshift({ value: value, count: null });
    });
    var shown = 0;
    merged.forEach(function (item) {
      var active = selected.indexOf(item.value) >= 0;
      if (!filterMatches(item.value) && !active) return;
      shown++;
      box.appendChild(optionChip(item.value, item.count, active, function () {
        onToggle(item.value);
        renderFilterPanel();
      }));
    });
    if (shown === 0) box.appendChild(el("span", "fempty", state.filterQuery ? "没有匹配的候选" : "暂无候选"));
  }

  function toggleMulti(list, value) {
    var index = list.indexOf(value);
    if (index >= 0) {
      list.splice(index, 1);
      return;
    }
    if (list.length >= MULTI_LIMIT) return;
    list.push(value);
  }

  function renderFilterPanel() {
    var scrollTop = filterBody.scrollTop;
    var f = state.draft;
    var facets = state.facets;

    if (state.facetsLoading) {
      filterStatusEl.hidden = false;
      filterStatusEl.className = "status filter-status";
      filterStatusEl.textContent = "候选加载中…";
    } else if (state.facetsError) {
      filterStatusEl.hidden = false;
      filterStatusEl.className = "status filter-status warn";
      filterStatusEl.textContent = "候选加载失败：" + state.facetsError + "（仍可按快捷 / 状态 / 类型筛选）";
    } else {
      filterStatusEl.hidden = true;
      filterStatusEl.className = "status filter-status";
      filterStatusEl.textContent = "";
    }

    var quickBox = document.getElementById("f-quick");
    clear(quickBox);
    [
      { key: "favorite", label: "★ 收藏", count: facets ? facets.favorites : null },
      { key: "cracked", label: "破解", count: facets ? facets.cracked : null },
      { key: "missing", label: "缺封面", count: facets ? facets.missingPoster : null }
    ].forEach(function (def) {
      quickBox.appendChild(optionChip(def.label, def.count, f[def.key] === true, function () {
        f[def.key] = !f[def.key];
        renderFilterPanel();
      }));
    });

    var stateBox = document.getElementById("f-state");
    clear(stateBox);
    [
      { value: "", label: "全部", count: null },
      { value: "unscraped", label: "未刮削", count: facets ? facets.unscraped : null },
      { value: "scraped", label: "已刮削", count: facets ? facets.scraped : null },
      { value: "exhausted", label: "抓取失败", count: facets ? facets.exhausted : null }
    ].forEach(function (def) {
      stateBox.appendChild(optionChip(def.label, def.count, f.state === def.value, function () {
        f.state = def.value;
        renderFilterPanel();
      }));
    });

    var typeBox = document.getElementById("f-type");
    clear(typeBox);
    var counts = typeCounts();
    var typeOrder = Object.keys(TYPE_LABEL);
    Object.keys(counts).forEach(function (value) {
      if (typeOrder.indexOf(value) < 0) typeOrder.push(value);
    });
    if (f.type === UNTYPED_VALUE && typeOrder.indexOf(UNTYPED_VALUE) < 0) typeOrder.push(UNTYPED_VALUE);
    typeBox.appendChild(optionChip("全部", null, f.type === "", function () {
      f.type = "";
      renderFilterPanel();
    }));
    typeOrder.forEach(function (value) {
      var normalized = normalizeTypeValue(value);
      var count = Object.prototype.hasOwnProperty.call(counts, normalized) ? counts[normalized] : null;
      typeBox.appendChild(optionChip(typeLabel(normalized), count, f.type === normalized, function () {
        f.type = f.type === normalized ? "" : normalized;
        renderFilterPanel();
      }));
    });

    renderSingle("f-studio", facetList("studios"), f.studio, function (value) { f.studio = value; });
    renderSingle("f-label", facetList("labels"), f.label, function (value) { f.label = value; });
    renderSingle("f-series", facetList("series"), f.series, function (value) { f.series = value; });
    renderSingle("f-director", facetList("directors"), f.director, function (value) { f.director = value; });
    renderMulti("f-tags", facetList("tags"), f.tags, function (value) { toggleMulti(f.tags, value); });
    renderMulti("f-actors", facetList("actors"), f.actors, function (value) { toggleMulti(f.actors, value); });
    filterBody.scrollTop = scrollTop;
  }

  function loadFacets() {
    if (state.facetsLoading) return;
    state.facetsLoading = true;
    state.facetsError = "";
    if (!filterPanel.hidden) renderFilterPanel();
    fetchApi("/api/facets?limit=80").then(function (data) {
      state.facets = data;
    }).catch(function (err) {
      state.facetsError = err && err.message ? err.message : String(err);
    }).then(function () {
      state.facetsLoading = false;
      renderNav();
      renderQuickChips();
      if (!filterPanel.hidden) renderFilterPanel();
    });
  }

  function openFilterPanel() {
    state.draft = cloneFilters(state.filters);
    state.filterQuery = "";
    filterSearch.value = "";
    filterPanel.hidden = false;
    filterScrim.hidden = false;
    document.body.classList.add("modal-open");
    filterBody.scrollTop = 0;
    renderFilterPanel();
    if (!state.facets && !state.facetsLoading) loadFacets();
  }
  function closeFilterPanel() {
    filterPanel.hidden = true;
    filterScrim.hidden = true;
    document.body.classList.remove("modal-open");
  }

  /* ---------- 播放器 ---------- */
  // MSE 转码播放 (ADR 0013): H.264 High 4.2 + AAC-LC, 与服务端 ffmpeg 参数对应。
  var MSE_MIME = 'video/mp4; codecs="avc1.64002A, mp4a.40.2"';
  // 预读上限 (秒): 缓冲区已经跑在播放点前面这么多时就暂停读网络, 防 OOM。
  // 120s 让连续 ±10s 跳/拖动基本都在缓冲内秒跳; 1080p H.264 约几十 MB,
  // 会话数由服务端并发上限约束。配额不足时会按会话降级 session.bufferAhead。
  var TRANSCODE_BUFFER_AHEAD = 120;
  var TRANSCODE_KEEP_BACK = 10;
  var TRANSCODE_MIN_BUFFER_AHEAD = 20;
  var TRANSCODE_QUOTA_RETRY_MS = 400;
  var TRANSCODE_QUOTA_STALL_MS = 8000;
  var capabilitiesState = { loaded: false, promise: null, transcode: false, ffmpeg: false, ffprobe: false };
  var playerState = {
    lastFile: null,
    duration: 0,
    rate: 1,
    hasSrc: false,
    dragging: false,
    scrubbing: false,
    lastSeekTarget: null,
    lastSeekAt: 0,
    dragWasPlaying: false,
    mode: "direct",
    offset: 0,
    pendingStartSec: null,
    pendingAutoPlay: false
  };
  // 连续 ±10 秒按键/按钮: 缓冲内立即跳, 缓冲外短暂合并连续意图后再提交一次真实 seek。
  var SEEK_COALESCE_MS = 200;
  var SEEK_STEP_SEC = 10;
  var pendingSeek = { timer: 0, target: null, wasPlaying: false };
  // 切源/重建/清理时程序内部 pause 不应被当成用户暂停去落进度 (否则 offset 已切换会写错位置)。
  var programmaticPausePending = 0;
  // 画面手势 / 沉浸式控件 (VidHub 风格) 的阈值与计时。
  // computeScrubTarget / classifyDragAxis 与 core 导出的同名函数同一规则。
  var SCRUB_SEEK_SPAN_SEC = 180;
  var SCRUB_DRAG_THRESHOLD_PX = 10;
  var CONTROLS_AUTOHIDE_MS = 3000;
  var TAP_TOGGLE_DELAY_MS = 280;
  var HUD_FADE_MS = 250;
  var controlsHidden = false;
  var infoOpen = false;
  var playbackInfo = { open: false, timer: 0, netTimer: 0, server: null, loading: false };
  var diagnosticsState = {
    sessionId: "",
    hasStarted: false,
    stalled: false,
    rebufferCount: 0,
    receiveBytes: 0,
    receiveReadMs: 0
  };
  // 已发出部分转码内容后失败: 同位置重建一次 (有界), 不在半截流上继续拼。
  var transcodeRecovery = { attempted: false };
  var autoHideTimer = 0;
  var tapTimer = 0;
  var tapPending = false;
  var hudFadeTimer = 0;
  var gestureState = {
    pointerId: null,
    startX: 0,
    startY: 0,
    startAbs: 0,
    startWidth: 0,
    mode: "none",
    wasPlaying: false,
    target: null
  };
  var transcode = { generation: 0, session: null };
  var stageBgSrc = "";
  var detailSeq = 0;
  // 内嵌 embed 播放页 (ADR 0025): 只给 Android WebView 用, 普通浏览器不带 embed=1 时完全不激活。
  var embedParamsRaw = new URLSearchParams(location.search);
  var embedState = {
    active: false,
    bridge: null,
    key: "",
    error: false,
    autoplay: true,
    nativeLandscape: false,
    exitRequested: false
  };

  /** 只在页面真的注入了最小 KuraAndroid 桥时启用; 普通浏览器/旧版 Android 返回 null, 保留网页原行为。 */
  function detectHostBridge() {
    var raw = window.KuraAndroid;
    if (!raw || (typeof raw !== "object" && typeof raw !== "function")) return null;
    if (typeof raw.exit !== "function" || typeof raw.ready !== "function" ||
        typeof raw.setOrientation !== "function") return null;
    var call = function (name, a, b) {
      try {
        if (typeof raw[name] === "function") return raw[name](a, b);
      } catch (err) {}
      return undefined;
    };
    return {
      exit: function () { call("exit"); },
      ready: function () { call("ready"); },
      setOrientation: function (mode) {
        if (mode === "landscape" || mode === "portrait") call("setOrientation", mode);
      },
      event: function (type, value) {
        if (type === "playing" || type === "seek" || type === "first_frame" || type === "ready") {
          var num = Number(value);
          if (isFinite(num) && num >= 0) call("event", type, num);
        }
      },
      error: function (code) {
        if (code === "params" || code === "item" || code === "network" || code === "media" || code === "file") {
          call("error", code);
        }
      }
    };
  }
  function embedHostEvent(type, value) {
    if (embedState.active && embedState.bridge) embedState.bridge.event(type, value);
  }
  function embedHostError(code) {
    if (embedState.active && embedState.bridge) embedState.bridge.error(code);
  }
  function parseEmbedQuery() {
    var params = embedParamsRaw;
    if (params.get("embed") !== "1") return { active: false };
    var item = (params.get("item") || "").trim();
    if (!item || item.length > 256) return { active: true, error: "缺少或非法的条目参数（item）" };
    var fileRaw = params.get("file");
    var fileId = null;
    if (fileRaw !== null && fileRaw !== "") {
      if (!/^[1-9][0-9]{0,12}$/.test(fileRaw)) {
        return { active: true, error: "文件参数（file）不合法，需为正整数 id" };
      }
      fileId = Number(fileRaw);
      if (!isFinite(fileId) || fileId <= 0) return { active: true, error: "文件参数（file）不合法，需为正整数 id" };
    }
    var startRaw = params.get("start");
    var startSec = null;
    if (startRaw !== null && startRaw !== "") {
      if (!/^(?:0|[1-9][0-9]{0,8})(?:\\.[0-9]{1,3})?$/.test(startRaw)) {
        return { active: true, error: "起点参数（start）不合法，需为非负秒数（最多 3 位小数）" };
      }
      startSec = Number(startRaw);
      if (!isFinite(startSec) || startSec < 0) return { active: true, error: "起点参数（start）不合法，需为非负秒数" };
    }
    var autoRaw = params.get("autoplay");
    if (autoRaw !== null && autoRaw !== "" && autoRaw !== "0" && autoRaw !== "1") {
      return { active: true, error: "autoplay 参数不合法，只接受 1 或 0" };
    }
    return {
      active: true,
      item: item,
      fileId: fileId,
      startSec: startSec,
      autoplay: autoRaw !== "0"
    };
  }
  function showEmbedError(message, code) {
    embedState.error = true;
    var box = document.getElementById("embed-error");
    if (box) {
      clear(box);
      box.appendChild(el("h2", "", "无法播放"));
      box.appendChild(el("p", "", message || "播放页参数或条目无效"));
      box.hidden = false;
    }
    if (code) embedHostError(code);
  }
  function hideEmbedError() {
    embedState.error = false;
    var box = document.getElementById("embed-error");
    if (box) { box.hidden = true; clear(box); }
  }
  function requestEmbedExit() {
    if (embedState.exitRequested) return;
    embedState.exitRequested = true;
    cancelPendingSeek();
    flushProgress({ beacon: true });
    stopTranscode();
    pausePlayerForSwitch();
    if (embedState.bridge) {
      embedState.bridge.exit();
      return;
    }
    // 没有原生桥时保持网页原返回行为。
    if (history.length > 1) history.back();
    else location.hash = "item=" + encodeURIComponent(embedState.key || "");
  }
  function selectEmbedFile(item, files, wantedFileId) {
    if (wantedFileId !== null && wantedFileId !== undefined) {
      for (var i = 0; i < files.length; i++) {
        if (Number(files[i].id) === Number(wantedFileId)) return { file: files[i] };
      }
      return { error: "找不到指定的视频文件（file=" + String(wantedFileId) + "）" };
    }
    var resume = item && item.resume;
    if (resume) {
      for (var j = 0; j < files.length; j++) {
        if (Number(files[j].id) === Number(resume.fileId)) return { file: files[j] };
      }
    }
    return files.length > 0 ? { file: files[0] } : { error: "这个条目还没有登记视频文件" };
  }
  function embedStartSec(file, item, explicitStart) {
    if (explicitStart !== null && explicitStart !== undefined) return explicitStart;
    if (file && file.progress && isResumableProgress(file.progress)) return Number(file.progress.positionSec) || 0;
    var resume = item && item.resume;
    if (resume && file && Number(resume.fileId) === Number(file.id)) return Number(resume.positionSec) || 0;
    return 0;
  }
  function initEmbedMode() {
    var parsed = parseEmbedQuery();
    if (!parsed.active) return false;
    embedState.active = true;
    embedState.bridge = detectHostBridge();
    if (parsed.autoplay === false) embedState.autoplay = false;
    document.body.classList.add("embed");
    if (embedState.bridge) document.body.classList.add("bridge-host");
    if (listView) listView.hidden = true;
    if (detailView) detailView.hidden = false;
    if (filterPanel) filterPanel.hidden = true;
    if (filterScrim) filterScrim.hidden = true;
    var exitBtn = document.getElementById("embed-exit");
    if (exitBtn) exitBtn.addEventListener("click", function (event) {
      event.preventDefault();
      requestEmbedExit();
    });
    window.__kuraEmbedOrientationChanged = function (mode) {
      if (!embedState.active || !embedState.bridge) return;
      landscapeMode = mode === "landscape";
      embedState.nativeLandscape = landscapeMode;
      syncLandscapeUi();
    };
    if (parsed.error) {
      showEmbedError(parsed.error, "params");
      return true;
    }
    embedState.key = parsed.item;
    detailCrumb.textContent = parsed.item;
    stageNum.textContent = lastDigits(parsed.item);
    stageTitle.textContent = parsed.item;
    loadEmbedItem(parsed);
    return true;
  }
  function loadEmbedItem(parsed) {
    fetchApi("/api/item?key=" + encodeURIComponent(parsed.item)).then(function (item) {
      if (!item || (!item.key && !item.number)) throw new Error("条目不存在或响应格式不正确");
      return loadCapabilities().then(function () {
        var files = item.files || [];
        files.forEach(function (file) {
          if (!file.progress || typeof file.progress !== "object") file.progress = null;
        });
        item.watched = item.watched === true;
        item.resume = item.resume || null;
        detailCrumb.textContent = item.number || parsed.item;
        stageNum.textContent = posterNumText(item);
        stageTitle.textContent = posterTitle(item);
        setStageBg(item.panorama || item.cover);
        var picked = selectEmbedFile(item, files, parsed.fileId);
        if (picked.error) {
          showEmbedError(picked.error, parsed.fileId !== null ? "file" : "item");
          return;
        }
        var file = picked.file;
        var start = embedStartSec(file, item, parsed.startSec);
        detailInfo = { key: item.key || parsed.item, item: item, files: files, actionSig: "" };
        playerState.lastFile = file;
        hideEmbedError();
        updatePlayUi();
        playFile(file, start);
        if (embedState.bridge) embedState.bridge.ready();
        embedHostEvent("ready", 0);
      });
    }).catch(function (err) {
      showEmbedError("加载条目失败：" + (err && err.message ? err.message : String(err)) + "。请确认电脑端 Kura 还开着。", "item");
    });
  }

  // 局域网播放进度 (ADR 0014): 阈值/口径与 core/src/playback.ts 保持一致。
  var PLAYBACK_FINISHED_RATIO = 0.95;
  var PLAYBACK_RESUME_MIN_SEC = 5;
  var PLAYBACK_RESUME_TAIL_SEC = 10;
  var PLAYBACK_SAVE_INTERVAL_MS = 5000;
  var PLAYBACK_SAVE_MIN_DELTA_SEC = 2;
  var PLAYBACK_SEEK_SAVE_DELAY_MS = 400;
  var detailInfo = { key: "", item: null, files: [], actionSig: "" };
  var playbackState = {
    file: null,
    active: false,
    ready: false,
    lastSavedPos: null,
    lastSavedFinished: null,
    lastSaveAt: 0,
    seekTimer: null,
    resetFinishedOnStart: false
  };

  function isResumableProgress(progress) {
    if (!progress || progress.finished === true) return false;
    var duration = Number(progress.durationSec);
    var position = Number(progress.positionSec);
    if (!isFinite(duration) || duration <= 0 || !isFinite(position)) return false;
    return position >= PLAYBACK_RESUME_MIN_SEC && position < duration - PLAYBACK_RESUME_TAIL_SEC;
  }

  /** 与 core summarizeItemPlayback 同口径: 全部文件 finished 才算 watched, resume 取最新未看完。 */
  function computePlaybackSummary(files) {
    if (!files || files.length === 0) return { watched: false, resume: null };
    var watched = true;
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      if (!file || !file.progress || file.progress.finished !== true) { watched = false; break; }
    }
    var resume = null;
    for (var j = 0; j < files.length; j++) {
      var entry = files[j];
      var progress = entry && entry.progress;
      if (!isResumableProgress(progress)) continue;
      var updated = Number(progress.updatedAt) || 0;
      var resumeUpdated = resume ? Number(resume.updatedAt) || 0 : -1;
      if (!resume || updated > resumeUpdated || (updated === resumeUpdated && Number(entry.id) > Number(resume.fileId))) {
        resume = {
          fileId: entry.id,
          positionSec: Number(progress.positionSec),
          durationSec: Number(progress.durationSec),
          updatedAt: updated
        };
      }
    }
    return { watched: watched, resume: resume };
  }

  function applyProgressLocal(fileId, progress) {
    if (!progress || !detailInfo.item || !detailInfo.files) return;
    var matched = null;
    detailInfo.files.forEach(function (file) {
      if (Number(file.id) !== Number(fileId)) return;
      var incomingUpdated = Number(progress.updatedAt) || Date.now();
      if (file.progress && Number(file.progress.updatedAt) > incomingUpdated) return;
      file.progress = {
        positionSec: Number(progress.positionSec),
        durationSec: Number(progress.durationSec),
        finished: progress.finished === true,
        updatedAt: incomingUpdated
      };
      matched = file;
    });
    if (!matched) return;
    var summary = computePlaybackSummary(detailInfo.files);
    detailInfo.item.watched = summary.watched;
    detailInfo.item.resume = summary.resume;
    updateDetailPlaybackUi();
    updateItemCard(detailInfo.key, summary);
    var detailPoster = detailBody.querySelector(".watch-poster .poster");
    if (detailPoster) updatePosterPlayback(detailPoster, summary);
  }

  function buildPlaybackPayload(file, positionSec, durationSec, finished) {
    if (!file) return null;
    var duration = Number(durationSec);
    var position = Number(positionSec);
    if (!isFinite(duration) || duration <= 0 || !isFinite(position)) return null;
    position = Math.min(duration, Math.max(0, position));
    return {
      fileId: file.id,
      positionSec: position,
      durationSec: duration,
      finished: finished === true
    };
  }

  function postPlayback(file, positionSec, durationSec, finished, options) {
    var payload = buildPlaybackPayload(file, positionSec, durationSec, finished);
    if (!payload) return;
    var body = JSON.stringify(payload);
    // 先乐观更新本地状态 (回列表/清已看徽标立刻生效), 成功后用服务端返回的 updatedAt 校准。
    applyProgressLocal(payload.fileId, {
      positionSec: payload.positionSec,
      durationSec: payload.durationSec,
      finished: payload.finished,
      updatedAt: Date.now()
    });
    var beacon = options && options.beacon === true;
    if (beacon && navigator.sendBeacon) {
      try {
        var blob = new Blob([body], { type: "application/json" });
        if (navigator.sendBeacon(authUrl("/playback"), blob)) return;
      } catch (err) {}
    }
    try {
      // 失败/404/无 token 一律静默忽略: 不能打断播放, 也不刷 console。
      fetch(authUrl("/playback"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: body,
        keepalive: true
      }).then(function (res) {
        if (!res || !res.ok) return null;
        return res.json().then(function (data) {
          if (data && data.ok && data.progress) applyProgressLocal(data.progress.fileId, data.progress);
        });
      }).catch(function () {});
    } catch (err) {}
  }

  function stopProgressTracking() {
    if (playbackState.seekTimer) {
      clearTimeout(playbackState.seekTimer);
      playbackState.seekTimer = null;
    }
    playbackState.file = null;
    playbackState.active = false;
    playbackState.ready = false;
    playbackState.lastSavedPos = null;
    playbackState.lastSavedFinished = null;
    playbackState.lastSaveAt = 0;
    playbackState.resetFinishedOnStart = false;
  }

  function beginProgressTracking(file, startSec) {
    stopProgressTracking();
    playbackState.file = file;
    playbackState.active = true;
    playbackState.ready = false;
    playbackState.lastSaveAt = Date.now();
    playbackState.resetFinishedOnStart = Boolean(
      file && file.progress && file.progress.finished === true && !(Number(startSec) > 0)
    );
  }

  function currentPlaybackDuration() {
    var duration = Number(playerState.duration);
    if (isFinite(duration) && duration > 0) return duration;
    var file = playbackState.file;
    var fallback = file ? Number(file.durationSec) : 0;
    return isFinite(fallback) && fallback > 0 ? fallback : 0;
  }

  function saveCurrentProgress(options) {
    var file = playbackState.file;
    if (!file || !playbackState.active || !playbackState.ready) return false;
    var duration = currentPlaybackDuration();
    if (!isFinite(duration) || duration <= 0) return false;
    var position = absCurrentTime();
    if (!isFinite(position) || position < 0) position = 0;
    position = Math.min(duration, position);
    var force = Boolean(options && options.force);
    var finished = options && options.finished === true
      ? true
      : position >= duration * PLAYBACK_FINISHED_RATIO;
    if (!force) {
      var sameFinished = playbackState.lastSavedFinished === finished;
      var smallDelta = playbackState.lastSavedPos !== null &&
        Math.abs(position - playbackState.lastSavedPos) < PLAYBACK_SAVE_MIN_DELTA_SEC;
      if (sameFinished && smallDelta) return false;
    }
    playbackState.lastSavedPos = position;
    playbackState.lastSavedFinished = finished;
    playbackState.lastSaveAt = Date.now();
    postPlayback(file, position, duration, finished, { beacon: Boolean(options && options.beacon) });
    return true;
  }

  function flushProgress(options) {
    if (!playbackState.active || !playbackState.file || !playbackState.ready) return false;
    if (playbackState.seekTimer) {
      clearTimeout(playbackState.seekTimer);
      playbackState.seekTimer = null;
    }
    var ended = playerState.mode === "transcode" || playerState.mode === "copy" || playerState.mode === "direct"
      ? player.ended === true
      : false;
    return saveCurrentProgress({
      force: true,
      finished: ended || (options && options.finished === true),
      beacon: Boolean(options && options.beacon)
    });
  }

  function maybeResetFinishedOnStart() {
    if (!playbackState.active || !playbackState.resetFinishedOnStart || !playbackState.file) return;
    if (!playbackState.ready) return;
    var duration = currentPlaybackDuration();
    if (!isFinite(duration) || duration <= 0) return;
    playbackState.resetFinishedOnStart = false;
    playbackState.lastSavedPos = 0;
    playbackState.lastSavedFinished = false;
    playbackState.lastSaveAt = Date.now();
    // 从头重播已看文件: 立刻把 finished 置回 false, 否则刷新后已看徽标会复活。
    postPlayback(playbackState.file, 0, duration, false);
  }

  function scheduleSeekSave() {
    if (!playbackState.active || !playbackState.ready) return;
    if (playbackState.seekTimer) clearTimeout(playbackState.seekTimer);
    playbackState.seekTimer = setTimeout(function () {
      playbackState.seekTimer = null;
      if (!playbackState.active || !playbackState.ready) return;
      if (playerState.dragging || playerState.scrubbing || pendingSeek.target !== null) return;
      saveCurrentProgress({ force: true });
    }, PLAYBACK_SEEK_SAVE_DELAY_MS);
  }

  function loadCapabilities() {
    if (capabilitiesState.promise) return capabilitiesState.promise;
    capabilitiesState.promise = fetchApi("/api/capabilities").then(function (data) {
      capabilitiesState.transcode = Boolean(data && data.transcode);
      capabilitiesState.ffmpeg = Boolean(data && data.ffmpeg);
      capabilitiesState.ffprobe = Boolean(data && data.ffprobe);
      capabilitiesState.loaded = true;
      return capabilitiesState;
    }).catch(function () {
      // 能力接口拿不到时按「不能转码」降级, 直连文件不受影响
      capabilitiesState.loaded = true;
      return capabilitiesState;
    });
    return capabilitiesState.promise;
  }
  function fileNeedsTranscode(file) {
    return Boolean(file) && file.directPlay === false;
  }
  function isMseMode() {
    return playerState.mode === "transcode" || playerState.mode === "copy";
  }
  function copyMimeFor(file) {
    if (!file || !file.copyCodecs) return "";
    return 'video/mp4; codecs="' + file.copyCodecs + '"';
  }
  /** 直连文件能否走 MSE 重封装缓冲: 服务端给了 copyCodecs 且浏览器支持该 MIME。 */
  function canPlayCopyMse(file) {
    if (!file || file.directPlay === false) return false;
    var mime = copyMimeFor(file);
    if (!mime) return false;
    var MS = window.MediaSource || window.WebKitMediaSource;
    if (!MS || typeof MS.isTypeSupported !== "function") return false;
    try { return Boolean(MS.isTypeSupported(mime)); } catch (err) { return false; }
  }
  function isCurrentSession(session) {
    return Boolean(session) && transcode.session === session && session.generation === transcode.generation;
  }
  function absCurrentTime() {
    var current = isFinite(player.currentTime) ? player.currentTime : 0;
    if (isMseMode()) {
      // copy 模式在响应头到达并定位到目标相对秒之前, UI 按用户请求的目标绝对秒显示, 不显示 kf
      if (playerState.mode === "copy") {
        var pendingSession = transcode.session;
        if (pendingSession && pendingSession.mode === "copy" && !pendingSession.positioned &&
          isFinite(pendingSession.targetAbs)) {
          return pendingSession.targetAbs;
        }
      }
      return playerState.offset + current;
    }
    return current;
  }
  /** UI 显示用当前位置: 待提交的 ±10 预览目标优先; 进度保存仍只用 absCurrentTime (真实位置)。 */
  function uiCurrentTime() {
    if (!playerState.dragging && !playerState.scrubbing && pendingSeek.target !== null) {
      return pendingSeek.target;
    }
    return absCurrentTime();
  }
  function setQualityLabel() {
    qualityLabel.textContent = playerState.mode === "transcode" ? "自动转码" : "原文件直连";
  }

  /* ---------- 播放信息 (当前会话只读诊断) ---------- */
  function newPlaybackSessionId(prefix) {
    return (prefix || "p") + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function nowMs() {
    return (typeof performance !== "undefined" && typeof performance.now === "function")
      ? performance.now()
      : Date.now();
  }
  function resetPlaybackDiagnostics(prefix) {
    diagnosticsState.sessionId = newPlaybackSessionId(prefix);
    diagnosticsState.hasStarted = false;
    diagnosticsState.stalled = false;
    diagnosticsState.rebufferCount = 0;
    diagnosticsState.receiveBytes = 0;
    diagnosticsState.receiveReadMs = 0;
    playbackInfo.server = null;
    playbackInfo.loading = false;
    if (infoOpen) {
      clear(infoBody);
      renderInfoPanel();
    }
  }
  function codecDisplay(codec) {
    var lower = String(codec || "").toLowerCase();
    if (lower === "h264" || lower === "avc" || lower === "avc1") return "H.264";
    if (lower === "hevc" || lower === "h265") return "HEVC";
    if (lower === "vp9") return "VP9";
    if (lower === "av1") return "AV1";
    if (lower === "aac") return "AAC";
    if (lower === "mp3") return "MP3";
    if (lower === "ac3") return "AC-3";
    if (lower === "eac3") return "E-AC-3";
    return String(codec || "").toUpperCase();
  }
  function mediaSummary(media) {
    if (!media) return "未知";
    var bits = [];
    if (media.videoCodec) {
      var video = codecDisplay(media.videoCodec);
      if (media.profile) video += " " + media.profile;
      if (media.width && media.height) video += " " + media.width + "×" + media.height;
      if (media.pixFmt) video += "（" + media.pixFmt + "）";
      bits.push(video);
    }
    if (media.audioCodec) {
      var audio = codecDisplay(media.audioCodec);
      if (media.audioProfile) audio += " " + media.audioProfile;
      if (media.audioChannels) audio += " " + media.audioChannels + " 声道";
      bits.push(audio);
    }
    return bits.length ? bits.join(" · ") : "未知";
  }
  function playbackPathLabel() {
    if (!playerState.hasSrc && !playerState.lastFile) return "未知";
    if (playerState.mode === "direct") return "原画直连";
    if (playerState.mode === "copy") return "无损重封装";
    var server = playbackInfo.server;
    if (server && server.mode === "remux") return "无损重封装";
    if (server && server.mode === "audio-only") return "仅转音频";
    if (server && server.mode === "transcode") return "全转码";
    return "兼容转码（旧版电脑端未细分）";
  }
  function playbackOutputLabel(pathLabel, sourceMedia) {
    if (playerState.mode === "direct") return mediaSummary(sourceMedia);
    if (playerState.mode === "copy") return mediaSummary(sourceMedia);
    var server = playbackInfo.server;
    if (server && server.output) return mediaSummary(server.output);
    if (pathLabel === "兼容转码（旧版电脑端未细分）") return "未知（旧版电脑端未提供详细输出）";
    return "未知";
  }
  function playbackEncoderLabel(pathLabel) {
    if (playerState.mode === "direct") return "不适用（原文件直通）";
    if (playerState.mode === "copy") return "不适用（视频直通）";
    if (pathLabel === "无损重封装" || pathLabel === "仅转音频") return "不适用（视频直通）";
    var server = playbackInfo.server;
    if (server && server.encoder) {
      var name = server.encoder.label || server.encoder.codec || "未知";
      return name + (server.encoder.hardware ? "（硬件）" : "（软件）");
    }
    return "未知（旧版电脑端或当前会话信息不可用）";
  }
  function playbackClientDecoderLabel() {
    if (!playerState.hasSrc) return "尚未开始播放";
    var modeLabel = isMseMode() ? "MSE 解码" : "原生视频解码";
    return "未知（浏览器未公开解码器；" + modeLabel + "）";
  }
  function playbackDroppedLabel() {
    if (typeof player.getVideoPlaybackQuality !== "function") return "未知（浏览器未提供）";
    try {
      var quality = player.getVideoPlaybackQuality();
      if (quality && typeof quality.droppedVideoFrames === "number" && isFinite(quality.droppedVideoFrames)) {
        return String(quality.droppedVideoFrames) + " 帧";
      }
    } catch (err) {}
    return "未知（浏览器未提供）";
  }
  function playbackThroughputLabel() {
    if (!(diagnosticsState.receiveBytes > 0) || !(diagnosticsState.receiveReadMs > 0)) return "";
    var mbps = diagnosticsState.receiveBytes * 8 / (diagnosticsState.receiveReadMs / 1000) / 1000000;
    if (!isFinite(mbps) || mbps <= 0) return "";
    return mbps.toFixed(2) + " Mbps（接收估计）";
  }
  function renderInfoPanel() {
    if (!infoPanel || infoPanel.hidden || !infoBody) return;
    var file = playerState.lastFile;
    var source = playbackInfo.server && playbackInfo.server.source
      ? playbackInfo.server.source
      : (file && file.media ? file.media : null);
    var pathLabel = playbackPathLabel();
    var rows = [
      ["实际路径", pathLabel],
      ["源视频/音频", mediaSummary(source)],
      ["输出视频/音频", playbackOutputLabel(pathLabel, source)],
      ["服务端编码器", playbackEncoderLabel(pathLabel)],
      ["客户端解码器", playbackClientDecoderLabel()],
      ["缓冲", bufferAheadSec().toFixed(1) + " 秒"],
      ["掉帧", playbackDroppedLabel()],
      ["重缓冲", String(diagnosticsState.rebufferCount) + " 次"]
    ];
    var throughput = playbackThroughputLabel();
    if (throughput) rows.push(["吞吐量", throughput]);
    clear(infoBody);
    rows.forEach(function (pair) {
      var row = el("div", "info-row");
      row.appendChild(el("div", "info-label", pair[0]));
      row.appendChild(el("div", "info-value", pair[1]));
      infoBody.appendChild(row);
    });
    infoBody.appendChild(el("p", "info-note", "仅显示当前播放会话的可得数据；不包含地址、本地路径或其它会话信息。"));
  }
  function fetchPlaybackInfo() {
    if (!infoPanel || infoPanel.hidden) return Promise.resolve(null);
    var file = playerState.lastFile;
    if (!file || !file.id) return Promise.resolve(null);
    var requestFileId = file.id;
    var requestSession = diagnosticsState.sessionId;
    var path = "/api/playback-info?fileId=" + encodeURIComponent(String(requestFileId));
    if (requestSession) path += "&session=" + encodeURIComponent(requestSession);
    playbackInfo.loading = true;
    return fetch(authUrl(path), { headers: { Accept: "application/json" } }).then(function (res) {
      if (!res || !res.ok) return null;
      return res.json();
    }).then(function (data) {
      playbackInfo.loading = false;
      if (!infoPanel.hidden && requestFileId === (playerState.lastFile && playerState.lastFile.id) &&
        requestSession === diagnosticsState.sessionId) {
        playbackInfo.server = data && typeof data === "object" ? data : null;
        renderInfoPanel();
      }
      return data;
    }).catch(function () {
      playbackInfo.loading = false;
      if (!infoPanel.hidden && requestSession === diagnosticsState.sessionId) {
        playbackInfo.server = null;
        renderInfoPanel();
      }
      return null;
    });
  }
  function stopInfoPolling() {
    if (playbackInfo.timer) { clearInterval(playbackInfo.timer); playbackInfo.timer = 0; }
    if (playbackInfo.netTimer) { clearInterval(playbackInfo.netTimer); playbackInfo.netTimer = 0; }
  }
  function startInfoPolling() {
    stopInfoPolling();
    // 本地指标 500ms 刷新; 服务端会话诊断只在面板打开时每 2 秒低频拉一次。
    playbackInfo.timer = setInterval(function () { if (infoOpen) renderInfoPanel(); }, 500);
    playbackInfo.netTimer = setInterval(function () { if (infoOpen) fetchPlaybackInfo(); }, 2000);
  }
  function openPlaybackInfo() {
    if (!infoPanel || !infoBtn) return;
    if (!playerState.hasSrc && !playerState.lastFile) return;
    infoOpen = true;
    playbackInfo.open = true;
    controlsHidden = false;
    if (playerBox) playerBox.classList.remove("controls-hidden");
    clearAutoHide();
    infoPanel.hidden = false;
    if (infoScrim) infoScrim.hidden = false;
    infoBtn.setAttribute("aria-expanded", "true");
    document.body.classList.add("modal-open");
    playbackInfo.server = null;
    clear(infoBody);
    infoBody.appendChild(el("div", "info-note", "正在读取当前播放会话信息…"));
    renderInfoPanel();
    fetchPlaybackInfo();
    startInfoPolling();
  }
  function closePlaybackInfo() {
    infoOpen = false;
    playbackInfo.open = false;
    stopInfoPolling();
    if (infoPanel) infoPanel.hidden = true;
    if (infoScrim) infoScrim.hidden = true;
    if (infoBtn) infoBtn.setAttribute("aria-expanded", "false");
    if (infoBody) clear(infoBody);
    playbackInfo.server = null;
    if (typeof filterPanel !== "undefined" && filterPanel && filterPanel.hidden) {
      document.body.classList.remove("modal-open");
    }
  }

  /** 程序内部 pause (切源/重建/清理): 让紧随的 pause 事件不触发进度保存。 */
  function pausePlayerForSwitch() {
    if (player.paused) return;
    programmaticPausePending += 1;
    try { player.pause(); } catch (err) { programmaticPausePending = Math.max(0, programmaticPausePending - 1); }
  }
  /**
   * 停掉当前转码会话: 中止 fetch、释放 MediaSource/objectURL、清定时器。
   * 先 bump generation, 旧会话的所有回调从此失效, 不会污染新状态。
   */
  function stopTranscode() {
    transcode.generation++;
    cancelPendingSeek();
    var session = transcode.session;
    transcode.session = null;
    playerState.offset = 0;
    if (!session) return;
    session.aborted = true;
    if (session.roomTimer) { clearTimeout(session.roomTimer); session.roomTimer = null; }
    if (session.appendTimer) { clearTimeout(session.appendTimer); session.appendTimer = null; }
    if (session.roomResolve) { try { session.roomResolve(); } catch (err) {} }
    if (session.resolveAppend) { try { session.resolveAppend(); } catch (err) {} }
    try { session.controller.abort(); } catch (err) {}
    if (session.reader && session.reader.cancel) {
      try {
        var canceled = session.reader.cancel();
        if (canceled && canceled.catch) canceled.catch(function () {});
      } catch (err) {}
    }
    try {
      if (session.mediaSource && session.mediaSource.readyState === "open") session.mediaSource.endOfStream();
    } catch (err) {}
    try { URL.revokeObjectURL(session.objectUrl); } catch (err) {}
  }

  function isPlayingNow() {
    return playerState.hasSrc && !player.paused && !player.ended;
  }
  /** 只有正在播放、无缓冲提示/错误、没在拖时间轴或画面横拖时才允许自动隐藏控件。 */
  function canHideControls() {
    return isPlayingNow() && playerError.hidden && playerBuffer.hidden && !infoOpen &&
      !playerState.dragging && !playerState.scrubbing;
  }
  function clearAutoHide() {
    if (autoHideTimer) {
      clearTimeout(autoHideTimer);
      autoHideTimer = 0;
    }
  }
  /** 显示控制层并按需重新计时 3s; 暂停/缓冲/错误/拖动时只显示不隐藏。 */
  function showControls() {
    controlsHidden = false;
    playerBox.classList.remove("controls-hidden");
    clearAutoHide();
    if (!canHideControls()) return;
    autoHideTimer = setTimeout(function () {
      autoHideTimer = 0;
      if (!canHideControls()) return;
      hideControls();
    }, CONTROLS_AUTOHIDE_MS);
  }
  function hideControls() {
    if (!canHideControls()) return;
    clearAutoHide();
    controlsHidden = true;
    playerBox.classList.add("controls-hidden");
  }
  function setBuffering(visible) {
    var wasHidden = playerBuffer.hidden;
    playerBuffer.hidden = !visible;
    // 只在缓冲提示真的出现/消失时动控制层: 重复的 setBuffering(false) (如转码流提前读完
    // 走 finishSession) 不应该把 3s 自动隐藏计时重新拨一遍。
    if (visible) {
      if (wasHidden) showControls();
      return;
    }
    if (!wasHidden && !controlsHidden) showControls();
  }
  function setError(message) {
    if (!message) {
      playerError.hidden = true;
      playerError.textContent = "";
      return;
    }
    playerError.hidden = false;
    playerError.textContent = message;
    if (embedState.active) embedHostError("media");
  }
  function formatRate(rate) {
    return (rate === 1 ? "1" : String(rate)) + "×";
  }
  function updatePlayUi() {
    var playing = playerState.hasSrc && !player.paused && !player.ended;
    playerStateText.textContent = playing ? "正在播放" : "已暂停";
    var canPlay = Boolean(playerState.lastFile) || playerState.hasSrc;
    centerPlayBtn.hidden = playing || !canPlay;
    centerPlayBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
    playToggleBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
    clear(playToggleBtn);
    playToggleBtn.appendChild(svgIcon(playing ? "pause" : "play"));
  }
  function setTimeline(current, duration, buffered) {
    var ratio = duration > 0 ? Math.min(1, Math.max(0, current / duration)) : 0;
    var pct = (ratio * 100).toFixed(2) + "%";
    tlPlayed.style.width = pct;
    tlKnob.style.left = pct;
    tlBuffered.style.width = ((buffered || 0) * 100).toFixed(2) + "%";
    timeline.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    timeline.setAttribute("aria-valuetext", formatTime(current) + " / " + (duration > 0 ? formatTime(duration) : "--:--"));
  }
  function computeBuffered() {
    var duration = playerState.duration;
    if (!duration || !isFinite(duration) || duration <= 0) return 0;
    var ranges = player.buffered;
    if (!ranges || !ranges.length) return 0;
    // 转码/重封装 (MSE) 模式下 video.currentTime / buffered 都是相对本次真实起点的, 要加 offset 才是绝对时间
    var offset = isMseMode() ? playerState.offset : 0;
    var current = isFinite(player.currentTime) ? player.currentTime : 0;
    var best = 0;
    for (var i = 0; i < ranges.length; i++) {
      var start = ranges.start(i);
      var end = ranges.end(i);
      if (current >= start - 0.5 && current <= end + 0.5) best = Math.max(best, end);
    }
    if (!best) {
      for (var j = 0; j < ranges.length; j++) {
        if (ranges.start(j) >= current) { best = ranges.end(j); break; }
      }
    }
    return Math.min(1, (best + offset) / duration);
  }
  function syncTimeUi() {
    var duration = playerState.duration;
    var current = uiCurrentTime();
    timeCurrent.textContent = formatTime(current);
    timeTotal.textContent = "/ " + (duration > 0 ? formatTime(duration) : "--:--");
    if (!playerState.dragging && !playerState.scrubbing) setTimeline(current, duration, computeBuffered());
  }
  function cleanupPlayer() {
    closePlaybackInfo();
    resetPlaybackDiagnostics("p");
    stopProgressTracking();
    stopTranscode();
    resetStageGestures();
    playerState.mode = "direct";
    playerState.offset = 0;
    playerState.hasSrc = false;
    playerState.dragging = false;
    playerState.scrubbing = false;
    playerState.lastSeekTarget = null;
    playerState.dragWasPlaying = false;
    playerState.duration = 0;
    playerState.pendingStartSec = null;
    playerState.pendingAutoPlay = false;
    pausePlayerForSwitch();
    player.removeAttribute("src");
    try { player.load(); } catch (err) {}
    playerBox.classList.remove("has-src");
    setQualityLabel();
    setBuffering(false);
    setError("");
    timeCurrent.textContent = "00:00";
    timeTotal.textContent = "/ --:--";
    setTimeline(0, 0, 0);
    updatePlayUi();
  }

  /* ---------- MSE 按需转码播放 ---------- */
  function failSession(session, message) {
    if (!isCurrentSession(session)) return;
    // 已收到部分转码数据后失败: 不用半截流继续播, 同一绝对位置重建一次新会话 (有界);
    // 服务端已因硬编失败禁用硬编, 新请求自动走软件。第二次仍失败才展示错误。
    if (session.mode === "transcode" && session.hasData && !transcodeRecovery.attempted) {
      var recoveryFile = playerState.lastFile;
      var recoveryPos = absCurrentTime();
      var recoveryPlaying = session.autoPlay || !player.paused;
      if (recoveryFile && isFinite(recoveryPos) && recoveryPos >= 0) {
        transcodeRecovery.attempted = true;
        startTranscode(recoveryFile, recoveryPos, recoveryPlaying);
        return;
      }
    }
    stopProgressTracking();
    stopTranscode();
    resetStageGestures();
    playerState.mode = "direct";
    playerState.pendingStartSec = null;
    playerState.pendingAutoPlay = false;
    playerState.offset = 0;
    playerState.hasSrc = false;
    playerState.dragging = false;
    playerState.scrubbing = false;
    playerState.lastSeekTarget = null;
    playerState.duration = 0;
    pausePlayerForSwitch();
    player.removeAttribute("src");
    try { player.load(); } catch (err) {}
    playerBox.classList.remove("has-src");
    setQualityLabel();
    setBuffering(false);
    setError(message);
    timeCurrent.textContent = "00:00";
    timeTotal.textContent = "/ --:--";
    setTimeline(0, 0, 0);
    updatePlayUi();
  }
  function bufferAheadSec() {
    var ranges = player.buffered;
    if (!ranges || !ranges.length) return 0;
    var current = isFinite(player.currentTime) ? player.currentTime : 0;
    for (var i = 0; i < ranges.length; i++) {
      if (current >= ranges.start(i) - 0.25 && current <= ranges.end(i) + 0.25) {
        return Math.max(0, ranges.end(i) - current);
      }
    }
    return 0;
  }
  /** 规划 QuotaExceeded 时回收旧数据的 remove 终点 (秒), 无可回收返回 null; 与 core 导出的 planQuotaEviction 同规则。 */
  function planQuotaEviction(bufferedStart, currentTime, keepBack) {
    if (!isFinite(bufferedStart) || !isFinite(currentTime)) return null;
    var kb = keepBack === undefined ? TRANSCODE_KEEP_BACK : keepBack;
    if (!isFinite(kb) || kb < 0) kb = TRANSCODE_KEEP_BACK;
    var end = currentTime - kb;
    if (end <= 0) return null;
    if (end - bufferedStart < 1) return null;
    return end;
  }
  /** 下调本次会话预读目标: 至少砍 10s, 不高于当前领先 - 10s, 下限 20s; 与 core 导出的 degradeBufferAhead 同规则。 */
  function degradeBufferAhead(targetAhead, currentAhead, minAhead) {
    var target = isFinite(targetAhead) && targetAhead > 0 ? targetAhead : TRANSCODE_BUFFER_AHEAD;
    var floor = isFinite(minAhead) && minAhead > 0
      ? Math.min(minAhead, target)
      : Math.min(TRANSCODE_MIN_BUFFER_AHEAD, target);
    var ahead = isFinite(currentAhead) ? currentAhead : 0;
    var next = Math.min(target - 10, ahead - 10);
    if (!isFinite(next)) next = target - 10;
    return Math.max(floor, Math.floor(next));
  }
  /** 缓冲区已经领先播放点足够多 (达到会话目标, 或会话已结束) 时才放行下一次读网络。 */
  function waitForBufferRoom(session) {
    return new Promise(function (resolve) {
      var settle = function () {
        if (session.roomTimer) { clearTimeout(session.roomTimer); session.roomTimer = null; }
        session.roomResolve = null;
        resolve();
      };
      session.roomResolve = settle;
      var check = function () {
        if (!isCurrentSession(session)) { settle(); return; }
        var target = isFinite(session.bufferAhead) && session.bufferAhead > 0 ? session.bufferAhead : TRANSCODE_BUFFER_AHEAD;
        if (bufferAheadSec() >= target) {
          session.roomTimer = setTimeout(check, 400);
          return;
        }
        settle();
      };
      check();
    });
  }
  /**
   * 把一块 fMP4 数据 append 进 SourceBuffer: 等 updateend, 处理 updating/QuotaExceeded。
   * 配额不足时先回收播放点之前 keepBack 之外的旧数据, 等 updateend 重试 append;
   * 若仍写不进 (如刚起播没有旧数据可删), 降级本次会话 bufferAhead 并轮询等播放消化后再写同一块,
   * 期间暂停读网络 (自然背压), 不直接让会话失败; 只有播放停住仍持续写不进才报错。
   */
  function appendTranscodeChunk(session, chunk) {
    return new Promise(function (resolve) {
      if (!isCurrentSession(session) || !session.sourceBuffer) { resolve(); return; }
      var sb = session.sourceBuffer;
      var settled = false;
      var retryTimer = null;
      var quotaStalledSince = 0;
      var lastQuotaCurrent = -1;
      var finish = function () {
        if (settled) return;
        settled = true;
        if (retryTimer) {
          clearTimeout(retryTimer);
          if (session.appendTimer === retryTimer) session.appendTimer = null;
          retryTimer = null;
        }
        if (session.resolveAppend === finish) session.resolveAppend = null;
        resolve();
      };
      session.resolveAppend = finish;
      var scheduleRetry = function (fn) {
        if (settled) return;
        if (retryTimer) clearTimeout(retryTimer);
        var timer = setTimeout(function () {
          if (session.appendTimer === timer) session.appendTimer = null;
          retryTimer = null;
          fn();
        }, TRANSCODE_QUOTA_RETRY_MS);
        retryTimer = timer;
        session.appendTimer = timer;
      };
      var write;
      var waitForQuotaRoom = function () {
        if (!isCurrentSession(session) || !session.sourceBuffer) { finish(); return; }
        var target = isFinite(session.bufferAhead) && session.bufferAhead > 0 ? session.bufferAhead : TRANSCODE_BUFFER_AHEAD;
        var next = degradeBufferAhead(target, bufferAheadSec());
        if (next < target) session.bufferAhead = next;
        if (player.ended) {
          failSession(session, "浏览器播放缓冲已满，无法继续转码播放。");
          finish();
          return;
        }
        var ct = isFinite(player.currentTime) ? player.currentTime : 0;
        if (!player.paused) {
          if (lastQuotaCurrent < 0 || Math.abs(ct - lastQuotaCurrent) > 0.05) {
            lastQuotaCurrent = ct;
            quotaStalledSince = Date.now();
          } else if (quotaStalledSince && Date.now() - quotaStalledSince > TRANSCODE_QUOTA_STALL_MS) {
            failSession(session, "浏览器播放缓冲已满，无法继续转码播放。");
            finish();
            return;
          }
        } else {
          lastQuotaCurrent = -1;
          quotaStalledSince = 0;
        }
        scheduleRetry(function () {
          if (!isCurrentSession(session) || !session.sourceBuffer) { finish(); return; }
          var buffered = session.sourceBuffer.buffered;
          var start = buffered && buffered.length ? buffered.start(0) : Number.NaN;
          var end = planQuotaEviction(start, isFinite(player.currentTime) ? player.currentTime : 0);
          if (end !== null) {
            try {
              if (session.sourceBuffer.updating) {
                session.sourceBuffer.addEventListener("updateend", function () {
                  scheduleRetry(function () { if (write) write(); });
                }, { once: true });
                return;
              }
              session.sourceBuffer.remove(0, end);
              session.sourceBuffer.addEventListener("updateend", function () {
                scheduleRetry(function () { if (write) write(); });
              }, { once: true });
              return;
            } catch (err) {}
          }
          if (write) write();
        });
      };
      write = function () {
        if (!isCurrentSession(session) || !session.sourceBuffer) { finish(); return; }
        if (sb.updating) {
          sb.addEventListener("updateend", write, { once: true });
          return;
        }
        try {
          sb.appendBuffer(chunk);
        } catch (err) {
          if (err && err.name === "QuotaExceededError") {
            var buffered = sb.buffered;
            var start = buffered && buffered.length ? buffered.start(0) : Number.NaN;
            var removeEnd = planQuotaEviction(start, isFinite(player.currentTime) ? player.currentTime : 0);
            if (removeEnd !== null) {
              try {
                if (sb.updating) {
                  sb.addEventListener("updateend", write, { once: true });
                  return;
                }
                sb.remove(0, removeEnd);
                sb.addEventListener("updateend", write, { once: true });
                return;
              } catch (err2) {}
            }
            waitForQuotaRoom();
            return;
          }
          failSession(session, "转码数据写入失败：" + ((err && err.message) || "未知错误"));
          finish();
          return;
        }
        sb.addEventListener("updateend", function () { finish(); }, { once: true });
      };
      if (sb.updating) {
        // 上一次 append 还没结束: 排队等 updateend 再写
        sb.addEventListener("updateend", write, { once: true });
      } else {
        write();
      }
    });
  }
  /** 逐 chunk 读转码/重封装流并追加: 每块等 append 完成 + 预读够会话目标 (默认 120s) 才读下一块 (自然背压)。 */
  function pumpTranscode(session) {
    if (!isCurrentSession(session) || !session.reader) return Promise.resolve();
    var readStartedAt = nowMs();
    return session.reader.read().then(function (result) {
      if (!isCurrentSession(session)) return;
      if (result && result.value && result.value.byteLength) {
        diagnosticsState.receiveBytes += result.value.byteLength;
        diagnosticsState.receiveReadMs += Math.max(1, nowMs() - readStartedAt);
      }
      if (result.done) {
        if (session.mode === "copy" && !session.hasData) {
          // 空响应对 copy 等于数据开始前失败: 静默退回原生直连
          fallbackCopyToDirect(session);
          return;
        }
        finishSession(session);
        return;
      }
      var chunk = result.value;
      if (!chunk || !chunk.byteLength) return pumpTranscode(session);
      return appendTranscodeChunk(session, chunk).then(function () {
        if (!isCurrentSession(session)) return;
        session.hasData = true;
        tryPositionCopy(session);
        return waitForBufferRoom(session).then(function () {
          return pumpTranscode(session);
        });
      });
    });
  }
  function finishSession(session) {
    if (!isCurrentSession(session)) return;
    session.ended = true;
    setBuffering(false);
    var sb = session.sourceBuffer;
    var ms = session.mediaSource;
    var tryEnd = function () {
      if (!isCurrentSession(session)) return;
      try {
        if (ms.readyState === "open" && (!sb || !sb.updating)) ms.endOfStream();
      } catch (err) {}
      if (playerState.duration <= 0) {
        // 服务端没给时长时, 用 MSE 算出的相对时长补上绝对总时长
        var d = player.duration;
        if (isFinite(d) && d > 0) {
          playerState.duration = playerState.offset + d;
          syncTimeUi();
        }
      }
    };
    if (sb && sb.updating) sb.addEventListener("updateend", tryEnd, { once: true });
    else tryEnd();
  }
  function startPlayerPlayback() {
    var attempt = player.play();
    if (attempt && attempt.catch) attempt.catch(function () {});
  }
  /**
   * copy 模式响应头给出真实流起点 kf 后: offset=kf, MSE 时长=总时长-kf,
   * 记录待定位相对秒 target-kf; 之后等该位置进入 buffered 再设 currentTime (不能从 kf 重播)。
   */
  function applyCopyOffset(session, kf) {
    session.streamOffset = kf;
    playerState.offset = kf;
    var total = playerState.duration;
    if (total > 0 && session.mediaSource && session.mediaSource.readyState === "open") {
      try { session.mediaSource.duration = Math.max(0.1, total - kf); } catch (err) {}
    }
    var target = isFinite(session.targetAbs) ? session.targetAbs : kf;
    session.startRel = Math.max(0, target - kf);
    syncTimeUi();
    tryPositionCopy(session);
  }
  /** 把 copy 会话定位到目标相对秒 (目标已缓冲/或 rel≈0) 后再开始播放; 只生效一次。 */
  function tryPositionCopy(session) {
    if (!isCurrentSession(session) || session.mode !== "copy" || session.positioned) return;
    if (session.startRel === null) return;
    var rel = isFinite(session.startRel) && session.startRel > 0 ? session.startRel : 0;
    if (rel <= 0.05) {
      session.positioned = true;
      try { player.currentTime = 0; } catch (err) {}
      syncTimeUi();
      if (session.autoPlay) startPlayerPlayback();
      return;
    }
    var ranges = player.buffered;
    var ready = false;
    if (ranges && ranges.length) {
      for (var i = 0; i < ranges.length; i++) {
        var start = ranges.start(i);
        var end = ranges.end(i);
        if (isFinite(start) && isFinite(end) && rel >= start + 0.02 && rel <= end - 0.02) {
          ready = true;
          break;
        }
      }
    }
    if (!ready) return;
    try { player.currentTime = rel; } catch (err) { return; }
    session.positioned = true;
    syncTimeUi();
    if (session.autoPlay) startPlayerPlayback();
  }
  /** copy 请求在数据开始前失败: 静默降级为原文件 native direct (从目标绝对秒续播), 不弹错误。 */
  function fallbackCopyToDirect(session) {
    if (!isCurrentSession(session)) return;
    var file = playerState.lastFile;
    // 若用户刚按过 ±10 还有待提交目标, 回退原文件时从该目标继续, 不丢掉意图。
    var pendingTarget = pendingSeek.target;
    var target = pendingTarget !== null
      ? pendingTarget
      : (isFinite(session.targetAbs) ? session.targetAbs : 0);
    if (!file) return;
    stopTranscode();
    startDirectPlayback(file, target, Boolean(session.autoPlay));
  }
  function startMseFetch(session, file, startSec) {
    var path = "/transcode/" + encodeURIComponent(String(file.id)) +
      (session.mode === "copy" ? "?mode=copy&start=" : "?start=") +
      Math.max(0, startSec).toFixed(3);
    if (diagnosticsState.sessionId) {
      path += "&session=" + encodeURIComponent(diagnosticsState.sessionId);
    }
    fetch(authUrl(path), { signal: session.controller.signal, cache: "no-store" }).then(function (res) {
      if (!isCurrentSession(session)) return;
      if (!res.ok) {
        return res.text().then(function (text) {
          var label = session.mode === "copy" ? "原文件缓冲播放失败 (" : "转码播放失败 (";
          var message = label + res.status + ")";
          if (text && text.length < 160 && text.indexOf("<") < 0) message += " " + text.trim();
          throw new Error(message);
        });
      }
      if (session.mode === "copy") {
        var offsetHeader = res.headers.get("X-Kura-Stream-Offset");
        var kf = Number(offsetHeader);
        if (offsetHeader === null || offsetHeader === "" || !isFinite(kf) || kf < 0) {
          throw new Error("服务端未返回流起点");
        }
        applyCopyOffset(session, kf);
      }
      if (!res.body || typeof res.body.getReader !== "function") {
        throw new Error("该浏览器不支持流式读取视频数据，无法缓冲播放。");
      }
      session.reader = res.body.getReader();
      return pumpTranscode(session);
    }).catch(function (err) {
      if (!isCurrentSession(session)) return;
      if (err && (err.name === "AbortError" || session.aborted)) return;
      if (session.mode === "copy" && !session.hasData) {
        fallbackCopyToDirect(session);
        return;
      }
      failSession(
        session,
        (err && err.message)
          ? err.message
          : (session.mode === "copy"
            ? "原文件缓冲播放失败，请重试或改用外部播放器。"
            : "转码播放失败，请重试或改用外部播放器。"),
      );
    });
  }
  /**
   * 从 startSec (绝对秒) 重建 MediaSource + fetch 视频流 (mode=transcode 转码 / mode=copy 原文件重封装)。
   * MSE 里的时间轴是相对的 (~0 开始), 用 playerState.offset (转码=startSec, 重封装=响应头给出的 kf)
   * 换算回绝对时间。
   */
  function startMsePlayback(file, startSec, autoPlay, mode, mime) {
    if (!file) return;
    var MS = window.MediaSource || window.WebKitMediaSource;
    var typeOk = false;
    if (MS && typeof MS.isTypeSupported === "function" && mime) {
      try { typeOk = Boolean(MS.isTypeSupported(mime)); } catch (err) { typeOk = false; }
    }
    if (mode === "transcode") {
      if (!capabilitiesState.loaded || !capabilitiesState.transcode || !MS || !typeOk) {
        var reason = !capabilitiesState.transcode
          ? "电脑端未找到 ffmpeg，无法转码播放；可复制直链用 VLC / MX。"
          : "当前浏览器不支持 MSE 转码播放；可复制直链用 VLC / MX。";
        cleanupPlayer();
        playerState.lastFile = file;
        playerBox.classList.add("has-src");
        setBuffering(false);
        setError(reason);
        updatePlayUi();
        return;
      }
    } else if (!MS || !typeOk || !mime) {
      // 重封装前提不满足时静默退回原生直连
      startDirectPlayback(file, startSec, Boolean(autoPlay));
      return;
    }
    var totalSec = Number(file.durationSec);
    if (!isFinite(totalSec) || totalSec <= 0) totalSec = 0;
    var start = isFinite(startSec) && startSec > 0 ? startSec : 0;
    if (totalSec > 0) start = Math.min(start, Math.max(0, totalSec - 0.5));

    stopTranscode();
    resetStageGestures();
    resetPlaybackDiagnostics("m");
    var generation = ++transcode.generation;
    playerState.lastFile = file;
    playerState.mode = mode;
    playerState.hasSrc = true;
    playerState.dragging = false;
    playerState.scrubbing = false;
    playerState.lastSeekTarget = null;
    playerState.dragWasPlaying = false;
    playerState.offset = start;
    playerState.duration = totalSec;
    playerState.pendingStartSec = null;
    playerState.pendingAutoPlay = false;
    setError("");
    pausePlayerForSwitch();
    player.removeAttribute("src");
    try { player.load(); } catch (err) {}
    playerBox.classList.add("has-src");
    setQualityLabel();
    setBuffering(true);
    timeCurrent.textContent = formatTime(start);
    timeTotal.textContent = "/ " + (totalSec > 0 ? formatTime(totalSec) : "--:--");
    setTimeline(start, totalSec, 0);

    var mediaSource;
    var objectUrl;
    try {
      mediaSource = new MS();
      objectUrl = URL.createObjectURL(mediaSource);
    } catch (err) {
      if (mode === "copy") {
        startDirectPlayback(file, start, Boolean(autoPlay));
        return;
      }
      cleanupPlayer();
      playerState.lastFile = file;
      playerBox.classList.add("has-src");
      setBuffering(false);
      setError("当前浏览器不支持 MSE 转码播放；可复制直链用 VLC / MX。");
      updatePlayUi();
      return;
    }
    var session = {
      generation: generation,
      mode: mode,
      mime: mime,
      mediaSource: mediaSource,
      objectUrl: objectUrl,
      controller: new AbortController(),
      reader: null,
      sourceBuffer: null,
      autoPlay: Boolean(autoPlay),
      ended: false,
      aborted: false,
      roomTimer: null,
      roomResolve: null,
      resolveAppend: null,
      appendTimer: null,
      bufferAhead: TRANSCODE_BUFFER_AHEAD,
      requestedStart: start,
      targetAbs: start,
      startRel: mode === "copy" ? null : 0,
      positioned: mode !== "copy",
      hasData: false,
      streamOffset: mode === "copy" ? null : start
    };
    transcode.session = session;
    if (playbackState.file === file) {
      playbackState.ready = true;
      maybeResetFinishedOnStart();
    }

    mediaSource.addEventListener("sourceopen", function () {
      if (!isCurrentSession(session)) return;
      if (playerState.duration > 0) {
        try { mediaSource.duration = Math.max(0.1, playerState.duration - playerState.offset); } catch (err) {}
      }
      try {
        session.sourceBuffer = mediaSource.addSourceBuffer(session.mime);
      } catch (err) {
        if (session.mode === "copy") {
          fallbackCopyToDirect(session);
          return;
        }
        failSession(session, "无法创建 MSE 播放缓冲（浏览器不支持 H.264 High / AAC 解码）。");
        return;
      }
      startMseFetch(session, file, session.requestedStart);
    });

    player.src = objectUrl;
    player.playbackRate = playerState.rate;
    try { player.load(); } catch (err) {}
    // copy 模式等响应头给出 kf 并定位到目标相对秒后再开播 (避免从 kf 重播)
    if (session.autoPlay && mode !== "copy") startPlayerPlayback();
    updatePlayUi();
  }

  function startTranscode(file, startSec, autoPlay) {
    startMsePlayback(file, startSec, autoPlay, "transcode", MSE_MIME);
  }
  function startCopyTranscode(file, startSec, autoPlay) {
    startMsePlayback(file, startSec, autoPlay, "copy", copyMimeFor(file));
  }
  function startDirectPlayback(file, start, autoPlay) {
    var shouldPlay = autoPlay === undefined ? true : Boolean(autoPlay);
    stopTranscode();
    resetStageGestures();
    resetPlaybackDiagnostics("d");
    playerState.lastFile = file;
    playerState.mode = "direct";
    playerState.offset = 0;
    playerState.hasSrc = true;
    playerState.dragging = false;
    playerState.scrubbing = false;
    playerState.lastSeekTarget = null;
    playerState.duration = 0;
    playerState.pendingStartSec = start > 0 ? start : null;
    playerState.pendingAutoPlay = start > 0 && shouldPlay;
    setQualityLabel();
    setError("");
    pausePlayerForSwitch();
    player.removeAttribute("src");
    try { player.load(); } catch (err) {}
    playerBox.classList.add("has-src");
    setBuffering(true);
    timeCurrent.textContent = formatTime(start);
    timeTotal.textContent = "/ --:--";
    setTimeline(start, 0, 0);
    player.src = authUrl(file.url);
    if (start <= 0) {
      try { player.currentTime = 0; } catch (err) {}
    }
    player.playbackRate = playerState.rate;
    beginProgressTracking(file, start);
    try { player.load(); } catch (err) {}
    if (start <= 0 && shouldPlay) startPlayerPlayback();
    updatePlayUi();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function playFile(file, startSec) {
    if (!file) return;
    closePlaybackInfo();
    transcodeRecovery.attempted = false;
    var start = isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
    // 切换文件/重播前先清掉旧的待提交 seek, 避免旧定时器影响新片; 再落下上一条真实进度。
    cancelPendingSeek();
    flushProgress();
    stopProgressTracking();
    if (fileNeedsTranscode(file)) {
      if (!capabilitiesState.loaded) {
        // 能力还没探回来: 先拉一次再决定, 不直接报错
        playerState.lastFile = file;
        setBuffering(true);
        loadCapabilities().then(function () {
          if (playerState.lastFile === file) playFile(file, start);
        });
        return;
      }
      beginProgressTracking(file, start);
      startTranscode(file, start, true);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    if (canPlayCopyMse(file)) {
      beginProgressTracking(file, start);
      startCopyTranscode(file, start, true);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    startDirectPlayback(file, start);
  }
  function togglePlay() {
    if (!playerState.hasSrc) {
      if (playerState.lastFile) playFile(playerState.lastFile);
      return;
    }
    // copy 会话还没定位到目标相对秒 (响应头/首块数据未到) 时不要从 kf=0 抢播
    if (playerState.mode === "copy" && transcode.session && !transcode.session.positioned) {
      transcode.session.autoPlay = true;
      return;
    }
    if (player.paused || player.ended) {
      var attempt = player.play();
      if (attempt && attempt.catch) attempt.catch(function () {});
    } else {
      player.pause();
    }
  }
  function setCurrentTime(target) {
    seekTo(target);
  }
  /** 把目标绝对秒钳制到 [0, duration-0.1]; 与 core 导出的 clampPlaybackTarget 同一规则。 */
  function clampSeekTarget(target) {
    var duration = playerState.duration;
    if (!isFinite(duration) || duration <= 0) return 0;
    var max = Math.max(0, duration - 0.1);
    if (!isFinite(target)) return 0;
    return Math.min(max, Math.max(0, target));
  }
  /**
   * 转码模式「缓冲内秒跳」判定: 目标相对 offset 落在 player.buffered 某个区间内时返回
   * 应设置的相对秒 (MSE 时间轴相对 offset), 否则返回 null 表示要重建转码会话。
   * 与 core 导出的 relativeSeekInBuffered 同一规则。
   */
  function relativeSeekInBuffered(ranges, offset, target, tolerance) {
    if (!ranges || !ranges.length) return null;
    if (!isFinite(offset) || !isFinite(target)) return null;
    var tol = tolerance === undefined ? 0.05 : (isFinite(tolerance) && tolerance > 0 ? tolerance : 0);
    var rel = target - offset;
    for (var i = 0; i < ranges.length; i++) {
      var start = ranges.start(i);
      var end = ranges.end(i);
      if (!isFinite(start) || !isFinite(end)) continue;
      if (end - start <= tol * 2) continue;
      if (rel >= start + tol && rel <= end - tol) return rel;
    }
    return null;
  }
  /** 与 core 导出的 accumulateSeekTarget 同一规则: 预览目标优先, 每次钳到 [0, duration-0.1]。 */
  function accumulateSeekTarget(pendingTarget, currentPosition, delta, duration) {
    var base = pendingTarget !== null && pendingTarget !== undefined && isFinite(pendingTarget)
      ? pendingTarget
      : (isFinite(currentPosition) ? currentPosition : 0);
    var step = isFinite(delta) ? delta : 0;
    return clampSeekTarget(base + step);
  }
  /** 连续 ±10s: 取消待提交的合并目标与定时器 (不触发 seek)。 */
  function cancelPendingSeek() {
    if (pendingSeek.timer) {
      clearTimeout(pendingSeek.timer);
      pendingSeek.timer = 0;
    }
    pendingSeek.target = null;
    pendingSeek.wasPlaying = false;
  }
  /** 当前目标是否真的在已知缓冲区间内 (MSE 相对 offset / 直连绝对时间轴; 不猜测未知缓冲)。 */
  function isTargetBufferedNow(target) {
    if (!player.buffered || !player.buffered.length) return false;
    if (isMseMode()) {
      return relativeSeekInBuffered(player.buffered, playerState.offset, target) !== null;
    }
    return relativeSeekInBuffered(player.buffered, 0, target) !== null;
  }
  /**
   * 连续 ±10 秒按键/按钮: 缓冲内立即 seek; 缓冲外把连续意图累加到预览目标,
   * 短暂合并窗口结束后只提交一次真实 seek/重建 (避免 MSE 连按反复重建)。
   */
  function requestSeekBy(delta) {
    if (!playerState.hasSrc || playerState.scrubbing) return;
    var duration = playerState.duration;
    if (!duration || duration <= 0) return;
    var base = pendingSeek.target !== null ? pendingSeek.target : absCurrentTime();
    var target = accumulateSeekTarget(pendingSeek.target, base, delta, duration);
    var resume = pendingSeek.target !== null
      ? pendingSeek.wasPlaying
      : (!player.paused || player.ended);
    if (isTargetBufferedNow(target)) {
      cancelPendingSeek();
      seekTo(target, resume);
      showControls();
      return;
    }
    pendingSeek.target = target;
    pendingSeek.wasPlaying = resume;
    if (pendingSeek.timer) clearTimeout(pendingSeek.timer);
    pendingSeek.timer = setTimeout(function () {
      var next = pendingSeek.target;
      var was = pendingSeek.wasPlaying;
      cancelPendingSeek();
      if (next !== null && playerState.hasSrc && playerState.duration > 0) {
        seekTo(next, was);
        showControls();
      }
    }, SEEK_COALESCE_MS);
    timeCurrent.textContent = formatTime(target);
    setTimeline(target, duration, computeBuffered());
    showControls();
  }
  /** 暂停等需要立刻落定待提交目标时调用; 返回是否提交了目标。 */
  function flushPendingSeek(wasPlayingOverride) {
    var target = pendingSeek.target;
    if (target === null) return false;
    var was = wasPlayingOverride === undefined ? pendingSeek.wasPlaying : Boolean(wasPlayingOverride);
    cancelPendingSeek();
    if (playerState.duration > 0) {
      seekTo(target, was);
      return true;
    }
    return false;
  }
  /**
   * 统一跳转入口 (±10 秒按钮 / 时间轴松手 / 键盘左右 / 画面横拖松手)。
   * 转码模式下目标落在已缓冲区间内就直接改 MSE 的相对 currentTime: 瞬时生效,
   * 不重建会话、不新起 ffmpeg 请求; 超出缓冲才回退到从目标秒重启转码。
   * 直连模式交给浏览器自己跳 (已缓冲区间浏览器也是瞬时的)。
   */
  function seekTo(target, wasPlaying) {
    var duration = playerState.duration;
    if (!duration || duration <= 0) return;
    // 任何显式 seek 都作废旧待提交目标, 避免旧定时器随后再跳一次。
    cancelPendingSeek();
    // 画面横拖进行中不接受其它入口的 seek (键盘/控件), 避免并发跳转; 松手时 finishGestureScrub 已先清掉 scrubbing。
    if (playerState.scrubbing) return;
    var clamped = clampSeekTarget(target);
    embedHostEvent("seek", clamped);
    // 未显式指定时: 正在播放或刚播完 (ended) 都视为要继续播
    var resume = wasPlaying === undefined ? (!player.paused || player.ended) : Boolean(wasPlaying);
    if (isMseMode()) {
      var rel = relativeSeekInBuffered(player.buffered, playerState.offset, clamped);
      if (rel !== null) {
        playerState.dragging = false;
        playerState.lastSeekTarget = null;
        playerState.dragWasPlaying = false;
        // 缓冲内跳是瞬时的: 先收起缓冲提示, seeking/seeked 事件会按需再驱动
        setBuffering(false);
        try { player.currentTime = rel; } catch (err) {}
        // copy 会话若还没完成初始定位, 这次缓冲内跳已经把播放点放到目标, 清掉待定位状态
        if (playerState.mode === "copy" && transcode.session && !transcode.session.positioned) {
          transcode.session.startRel = rel;
          transcode.session.positioned = true;
        }
        if (resume) {
          if (player.paused || player.ended) {
            var attempt = player.play();
            if (attempt && attempt.catch) attempt.catch(function () {});
          }
        } else if (!player.paused) {
          try { player.pause(); } catch (err) {}
        }
        syncTimeUi();
        updatePlayUi();
        scheduleSeekSave();
        showControls();
        return;
      }
      // 目标不在已缓冲区间内 (往回跳到本次流起点之前 / 往前超出缓冲): 从目标秒重建会话
      playerState.dragging = false;
      playerState.lastSeekTarget = null;
      playerState.dragWasPlaying = false;
      if (playerState.mode === "copy") startCopyTranscode(playerState.lastFile, clamped, resume);
      else startTranscode(playerState.lastFile, clamped, resume);
      scheduleSeekSave();
      showControls();
      return;
    }
    try { player.currentTime = clamped; } catch (err) {}
    syncTimeUi();
    scheduleSeekSave();
    showControls();
  }
  function timelineRatio(clientX) {
    var rect = timeline.getBoundingClientRect();
    if (!rect.width) return 0;
    var ratio = (clientX - rect.left) / rect.width;
    return Math.min(1, Math.max(0, ratio));
  }
  function previewSeek(ratio) {
    var duration = playerState.duration;
    if (!duration || duration <= 0) return;
    var target = ratio * duration;
    playerState.lastSeekTarget = target;
    timeCurrent.textContent = formatTime(target);
    setTimeline(target, duration, computeBuffered());
  }
  function endTimelineDrag(event, commit) {
    if (!playerState.dragging) return;
    playerState.dragging = false;
    var target = playerState.lastSeekTarget;
    playerState.lastSeekTarget = null;
    var wasPlaying = playerState.dragWasPlaying;
    playerState.dragWasPlaying = false;
    try { timeline.releasePointerCapture(event.pointerId); } catch (err) {}
    // 按下/移动只预览; 松手真实定位一次, 取消 (pointercancel) 零次定位。
    if (commit && target !== null && playerState.duration > 0) {
      seekTo(target, wasPlaying);
      showControls();
      return;
    }
    syncTimeUi();
    showControls();
  }

  /* ---------- 画面手势 (单击/双击/横拖) 与沉浸式控制层 ---------- */
  /** 与 core 导出的 computeScrubTarget 同一规则: startAbs + dx / width * min(duration, span), 再钳到 [0, duration-0.1]。 */
  function computeScrubTarget(startAbs, dx, width, duration, span) {
    if (!isFinite(duration) || duration <= 0) return 0;
    if (!isFinite(startAbs)) return 0;
    if (!isFinite(dx) || !isFinite(width) || width <= 0) return clampSeekTarget(startAbs);
    var spanSec = isFinite(span) && span > 0 ? span : SCRUB_SEEK_SPAN_SEC;
    var seekSpan = Math.min(duration, spanSec);
    return clampSeekTarget(startAbs + (dx / width) * seekSpan);
  }
  /** 与 core 导出的 classifyDragAxis 同一规则: 过阈值且 |dx|>|dy| 才是横向 scrub。 */
  function classifyDragAxis(dx, dy, threshold) {
    var ax = isFinite(dx) ? Math.abs(dx) : 0;
    var ay = isFinite(dy) ? Math.abs(dy) : 0;
    var limit = isFinite(threshold) && threshold >= 0 ? threshold : SCRUB_DRAG_THRESHOLD_PX;
    if (ax <= limit && ay <= limit) return "none";
    if (ax > limit && ax > ay) return "horizontal";
    if (ay > limit) return "vertical";
    return "none";
  }
  function formatScrubDelta(delta) {
    var rounded = Math.round(Number(delta) || 0);
    var sign = rounded < 0 ? "-" : "+";
    return (rounded < 0 ? "快退 " : "快进 ") + sign + formatTime(Math.abs(rounded));
  }
  function updateSeekHud(target, startAbs, duration) {
    if (!seekHud) return;
    if (hudFadeTimer) { clearTimeout(hudFadeTimer); hudFadeTimer = 0; }
    seekHud.hidden = false;
    seekHud.classList.remove("is-fading");
    seekHudTime.textContent = formatTime(target);
    seekHudTotal.textContent = "/ " + formatTime(duration);
    seekHudDelta.textContent = formatScrubDelta(target - startAbs);
  }
  function hideSeekHud(immediate) {
    if (!seekHud) return;
    if (hudFadeTimer) { clearTimeout(hudFadeTimer); hudFadeTimer = 0; }
    seekHud.classList.remove("is-fading");
    if (immediate || seekHud.hidden) {
      seekHud.hidden = true;
      return;
    }
    // 松手后可短暂保留 ~250ms 淡出
    seekHud.classList.add("is-fading");
    hudFadeTimer = setTimeout(function () {
      hudFadeTimer = 0;
      seekHud.hidden = true;
      seekHud.classList.remove("is-fading");
    }, HUD_FADE_MS);
  }
  function clearTapPending() {
    if (tapTimer) { clearTimeout(tapTimer); tapTimer = 0; }
    tapPending = false;
  }
  function canGestureToggle() {
    // 无源/错误/失败文件不自动重起; copy 会话未完成定位前也不抢播
    if (!playerState.hasSrc || !playerError.hidden) return false;
    if (playerState.mode === "copy" && transcode.session && !transcode.session.positioned) return false;
    return true;
  }
  function onStageTap() {
    if (tapPending) {
      // 第二击: 取消等待中的单击动作, 改为暂停/继续
      clearTapPending();
      if (canGestureToggle()) togglePlay();
      showControls();
      return;
    }
    tapPending = true;
    if (controlsHidden) {
      // 隐藏时单击立刻唤回控制层, 仍留双击窗口
      showControls();
      tapTimer = setTimeout(function () { tapTimer = 0; tapPending = false; }, TAP_TOGGLE_DELAY_MS);
      return;
    }
    if (canHideControls()) {
      // 显示且播放中: 延迟 ~280ms 再隐藏, 等第二击
      clearAutoHide();
      tapTimer = setTimeout(function () {
        tapTimer = 0;
        tapPending = false;
        if (canHideControls()) hideControls();
        else showControls();
      }, TAP_TOGGLE_DELAY_MS);
      return;
    }
    // 暂停/结束/缓冲/出错/无源: 只显示并保持控制层
    showControls();
    tapTimer = setTimeout(function () { tapTimer = 0; tapPending = false; }, TAP_TOGGLE_DELAY_MS);
  }
  function updateGestureScrub(event) {
    var duration = playerState.duration;
    if (!duration || duration <= 0) return;
    var dx = event.clientX - gestureState.startX;
    var target = computeScrubTarget(gestureState.startAbs, dx, gestureState.startWidth, duration, SCRUB_SEEK_SPAN_SEC);
    gestureState.target = target;
    updateSeekHud(target, gestureState.startAbs, duration);
    timeCurrent.textContent = formatTime(target);
    setTimeline(target, duration, computeBuffered());
  }
  function beginGestureScrub(event) {
    gestureState.mode = "scrub";
    gestureState.target = null;
    playerState.scrubbing = true;
    cancelPendingSeek();
    clearTapPending();
    showControls();
    updateGestureScrub(event);
  }
  function finishGestureScrub(commit) {
    var target = gestureState.target;
    var wasPlaying = gestureState.wasPlaying;
    gestureState.target = null;
    gestureState.mode = "none";
    playerState.scrubbing = false;
    if (!commit) {
      // pointercancel: 恢复预览不 seek, HUD 立刻收起
      hideSeekHud(true);
      syncTimeUi();
      showControls();
      return;
    }
    hideSeekHud(false);
    if (target !== null && playerState.duration > 0) {
      seekTo(target, wasPlaying);
    } else {
      syncTimeUi();
    }
    showControls();
  }
  /** 离开详情/切文件/出错时清理所有手势与自动隐藏计时器, 不让旧定时器改新状态。 */
  function resetStageGestures() {
    clearAutoHide();
    clearTapPending();
    if (hudFadeTimer) { clearTimeout(hudFadeTimer); hudFadeTimer = 0; }
    if (seekHud) {
      seekHud.hidden = true;
      seekHud.classList.remove("is-fading");
    }
    gestureState.pointerId = null;
    gestureState.mode = "none";
    gestureState.target = null;
    gestureState.wasPlaying = false;
    controlsHidden = false;
    if (playerBox) playerBox.classList.remove("controls-hidden");
  }
  if (gestureLayer) {
    gestureLayer.addEventListener("pointerdown", function (event) {
      if (gestureState.pointerId !== null) return; // 忽略第二根手指
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      gestureState.pointerId = event.pointerId;
      gestureState.startX = event.clientX;
      gestureState.startY = event.clientY;
      gestureState.startAbs = absCurrentTime();
      var rect = playerBox.getBoundingClientRect();
      gestureState.startWidth = rect && rect.width ? rect.width : 0;
      gestureState.mode = "pending";
      gestureState.wasPlaying = isPlayingNow();
      gestureState.target = null;
      try { gestureLayer.setPointerCapture(event.pointerId); } catch (err) {}
    });
    gestureLayer.addEventListener("pointermove", function (event) {
      if (gestureState.pointerId !== event.pointerId) return;
      var dx = event.clientX - gestureState.startX;
      var dy = event.clientY - gestureState.startY;
      if (gestureState.mode === "pending") {
        var axis = classifyDragAxis(dx, dy, SCRUB_DRAG_THRESHOLD_PX);
        if (axis === "horizontal" && playerState.duration > 0) {
          event.preventDefault();
          beginGestureScrub(event);
          return;
        }
        if (axis !== "none") {
          // 垂直滑动/无时长: 不 scrub, 也不当单击
          gestureState.mode = "ignored";
        }
        return;
      }
      if (gestureState.mode === "scrub") {
        event.preventDefault();
        updateGestureScrub(event);
      }
    });
    var endGesture = function (event, canceled) {
      if (gestureState.pointerId !== event.pointerId) return;
      var mode = gestureState.mode;
      try { gestureLayer.releasePointerCapture(event.pointerId); } catch (err) {}
      if (mode === "scrub") {
        finishGestureScrub(!canceled);
      } else if (mode === "pending" && !canceled) {
        gestureState.mode = "none";
        onStageTap();
      } else {
        gestureState.mode = "none";
      }
      gestureState.pointerId = null;
      gestureState.target = null;
    };
    gestureLayer.addEventListener("pointerup", function (event) { endGesture(event, false); });
    gestureLayer.addEventListener("pointercancel", function (event) { endGesture(event, true); });
  }
  // 操作控件/时间轴/顶部胶囊时保持控制层可见并重置自动隐藏计时; 隐藏时手势层接管
  playerBox.addEventListener("pointerdown", function (event) {
    if (event.target === gestureLayer) return;
    showControls();
  });
  playerBox.addEventListener("pointermove", function (event) {
    if (event.pointerType !== "mouse") return;
    if (gestureState.mode === "scrub") return;
    showControls();
  });
  playerBox.addEventListener("pointerenter", function (event) {
    if (event.pointerType !== "mouse") return;
    showControls();
  });
  playerBox.addEventListener("focusin", function () {
    showControls();
  });

  centerPlayBtn.addEventListener("click", togglePlay);
  playToggleBtn.addEventListener("click", togglePlay);
  back10Btn.addEventListener("click", function () {
    if (!playerState.hasSrc) return;
    requestSeekBy(-SEEK_STEP_SEC);
  });
  forward10Btn.addEventListener("click", function () {
    if (!playerState.hasSrc) return;
    requestSeekBy(SEEK_STEP_SEC);
  });
  speedBtn.addEventListener("click", function () {
    var idx = RATES.indexOf(playerState.rate);
    playerState.rate = RATES[(idx + 1) % RATES.length];
    player.playbackRate = playerState.rate;
    speedBtn.textContent = formatRate(playerState.rate);
  });
  if (infoBtn) {
    infoBtn.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (infoOpen) {
        closePlaybackInfo();
        showControls();
      } else {
        openPlaybackInfo();
      }
    });
  }
  if (infoClose) infoClose.addEventListener("click", function () {
    closePlaybackInfo();
    showControls();
  });
  if (infoScrim) infoScrim.addEventListener("click", function () {
    closePlaybackInfo();
    showControls();
  });

  timeline.addEventListener("pointerdown", function (event) {
    if (event.button !== undefined && event.button !== 0) return;
    if (!playerState.duration || playerState.duration <= 0) return;
    event.preventDefault();
    cancelPendingSeek();
    playerState.dragging = true;
    playerState.dragWasPlaying = !player.paused && !player.ended;
    try { timeline.setPointerCapture(event.pointerId); } catch (err) {}
    previewSeek(timelineRatio(event.clientX));
  });
  timeline.addEventListener("pointermove", function (event) {
    if (!playerState.dragging) return;
    event.preventDefault();
    previewSeek(timelineRatio(event.clientX));
    // 拖动中只预览, 不改 currentTime / 不重建会话; 松手才真实定位一次。
  });
  timeline.addEventListener("pointerup", function (event) { endTimelineDrag(event, true); });
  timeline.addEventListener("pointercancel", function (event) { endTimelineDrag(event, false); });
  timeline.addEventListener("keydown", function (event) {
    if (!playerState.duration || playerState.duration <= 0) return;
    // 左右方向键统一交给 document 上的全局处理, 避免焦点在时间轴上时一次按键跳两次
    if (event.key === "Home") { event.preventDefault(); setCurrentTime(0); showControls(); }
    else if (event.key === "End") { event.preventDefault(); setCurrentTime(playerState.duration - 0.1); showControls(); }
  });
  // 全局左右方向键: 后退/前进 10 秒 (详情页可见、有源且有时长、不在输入框/筛选抽屉里时生效)
  document.addEventListener("keydown", function (event) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (detailView.hidden || !filterPanel.hidden) return;
    var target = event.target;
    var tag = target && target.tagName ? target.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (target && target.isContentEditable)) return;
    if (!playerState.hasSrc || !(playerState.duration > 0)) return;
    event.preventDefault();
    requestSeekBy(event.key === "ArrowRight" ? SEEK_STEP_SEC : -SEEK_STEP_SEC);
    showControls();
  });

  ["loadstart", "waiting", "seeking"].forEach(function (name) {
    player.addEventListener(name, function () {
      if (name === "seeking" && playerState.dragging) return;
      if (name === "loadstart") setError("");
      if (name === "waiting" && playerState.hasSrc && diagnosticsState.hasStarted && !diagnosticsState.stalled) {
        diagnosticsState.stalled = true;
        diagnosticsState.rebufferCount += 1;
      }
      setBuffering(true);
    });
  });
  ["playing", "canplay", "seeked", "pause", "emptied"].forEach(function (name) {
    player.addEventListener(name, function () {
      if (name === "playing") {
        var firstFrame = !diagnosticsState.hasStarted;
        diagnosticsState.hasStarted = true;
        diagnosticsState.stalled = false;
        updatePlayUi();
        if (embedState.active && !embedState.autoplay) {
          embedState.autoplay = true;
          try { player.pause(); } catch (err) {}
        } else if (embedState.active) {
          if (firstFrame) embedHostEvent("first_frame", absCurrentTime());
          embedHostEvent("playing", absCurrentTime());
        }
      } else if (name === "canplay" || name === "seeked") {
        diagnosticsState.stalled = false;
      }
      setBuffering(false);
      if (name === "pause") {
        if (programmaticPausePending > 0) {
          programmaticPausePending -= 1;
          showControls();
          return;
        }
        if (pendingSeek.target !== null) {
          // 暂停前若有待提交的 ±10 目标: 立即落定到最终位置 (保持暂停), 再把新位置写入进度;
          // 不把旧位置/预览位置当成最终进度写库。
          flushPendingSeek(false);
          scheduleSeekSave();
        } else {
          flushProgress();
        }
        // 暂停时保持控制层可见 (即使之前处于自动隐藏)
        showControls();
      }
      if (name === "seeked" && !playerState.dragging && !playerState.scrubbing) scheduleSeekSave();
    });
  });
  player.addEventListener("error", function () {
    setBuffering(false);
    if (!playerState.hasSrc) return;
    var errorPendingTarget = pendingSeek.target;
    cancelPendingSeek();
    if (isMseMode()) {
      var errorSession = transcode.session;
      if (errorSession && playerState.mode === "copy" && !errorSession.hasData) {
        if (errorPendingTarget !== null) errorSession.targetAbs = errorPendingTarget;
        fallbackCopyToDirect(errorSession);
        return;
      }
      if (errorSession) {
        failSession(
          errorSession,
          playerState.mode === "copy"
            ? "原文件直连播放中断，请重试或复制直链用 VLC / MX。"
            : "转码播放中断，请重试或复制直链用 VLC / MX。",
        );
      }
      return;
    }
    // 失败源不记录虚构进度: 停掉跟踪/节流, 不把 0 或错误位置写进库。
    stopProgressTracking();
    setError("无法播放这个文件，可能文件损坏或浏览器不支持该格式。");
    showControls();
    updatePlayUi();
  });
  function onPlayerLoadedMetadata() {
    if (playerState.mode === "direct") {
      playbackState.ready = true;
      var pending = playerState.pendingStartSec;
      if (pending !== null) {
        // loadedmetadata 一次性把 currentTime 设置到续播点 (clamp 到 duration-0.5) 再播放。
        playerState.pendingStartSec = null;
        var mediaDuration = isFinite(player.duration) && player.duration > 0 ? player.duration : 0;
        var target = Math.max(0, Number(pending) || 0);
        if (mediaDuration > 0) target = Math.min(target, Math.max(0, mediaDuration - 0.5));
        try { player.currentTime = target; } catch (err) {}
        if (playerState.pendingAutoPlay) {
          playerState.pendingAutoPlay = false;
          var attempt = player.play();
          if (attempt && attempt.catch) attempt.catch(function () {});
        }
      }
    }
    if (playerState.mode === "copy" && transcode.session) tryPositionCopy(transcode.session);
    onDuration();
    maybeResetFinishedOnStart();
  }
  player.addEventListener("loadedmetadata", onPlayerLoadedMetadata);
  player.addEventListener("durationchange", onDuration);
  player.addEventListener("timeupdate", function () {
    if (playerState.dragging || playerState.scrubbing) return;
    syncTimeUi();
    if (!playbackState.active || !playbackState.ready) return;
    if (player.paused || player.ended) return;
    if (pendingSeek.target !== null) return;
    if (Date.now() - playbackState.lastSaveAt < PLAYBACK_SAVE_INTERVAL_MS) return;
    saveCurrentProgress();
  });
  player.addEventListener("progress", function () {
    if (playerState.dragging || playerState.scrubbing) return;
    if (!playerState.duration) return;
    setTimeline(uiCurrentTime(), playerState.duration, computeBuffered());
  });
  player.addEventListener("play", updatePlayUi);
  player.addEventListener("pause", updatePlayUi);
  player.addEventListener("playing", updatePlayUi);
  player.addEventListener("ended", function () {
    setBuffering(false);
    // 播放结束: 记 finished=true (即使当前绝对时间略低于 duration)。
    flushProgress({ finished: true });
    showControls();
    if (isMseMode()) {
      // MSE 会话已 endOfStream: 保留会话与已缓冲数据, 让后退/时间轴还能在缓冲内跳回去;
      // 真正释放留给切文件/返回列表 (cleanupPlayer)。
      updatePlayUi();
      return;
    }
    cleanupPlayer();
  });
  function onDuration() {
    var d = player.duration;
    if (isMseMode()) {
      // MSE 模式下 video.duration 是相对本次起点的; 已知总时长时不能被它覆盖
      if (playerState.duration > 0) {
        syncTimeUi();
        maybeResetFinishedOnStart();
        return;
      }
      if (isFinite(d) && d > 0) playerState.duration = playerState.offset + d;
      syncTimeUi();
      maybeResetFinishedOnStart();
      return;
    }
    playerState.duration = isFinite(d) && d > 0 ? d : 0;
    syncTimeUi();
    maybeResetFinishedOnStart();
  }
  // WebView 宿主 onPause/onStop/onDestroy 通过这两个受控入口暂停与保存进度 (不依赖页面可见性事件是否触发)。
  function pauseForHost() {
    cancelPendingSeek();
    flushProgress({ beacon: true });
    pausePlayerForSwitch();
  }
  function leaveForHost() {
    cancelPendingSeek();
    flushProgress({ beacon: true });
    stopTranscode();
    pausePlayerForSwitch();
  }
  window.__kuraHostPause = pauseForHost;
  window.__kuraHostLeave = leaveForHost;
  // 关页/退后台时主动断掉转码会话, 服务端随之杀掉 ffmpeg; 顺便用 beacon 落下最后进度。
  window.addEventListener("pagehide", function () {
    // 退出/生命周期: 取消未提交的预览目标, 只保存真实播放位置 (避免旧定时器/预览写进进度)。
    cancelPendingSeek();
    flushProgress({ beacon: true });
    stopTranscode();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") {
      cancelPendingSeek();
      flushProgress({ beacon: true });
    }
  });

  if (!document.pictureInPictureEnabled || typeof player.requestPictureInPicture !== "function") {
    pipBtn.hidden = true;
  } else {
    pipBtn.addEventListener("click", function () {
      if (document.pictureInPictureElement) {
        if (document.exitPictureInPicture) {
          var exitAttempt = document.exitPictureInPicture();
          if (exitAttempt && exitAttempt.catch) exitAttempt.catch(function () {});
        }
      } else if (playerState.hasSrc) {
        var pipAttempt = player.requestPictureInPicture();
        if (pipAttempt && pipAttempt.catch) pipAttempt.catch(function () {});
      }
    });
  }
  var landscapeMode = false;
  var landscapePending = false;
  var landscapeHintTimer = 0;
  var LANDSCAPE_HINT = "浏览器无法锁定横屏，请开启自动旋转后横置手机";

  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }
  function showPlayerHint(text) {
    if (!playerHint) return;
    playerHint.textContent = text;
    playerHint.hidden = false;
    if (landscapeHintTimer) clearTimeout(landscapeHintTimer);
    landscapeHintTimer = setTimeout(function () {
      landscapeHintTimer = 0;
      playerHint.hidden = true;
    }, 2600);
  }
  function hidePlayerHint() {
    if (landscapeHintTimer) {
      clearTimeout(landscapeHintTimer);
      landscapeHintTimer = 0;
    }
    if (playerHint) playerHint.hidden = true;
  }
  function unlockOrientation() {
    try {
      if (screen.orientation && typeof screen.orientation.unlock === "function") {
        screen.orientation.unlock();
      }
    } catch (err) {}
  }
  function lockLandscape() {
    return new Promise(function (resolve) {
      var orientation = screen.orientation;
      if (!orientation || typeof orientation.lock !== "function") {
        showPlayerHint(LANDSCAPE_HINT);
        resolve(false);
        return;
      }
      var result;
      try {
        result = orientation.lock("landscape");
      } catch (err) {
        showPlayerHint(LANDSCAPE_HINT);
        resolve(false);
        return;
      }
      if (result && typeof result.then === "function") {
        result.then(
          function () { resolve(true); },
          function () {
            showPlayerHint(LANDSCAPE_HINT);
            resolve(false);
          }
        );
        return;
      }
      resolve(true);
    });
  }
  function embedBridgeHost() {
    return Boolean(embedState.active && embedState.bridge);
  }
  function syncLandscapeUi() {
    if (!landscapeBtn) return;
    var active = embedBridgeHost() ? true : !!fullscreenElement();
    var label = active && landscapeMode ? "退出横屏" : active ? "锁定横屏播放" : "横屏播放";
    landscapeBtn.setAttribute("aria-label", label);
    landscapeBtn.title = label;
    landscapeBtn.setAttribute("aria-pressed", landscapeMode ? "true" : "false");
    landscapeBtn.classList.toggle("is-active", active && landscapeMode);
  }
  function applyLandscapeLock() {
    return lockLandscape().then(function (ok) {
      if (ok && fullscreenElement()) landscapeMode = true;
      syncLandscapeUi();
      return ok;
    });
  }
  function exitStageFullscreen() {
    if (embedBridgeHost()) {
      landscapeMode = false;
      embedState.nativeLandscape = false;
      embedState.bridge.setOrientation("portrait");
      syncLandscapeUi();
      return;
    }
    unlockOrientation();
    landscapeMode = false;
    landscapePending = false;
    hidePlayerHint();
    syncLandscapeUi();
    if (document.exitFullscreen) {
      var exitAttempt = document.exitFullscreen();
      if (exitAttempt && exitAttempt.catch) exitAttempt.catch(function () {});
    } else if (document.webkitExitFullscreen) {
      try { document.webkitExitFullscreen(); } catch (err) {}
    }
  }
  function onFullscreenChange() {
    if (embedBridgeHost()) {
      syncLandscapeUi();
      return;
    }
    var active = !!fullscreenElement();
    if (!active) {
      unlockOrientation();
      landscapeMode = false;
      landscapePending = false;
      hidePlayerHint();
    } else if (landscapePending) {
      landscapePending = false;
      applyLandscapeLock();
    }
    syncLandscapeUi();
    // 进出全屏/横屏后重新评估控制层显隐与自动隐藏计时
    showControls();
  }
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  syncLandscapeUi();

  fsBtn.addEventListener("click", function () {
    if (embedBridgeHost()) return;
    var active = fullscreenElement();
    if (active) {
      if (landscapeMode) unlockOrientation();
      landscapeMode = false;
      landscapePending = false;
      syncLandscapeUi();
      if (document.exitFullscreen) {
        var exitAttempt = document.exitFullscreen();
        if (exitAttempt && exitAttempt.catch) exitAttempt.catch(function () {});
      } else if (document.webkitExitFullscreen) {
        try { document.webkitExitFullscreen(); } catch (err) {}
      }
      return;
    }
    var request = playerBox.requestFullscreen || playerBox.webkitRequestFullscreen;
    if (request) {
      var fsAttempt;
      try { fsAttempt = request.call(playerBox); } catch (err) { return; }
      if (fsAttempt && fsAttempt.catch) fsAttempt.catch(function () {});
      return;
    }
    if (player.webkitEnterFullscreen) {
      try { player.webkitEnterFullscreen(); } catch (err) {}
    }
  });

  if (landscapeBtn) {
    landscapeBtn.addEventListener("click", function () {
      if (embedBridgeHost()) {
        landscapeMode = !landscapeMode;
        embedState.nativeLandscape = landscapeMode;
        embedState.bridge.setOrientation(landscapeMode ? "landscape" : "portrait");
        syncLandscapeUi();
        showControls();
        return;
      }
      var active = fullscreenElement();
      if (active && landscapeMode) {
        exitStageFullscreen();
        return;
      }
      if (active) {
        // 已是普通全屏: 只补锁横屏, 不退出全屏
        applyLandscapeLock();
        return;
      }
      var request = playerBox.requestFullscreen || playerBox.webkitRequestFullscreen;
      if (!request) {
        showPlayerHint(LANDSCAPE_HINT);
        return;
      }
      var attempt;
      try {
        attempt = request.call(playerBox);
      } catch (err) {
        showPlayerHint(LANDSCAPE_HINT);
        return;
      }
      if (attempt && typeof attempt.then === "function") {
        attempt.then(
          function () { applyLandscapeLock(); },
          function () {}
        );
      } else {
        landscapePending = true;
        if (fullscreenElement()) {
          landscapePending = false;
          applyLandscapeLock();
        }
      }
    });
  }

  /* ---------- 详情 ---------- */
  function setStageBg(url) {
    if (!url) {
      stageBg.hidden = true;
      stageBg.removeAttribute("src");
      stageBgSrc = "";
      return;
    }
    var full = authUrl(url);
    if (stageBgSrc === full) return;
    stageBgSrc = full;
    stageBg.hidden = true;
    stageBg.onload = function () { stageBg.hidden = false; };
    stageBg.onerror = function () { stageBg.hidden = true; };
    stageBg.src = full;
  }

  function copyText(text, button) {
    var labelNode = button.querySelector ? button.querySelector(".btn-label") : null;
    var done = function () {
      if (!labelNode) {
        var old = button.textContent;
        button.textContent = "已复制";
        setTimeout(function () { button.textContent = old; }, 1500);
        return;
      }
      var original = labelNode.textContent;
      labelNode.textContent = "已复制";
      setTimeout(function () { labelNode.textContent = original; }, 1500);
    };
    var fallback = function () {
      var area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (err) { ok = false; }
      document.body.removeChild(area);
      if (ok) done();
      else window.prompt("复制播放直链：", text);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  function progressSummaryText(progress) {
    if (!progress) return "";
    var duration = Number(progress.durationSec);
    if (progress.finished === true) {
      return duration > 0 ? "已看 · 共 " + formatTime(duration) : "已看";
    }
    var position = Number(progress.positionSec);
    if (!isFinite(position) || position < 1) return "";
    if (!isFinite(duration) || duration <= 0) return "看到 " + formatTime(position);
    var pct = Math.min(100, Math.max(0, Math.round((position / duration) * 100)));
    return "看到 " + formatTime(position) + " / " + pct + "% · 共 " + formatTime(duration);
  }

  function fileRowButtonLabel(file) {
    var progress = file && file.progress;
    if (progress && progress.finished === true) return "重新播放";
    if (isResumableProgress(progress)) return "继续";
    return "播放";
  }

  function fileStartSec(file) {
    var progress = file && file.progress;
    return isResumableProgress(progress) ? Number(progress.positionSec) : 0;
  }

  function updateDetailPlaybackUi() {
    if (!detailInfo.item || !detailInfo.files) return;
    var rows = detailBody.querySelectorAll(".file-row");
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var fileId = Number(row.getAttribute("data-file-id"));
      var file = null;
      for (var j = 0; j < detailInfo.files.length; j++) {
        if (Number(detailInfo.files[j].id) === fileId) { file = detailInfo.files[j]; break; }
      }
      if (!file) continue;
      var progressNode = row.querySelector(".file-progress");
      if (progressNode) {
        var text = progressSummaryText(file.progress);
        progressNode.textContent = text;
        progressNode.hidden = !text;
        progressNode.className = "file-progress" + (file.progress && file.progress.finished === true ? " is-watched" : "");
      }
      var label = row.querySelector(".file-play-btn .btn-label");
      if (label) label.textContent = fileRowButtonLabel(file);
    }
    renderWatchActions();
  }

  function renderWatchActions() {
    var item = detailInfo.item;
    var files = detailInfo.files;
    var box = document.getElementById("watch-actions");
    if (!box || !item || !files || files.length === 0) return;
    var resume = item.resume || null;
    var resumeFile = null;
    if (resume) {
      for (var i = 0; i < files.length; i++) {
        if (Number(files[i].id) === Number(resume.fileId)) { resumeFile = files[i]; break; }
      }
      if (!resumeFile) resume = null;
    }
    var watched = item.watched === true;
    var mode = resume ? "resume" : (watched ? "watched" : "start");
    var sig = mode + ":" + (resume ? (resume.fileId + "@" + Math.floor(Number(resume.positionSec) || 0)) : files[0].id);
    if (detailInfo.actionSig === sig) return;
    detailInfo.actionSig = sig;
    clear(box);
    function actionButton(className, label, onClick) {
      var button = el("button", className);
      button.type = "button";
      button.appendChild(svgIcon("play"));
      button.appendChild(el("span", "btn-label", label));
      button.addEventListener("click", onClick);
      return button;
    }
    if (resume && resumeFile) {
      box.appendChild(actionButton("btn btn-primary", "继续播放 " + formatTime(resume.positionSec), function () {
        playFile(resumeFile, Number(resume.positionSec));
      }));
      box.appendChild(actionButton("btn btn-ghost", "从头播放", function () {
        playFile(resumeFile, 0);
      }));
    } else if (watched) {
      box.appendChild(actionButton("btn btn-primary", "重新播放", function () {
        playFile(files[0], 0);
      }));
    } else {
      box.appendChild(actionButton("btn btn-primary", "从头播放", function () {
        playFile(files[0], 0);
      }));
    }
    var copyAllBtn = el("button", "btn btn-ghost");
    copyAllBtn.type = "button";
    copyAllBtn.appendChild(svgIcon("link"));
    copyAllBtn.appendChild(el("span", "btn-label", "复制直链给 VLC / MX"));
    copyAllBtn.addEventListener("click", function () {
      copyText(location.origin + authUrl(files[0].url), copyAllBtn);
    });
    box.appendChild(copyAllBtn);
  }

  function renderFileRow(file) {
    var row = el("div", "file-row");
    row.setAttribute("data-file-id", String(file.id));
    var ico = el("span", "file-ico");
    ico.setAttribute("aria-hidden", "true");
    ico.appendChild(svgIcon("film"));
    row.appendChild(ico);
    var info = el("div", "file-info");
    info.appendChild(el("div", "file-name", file.name));
    var bits = [];
    var ext = fileExtension(file.name);
    if (ext) bits.push(ext.toUpperCase());
    bits.push(formatSize(file.size));
    if (file.season !== null && file.season !== undefined) bits.push("S" + pad2(file.season));
    if (file.episode !== null && file.episode !== undefined) bits.push("E" + pad2(file.episode));
    var needsTranscode = file.directPlay === false;
    if (needsTranscode) bits.push(capabilitiesState.transcode ? "浏览器转码播放" : "需转码（未找到 ffmpeg）");
    else bits.push("直连播放");
    info.appendChild(el("div", "file-meta", bits.join(" · ")));
    var progressText = progressSummaryText(file.progress);
    var progressNode = el("div", "file-progress" + (file.progress && file.progress.finished === true ? " is-watched" : ""), progressText);
    progressNode.hidden = !progressText;
    info.appendChild(progressNode);
    if (needsTranscode) {
      if (capabilitiesState.transcode) {
        info.appendChild(el("div", "file-hint", "浏览器不支持原编码，播放时自动转码；VLC / MX 可直接用直链。"));
      } else {
        info.appendChild(el("div", "file-hint is-error", "电脑端未找到 ffmpeg，无法转码播放；可复制直链用 VLC / MX。"));
      }
    }
    row.appendChild(info);

    var actions = el("div", "file-actions");
    var playBtn = el("button", "btn btn-primary file-play-btn");
    playBtn.type = "button";
    playBtn.appendChild(svgIcon("play"));
    playBtn.appendChild(el("span", "btn-label", fileRowButtonLabel(file)));
    playBtn.addEventListener("click", function () { playFile(file, fileStartSec(file)); });
    var copyBtn = el("button", "btn btn-ghost");
    copyBtn.type = "button";
    copyBtn.appendChild(svgIcon("link"));
    copyBtn.appendChild(el("span", "btn-label", "复制直链"));
    copyBtn.addEventListener("click", function () {
      copyText(location.origin + authUrl(file.url), copyBtn);
    });
    actions.appendChild(playBtn);
    actions.appendChild(copyBtn);
    row.appendChild(actions);
    return row;
  }

  function renderDetail(item, files) {
    clear(detailBody);
    var posterWrap = el("div", "watch-poster");
    posterWrap.appendChild(buildPoster(item));
    var main = el("div", "watch-main");

    var eyebrowBits = [];
    var itemType = itemTypeLabel(item);
    if (itemType) eyebrowBits.push(itemType);
    var year = parseDateYear(item.release_date);
    if (year) eyebrowBits.push(year);
    if (item.duration_min) eyebrowBits.push(item.duration_min + " 分钟");
    if ((item.cracked === true) || eyebrowBits.length) {
      var tagline = el("div", "watch-tagline");
      if (item.cracked === true) tagline.appendChild(el("span", "pill pill-cracked", "破解"));
      if (eyebrowBits.length) tagline.appendChild(el("p", "eyebrow", eyebrowBits.join(" · ")));
      main.appendChild(tagline);
    }

    main.appendChild(el("h1", "", item.title || item.number || item.key));

    var codeBits = [];
    if (item.number) codeBits.push(item.number);
    if (item.studio) codeBits.push(item.studio);
    if (codeBits.length) main.appendChild(el("p", "watch-code", codeBits.join(" · ")));

    if (item.plot) main.appendChild(el("p", "plot", item.plot));

    if (files.length > 0) {
      var actions = el("div", "watch-actions");
      actions.id = "watch-actions";
      main.appendChild(actions);
    }

    var metaRows = [];
    if (item.studio) metaRows.push(["片商", item.studio]);
    if (item.label) metaRows.push(["厂牌", item.label]);
    if (item.series) metaRows.push(["系列", item.series]);
    if (item.directors && item.directors.length) metaRows.push(["导演", item.directors.join(" / ")]);
    if (item.actors && item.actors.length) metaRows.push(["演员", item.actors.join(" / ")]);
    if (item.tags && item.tags.length) metaRows.push(["标签", item.tags.join(" / ")]);
    if (item.release_date) metaRows.push(["发行日期", item.release_date]);
    if (item.duration_min) metaRows.push(["时长", item.duration_min + " 分钟"]);
    if (item.titleOriginal && item.titleOriginal !== (item.title || "")) metaRows.push(["原名", item.titleOriginal]);
    if (metaRows.length) {
      var dl = document.createElement("dl");
      dl.className = "meta-grid";
      metaRows.forEach(function (pair) {
        var cell = document.createElement("div");
        cell.appendChild(el("dt", "", pair[0]));
        cell.appendChild(el("dd", "", pair[1]));
        dl.appendChild(cell);
      });
      main.appendChild(dl);
    }

    var filesTitle = el("div", "files-title");
    filesTitle.appendChild(el("h3", "", "文件"));
    var totalSize = 0;
    files.forEach(function (file) { totalSize += Number(file.size) || 0; });
    var filesSummary = files.length + " 个文件" + (totalSize > 0 ? " · 共 " + formatSize(totalSize) : "");
    filesTitle.appendChild(el("span", "", filesSummary));
    main.appendChild(filesTitle);

    if (files.length === 0) {
      main.appendChild(el("div", "empty", "这个条目还没有登记视频文件。可能盘没插，或还没扫描到。"));
    } else {
      var list = el("div", "files");
      files.forEach(function (file) { list.appendChild(renderFileRow(file)); });
      main.appendChild(list);
    }

    detailBody.appendChild(posterWrap);
    detailBody.appendChild(main);
    renderWatchActions();
  }

  function openDetail(key) {
    var seq = ++detailSeq;
    cancelPendingSeek();
    flushProgress();
    detailInfo = { key: key, item: null, files: [], actionSig: "" };
    cleanupPlayer();
    playerState.lastFile = null;
    updatePlayUi();
    detailCrumb.textContent = key;
    stageNum.textContent = lastDigits(key);
    stageTitle.textContent = key;
    setStageBg(null);
    clear(detailBody);
    detailBody.appendChild(el("div", "empty", "加载中…"));
    fetchApi("/api/item?key=" + encodeURIComponent(key)).then(function (item) {
      if (seq !== detailSeq) return;
      // 等能力接口回来再渲染文件行, 才能准确显示「自动转码 / 未找到 ffmpeg」
      return loadCapabilities().then(function () {
        if (seq !== detailSeq) return;
        detailCrumb.textContent = item.number || key;
        stageNum.textContent = posterNumText(item);
        stageTitle.textContent = posterTitle(item);
        setStageBg(item.panorama || item.cover);
        var files = item.files || [];
        files.forEach(function (file) {
          if (!file.progress || typeof file.progress !== "object") file.progress = null;
        });
        item.watched = item.watched === true;
        item.resume = item.resume || null;
        detailInfo = { key: key, item: item, files: files, actionSig: "" };
        playerState.lastFile = files.length > 0 ? files[0] : null;
        updatePlayUi();
        renderDetail(item, files);
      });
    }).catch(function (err) {
      if (seq !== detailSeq) return;
      clear(detailBody);
      var box = el("div", "empty");
      box.appendChild(el("h3", "", "加载失败"));
      box.appendChild(el("p", "", (err && err.message ? err.message : String(err)) + "。检查电脑端 Kura 是否还开着。"));
      detailBody.appendChild(box);
    });
  }

  function keyFromHash() {
    var hash = location.hash || "";
    if (hash.indexOf("#item=") !== 0) return "";
    try { return decodeURIComponent(hash.slice(6)); } catch (err) { return ""; }
  }

  function route() {
    if (embedState.active) return;
    var key = keyFromHash();
    if (key) {
      if (!listView.hidden) state.listScrollY = window.scrollY;
      listView.hidden = true;
      detailView.hidden = false;
      openDetail(key);
      window.scrollTo(0, 0);
    } else {
      if (!detailView.hidden) {
        cancelPendingSeek();
        flushProgress();
        detailSeq++;
        cleanupPlayer();
        playerState.lastFile = null;
        updatePlayUi();
      }
      detailView.hidden = true;
      listView.hidden = false;
      if (!state.listLoaded) {
        loadItems(true);
      } else {
        renderActiveFilters();
        renderNav();
        renderQuickChips();
        updateHeader();
        window.scrollTo(0, state.listScrollY || 0);
      }
    }
  }

  document.getElementById("search-form").addEventListener("submit", function (event) {
    event.preventDefault();
    state.q = searchInput.value.trim();
    finishFilterChange(true);
  });
  document.getElementById("reload").addEventListener("click", function () {
    loadFacets();
    finishFilterChange(false);
  });
  moreBtn.addEventListener("click", function () {
    if (!state.loading) loadItems(false);
  });
  document.getElementById("back").addEventListener("click", function () {
    // 直接从详情链接进来时没有列表历史: 清 hash 回列表; 其余情况走浏览器返回, 不额外堆历史。
    if (state.listLoaded && history.length > 1) history.back();
    else location.hash = "";
  });

  filterOpenBtn.addEventListener("click", openFilterPanel);
  document.getElementById("filter-close").addEventListener("click", closeFilterPanel);
  filterScrim.addEventListener("click", closeFilterPanel);
  filterSearch.addEventListener("input", function () {
    state.filterQuery = filterSearch.value.trim().toLowerCase();
    renderFilterPanel();
  });
  document.getElementById("filter-clear").addEventListener("click", function () {
    state.draft = emptyFilters();
    state.filterQuery = "";
    filterSearch.value = "";
    renderFilterPanel();
  });
  document.getElementById("filter-apply").addEventListener("click", function () {
    state.filters = cloneFilters(state.draft);
    closeFilterPanel();
    finishFilterChange(true);
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && infoOpen) {
      closePlaybackInfo();
      showControls();
      return;
    }
    if (event.key === "Escape" && !filterPanel.hidden) {
      closeFilterPanel();
      return;
    }
    if (event.key === "/" && filterPanel.hidden && detailView.hidden) {
      var target = event.target;
      var tag = target && target.tagName ? target.tagName.toUpperCase() : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || (target && target.isContentEditable)) return;
      event.preventDefault();
      searchInput.focus();
    }
  });

  updateFilterButton();
  updatePlayUi();
  loadCapabilities();
  renderNav();
  renderQuickChips();
  updateHeader();
  window.addEventListener("hashchange", route);
  if (!initEmbedMode()) route();
  loadFacets();

  // PWA: 只在安全上下文 (HTTPS / localhost) 注册 Service Worker。
  // HTTP + 局域网 IP 不是安全上下文, 注册会直接抛错, 所以先判协议避免无谓的 console 报错。
  if (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1") {
    if ("serviceWorker" in navigator) {
      try {
        navigator.serviceWorker.register("/sw.js").catch(function () {});
      } catch (err) {
        // 注册失败不影响播放, 忽略
      }
    }
  }
})();
</script>
</body>
</html>`;
