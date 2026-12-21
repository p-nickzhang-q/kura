import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";
import { networkInterfaces } from "node:os";
import { pipeline } from "node:stream/promises";
import { AppError, EXIT } from "./exit";
import type { Runtime } from "./runtime";
import { listLibraries } from "./db/rows";
import { CONTENT_TYPES, CONTENT_TYPE_LABEL, DOMAIN_LABEL } from "./domain/types";
import { countItems, getItem, itemFacets, listItems, type ListItemOptions } from "./tasks/scrape";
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
 * 所有请求都要带随机 token; 只做 GET/HEAD; 只读库与已登记文件, 不写库、不转码。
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

export type LanRoute =
  | { name: "page" }
  | { name: "api-items" }
  | { name: "api-item" }
  | { name: "api-facets" }
  | { name: "image" }
  | { name: "video"; id: number | null }
  | { name: "not-found" };

export function classifyLanRoute(pathname: string): LanRoute {
  if (pathname === "/" || pathname === "/index.html") return { name: "page" };
  if (pathname === "/api/items") return { name: "api-items" };
  if (pathname === "/api/item") return { name: "api-item" };
  if (pathname === "/api/facets") return { name: "api-facets" };
  if (pathname === "/image") return { name: "image" };
  const match = /^\/video\/([^/]+)$/.exec(pathname);
  if (match) {
    let raw: string;
    try {
      raw = decodeURIComponent(match[1]!);
    } catch {
      return { name: "video", id: null };
    }
    return { name: "video", id: parseFileId(raw) };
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
  if (type && (CONTENT_TYPES as readonly string[]).includes(type)) filters.type = type;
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
  const rows = await Promise.all(
    result.items.map(async (item) => {
      const hasCover = Boolean(await resolveItemImagePath(rt, item.key, "cover"));
      return {
        ...summaryOf(item),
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
  return {
    ...summaryOf(item),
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
    files: files.map((row) => ({
      id: row.id,
      name: basename(row.path),
      size: row.size,
      season: row.season ?? null,
      episode: row.episode ?? null,
      url: `/video/${row.id}`,
    })),
  };
}

export interface LanServerInfo {
  port: number;
  urls: string[];
  hasLanAddress: boolean;
  close(): Promise<void>;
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

/** 启动内嵌服务; 默认端口被占用时自动顺序试后续端口。 */
export async function startLanServer(
  rt: Runtime,
  options: { token: string; port?: number; portAttempts?: number; host?: string },
): Promise<LanServerInfo> {
  if (!options.token) throw new AppError("手机播放缺少访问 token", EXIT.INTERNAL);
  const startPort = options.port ?? DEFAULT_LAN_PORT;
  const attempts = options.portAttempts ?? LAN_PORT_ATTEMPTS;
  const host = options.host ?? "0.0.0.0";
  const token = options.token;
  let lastCode: string | undefined;

  for (let i = 0; i < attempts; i++) {
    const port = startPort + i;
    const server = createServer((req, res) => {
      void handleLanRequest(rt, token, req, res).catch(() => {
        if (!res.headersSent) sendText(res, 500, "internal error", req.method === "HEAD");
        else res.destroy();
      });
    });
    try {
      await listen(server, port, host);
    } catch (err) {
      lastCode = (err as { code?: string } | null)?.code;
      try {
        server.close();
      } catch {
        // 尚未 listen 成功, close 可能直接抛; 忽略。
      }
      if (lastCode === "EADDRINUSE" || lastCode === "EACCES") continue;
      throw err;
    }

    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    const addresses = localIPv4Addresses();
    const built = buildLanUrls(actualPort, token, addresses);
    let closed = false;
    const close = (): Promise<void> => {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise((resolveClose) => {
        server.close(() => resolveClose());
        (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
        (server as Server & { closeIdleConnections?: () => void }).closeIdleConnections?.();
      });
    };
    return { port: actualPort, urls: built.urls, hasLanAddress: built.hasLanAddress, close };
  }

  throw new AppError(
    `局域网播放端口 ${startPort}–${startPort + attempts - 1} 都被占用，无法启动${lastCode ? ` (${lastCode})` : ""}`,
    EXIT.RETRYABLE,
    { startPort, attempts },
  );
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
      "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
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

  // 先鉴权再路由: 没带 token 的请求看不到任何库内容, 连路由是否存在也看不出来。
  if (!authorizeLanRequest(url, token)) {
    sendText(res, 404, "not found", head);
    return;
  }
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD", "Content-Length": "0" });
    res.end();
    return;
  }

  const route = classifyLanRoute(url.pathname);
  if (route.name === "page") {
    sendHtml(res, LAN_PLAYER_PAGE, head);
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
  sendText(res, 404, "not found", head);
}

const LAN_PLAYER_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0f1115">
<title>Kura 手机播放</title>
<style>
:root { color-scheme: dark; --bg:#0f1115; --panel:#171b23; --panel2:#1e232d; --line:#262b35; --text:#e6e8ee; --muted:#8b93a7; --accent:#5b8cff; --danger:#ff7b72; }
* { box-sizing: border-box; }
/* hidden 属性是布尔语义: 作者样式里的 .filter-panel{display:flex} / .badge{display:inline-flex}
   会覆盖 UA 的 [hidden]{display:none}, 所以这里必须强制隐藏所有带 hidden 的元素。 */
[hidden] { display: none !important; }
html, body { margin:0; padding:0; background:var(--bg); color:var(--text); font-family:ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif; }
body.modal-open { overflow:hidden; }
button, input { font:inherit; }
button { cursor:pointer; border:1px solid var(--line); background:var(--panel2); color:var(--text); border-radius:10px; padding:10px 14px; min-height:42px; }
button:active { transform:translateY(1px); }
button.primary { background:var(--accent); color:#0f1115; border-color:var(--accent); font-weight:600; }
button.ghost { background:transparent; }
input[type=search] { width:100%; min-width:0; background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:10px; padding:11px 12px; outline:none; }
input[type=search]:focus { border-color:var(--accent); }
#app { max-width:960px; margin:0 auto; padding:14px 14px calc(24px + env(safe-area-inset-bottom)); }
.top { display:flex; align-items:center; gap:10px; justify-content:space-between; margin:4px 0 12px; }
.top h1 { margin:0; font-size:21px; letter-spacing:.5px; }
.sub { margin:2px 0 0; color:var(--muted); font-size:12px; }
.crumb { color:var(--muted); font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.search-row { display:flex; gap:8px; margin-bottom:12px; }
.search { display:flex; gap:8px; flex:1; min-width:0; }
.search input { flex:1; }
.filter-open { position:relative; min-width:64px; white-space:nowrap; }
.badge { display:inline-flex; align-items:center; justify-content:center; min-width:18px; height:18px; padding:0 5px; margin-left:5px; border-radius:999px; background:var(--accent); color:#0f1115; font-size:11px; font-weight:700; line-height:1; vertical-align:middle; }
.banner { margin:0 0 12px; padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:var(--panel); color:var(--muted); font-size:13px; line-height:1.5; }
.banner.warn { color:#e5b567; border-color:#4a3f2a; }
.status { color:var(--muted); font-size:13px; margin:8px 0; min-height:18px; }
.status.warn { color:#e5b567; }
.active-filters { display:flex; flex-wrap:wrap; gap:8px; margin:0 0 12px; }
.chip { display:inline-flex; align-items:center; min-height:40px; padding:7px 11px; border-radius:999px; background:var(--panel2); border:1px solid var(--line); color:var(--text); font-size:12px; line-height:1.2; }
.chip-clear { border-color:var(--danger); color:var(--danger); }
.cards { display:grid; grid-template-columns:repeat(auto-fill, minmax(150px, 1fr)); gap:12px; }
.card { display:flex; flex-direction:column; padding:0; overflow:hidden; text-align:left; border-radius:14px; background:var(--panel); border:1px solid var(--line); }
.thumb { display:flex; width:100%; aspect-ratio:2/3; align-items:center; justify-content:center; background:var(--panel2); overflow:hidden; }
.thumb img { width:100%; height:100%; object-fit:cover; display:block; }
.ph { display:flex; align-items:center; justify-content:center; width:100%; height:100%; color:var(--muted); font-size:12px; }
.card-info { display:block; padding:9px 10px 11px; min-width:0; }
.card-title { display:block; font-size:13px; line-height:1.35; overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
.card-meta { display:block; margin-top:5px; color:var(--muted); font-size:11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.more { width:100%; margin-top:14px; }
.player { position:sticky; top:0; z-index:2; background:var(--bg); padding:8px 0 10px; border-bottom:1px solid var(--line); margin-bottom:10px; }
.player video { width:100%; max-height:56vh; background:#000; border-radius:10px; display:block; }
.player-buffer { position:absolute; top:18px; right:10px; z-index:1; padding:4px 9px; border-radius:999px; background:rgba(0,0,0,.65); color:#fff; font-size:12px; line-height:1.3; pointer-events:none; }
.player-bar { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:8px; }
.player-name { color:var(--muted); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; }
.detail { padding-top:4px; }
.hero { width:100%; max-height:320px; object-fit:contain; background:var(--panel); border-radius:12px; display:block; }
.hero-ph { display:flex; width:100%; height:180px; align-items:center; justify-content:center; color:var(--muted); background:var(--panel); border-radius:12px; font-size:13px; }
.detail h2 { margin:14px 0 6px; font-size:19px; line-height:1.4; }
.meta { color:var(--muted); font-size:13px; line-height:1.6; word-break:break-word; }
.kv { margin-top:10px; font-size:13px; line-height:1.7; color:var(--text); }
.kv b { color:var(--muted); font-weight:500; margin-right:6px; }
.plot { margin-top:12px; color:var(--text); font-size:14px; line-height:1.7; white-space:pre-wrap; }
.section-title { margin:20px 0 8px; font-size:14px; color:var(--muted); font-weight:600; }
.files { display:flex; flex-direction:column; gap:10px; }
.file { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:12px; }
.file-name { font-size:13px; line-height:1.45; word-break:break-all; }
.file-meta { color:var(--muted); font-size:12px; margin-top:4px; }
.file-actions { display:flex; gap:8px; margin-top:10px; flex-wrap:wrap; }
.file-actions button { flex:1; min-width:120px; }
.empty { padding:28px 16px; text-align:center; color:var(--muted); font-size:14px; line-height:1.7; border:1px dashed var(--line); border-radius:12px; }
.scrim { position:fixed; inset:0; z-index:20; background:rgba(0,0,0,.58); }
.filter-panel { position:fixed; left:0; right:0; bottom:0; z-index:21; display:flex; flex-direction:column; max-height:90vh; background:var(--panel); border-top:1px solid var(--line); border-radius:16px 16px 0 0; }
.filter-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:10px 14px; border-bottom:1px solid var(--line); }
.filter-head h2 { margin:0; font-size:16px; }
.filter-head button { min-width:42px; padding:8px 12px; }
.filter-body { flex:1; overflow-y:auto; padding:10px 14px 16px; -webkit-overflow-scrolling:touch; }
.filter-foot { display:flex; gap:10px; padding:10px 14px calc(12px + env(safe-area-inset-bottom)); border-top:1px solid var(--line); background:var(--panel); }
.filter-foot button { flex:1; min-height:44px; }
.fgroup { margin:0 0 16px; }
.fgroup h3 { margin:0 0 8px; font-size:13px; color:var(--muted); font-weight:600; }
.fgroup .hint { color:var(--muted); font-weight:400; font-size:11px; margin-left:6px; }
.fsearch { margin-bottom:2px; }
.chips { display:flex; flex-wrap:wrap; gap:8px; }
.opt { min-height:40px; padding:8px 12px; border-radius:999px; background:var(--panel2); border:1px solid var(--line); color:var(--text); font-size:13px; line-height:1.25; }
.opt.on { border-color:var(--accent); background:rgba(91,140,255,.18); color:#cfe0ff; }
.opt .n { color:var(--muted); margin-left:5px; font-size:11px; }
.fempty { color:var(--muted); font-size:12px; padding:4px 0; }
</style>
</head>
<body>
<main id="app">
  <section id="list-view">
    <header class="top">
      <div>
        <h1>Kura</h1>
        <p class="sub" id="list-sub">局域网手机播放</p>
      </div>
      <button id="reload" class="ghost" type="button">刷新</button>
    </header>
    <div class="search-row">
      <form id="search-form" class="search">
        <input id="search-input" type="search" placeholder="搜番号 / 标题 / 演员 / 标签" autocomplete="off" aria-label="搜索影片">
        <button type="submit">搜索</button>
      </form>
      <button id="filter-open" class="filter-open" type="button" aria-label="筛选">筛选<span id="filter-count" class="badge" hidden></span></button>
    </div>
    <div id="active-filters" class="active-filters" hidden></div>
    <div id="banner" class="banner" hidden></div>
    <div id="list-status" class="status"></div>
    <div id="cards" class="cards"></div>
    <button id="more" class="more" type="button" hidden>加载更多</button>
  </section>

  <section id="detail-view" hidden>
    <header class="top">
      <button id="back" class="ghost" type="button">← 返回</button>
      <span id="detail-crumb" class="crumb"></span>
    </header>
    <div id="player-box" class="player" hidden>
      <video id="player" controls playsinline preload="auto"></video>
      <div id="player-buffer" class="player-buffer" hidden>缓冲中…</div>
      <div class="player-bar">
        <span id="player-name" class="player-name"></span>
        <button id="close-player" class="ghost" type="button">收起</button>
      </div>
    </div>
    <article id="detail-body" class="detail"></article>
  </section>
</main>

<div id="filter-scrim" class="scrim" hidden></div>
<aside id="filter-panel" class="filter-panel" hidden aria-label="筛选面板">
  <header class="filter-head">
    <h2>筛选</h2>
    <button id="filter-close" class="ghost" type="button" aria-label="关闭筛选">✕</button>
  </header>
  <div id="filter-body" class="filter-body">
    <div id="filter-status" class="status"></div>
    <section class="fgroup">
      <h3>快捷</h3>
      <div id="f-quick" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>状态<span class="hint">单选</span></h3>
      <div id="f-state" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>类型<span class="hint">单选</span></h3>
      <div id="f-type" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>搜候选</h3>
      <input id="filter-search" class="fsearch" type="search" placeholder="搜片商 / 厂牌 / 系列 / 导演 / 标签 / 演员" autocomplete="off" aria-label="搜片商厂牌系列导演标签演员">
    </section>
    <section class="fgroup">
      <h3>片商<span class="hint">单选</span></h3>
      <div id="f-studio" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>厂牌<span class="hint">单选</span></h3>
      <div id="f-label" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>系列<span class="hint">单选</span></h3>
      <div id="f-series" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>导演<span class="hint">单选</span></h3>
      <div id="f-director" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>标签<span class="hint">多选 · 同时包含</span></h3>
      <div id="f-tags" class="chips"></div>
    </section>
    <section class="fgroup">
      <h3>演员<span class="hint">多选 · 任一</span></h3>
      <div id="f-actors" class="chips"></div>
    </section>
  </div>
  <footer class="filter-foot">
    <button id="filter-clear" type="button">清空全部</button>
    <button id="filter-apply" type="button" class="primary">完成</button>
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
  var STATE_LABEL = { unscraped: "未刮削", scraped: "已刮削", exhausted: "抓取失败" };
  var MULTI_LIMIT = 30;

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

  var state = {
    offset: 0,
    limit: 24,
    q: "",
    total: 0,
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
  var detailBody = document.getElementById("detail-body");
  var detailCrumb = document.getElementById("detail-crumb");
  var playerBox = document.getElementById("player-box");
  var player = document.getElementById("player");
  var playerBuffer = document.getElementById("player-buffer");
  var playerName = document.getElementById("player-name");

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

  function formatSize(bytes) {
    var n = Number(bytes) || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + " GB";
    if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
    return n + " B";
  }

  function showBanner(message, warn) {
    if (!message) { bannerEl.hidden = true; bannerEl.textContent = ""; bannerEl.className = "banner"; return; }
    bannerEl.hidden = false;
    bannerEl.textContent = message;
    bannerEl.className = warn ? "banner warn" : "banner";
  }

  function makeCover(url, altText) {
    var wrap = el("span", "thumb");
    if (!url) {
      wrap.appendChild(el("span", "ph", "无封面"));
      return wrap;
    }
    var img = document.createElement("img");
    img.loading = "lazy";
    img.alt = altText || "";
    img.src = authUrl(url);
    var ph = el("span", "ph", "无封面");
    ph.style.display = "none";
    img.onerror = function () { img.style.display = "none"; ph.style.display = "flex"; };
    wrap.appendChild(img);
    wrap.appendChild(ph);
    return wrap;
  }

  function renderCard(item) {
    var card = document.createElement("button");
    card.type = "button";
    card.className = "card";
    card.appendChild(makeCover(item.cover, item.title || item.number));
    var info = el("span", "card-info");
    info.appendChild(el("span", "card-title", item.title || item.number));
    var meta = [item.number];
    if (item.release_date) meta.push(String(item.release_date).slice(0, 4));
    if (item.contentTypeLabel) meta.push(item.contentTypeLabel);
    info.appendChild(el("span", "card-meta", meta.join(" · ")));
    card.appendChild(info);
    card.addEventListener("click", function () {
      location.hash = "item=" + encodeURIComponent(item.key);
    });
    return card;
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

  function renderActiveFilters() {
    clear(activeFiltersEl);
    var f = state.filters;
    var chips = [];
    if (state.q) {
      chips.push({ label: "搜索: " + state.q, remove: function () { state.q = ""; searchInput.value = ""; } });
    }
    if (f.type) chips.push({ label: "类型: " + (TYPE_LABEL[f.type] || f.type), remove: function () { f.type = ""; } });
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
      var button = el("button", "chip", chip.label + " ×");
      button.type = "button";
      button.addEventListener("click", function () {
        chip.remove();
        renderActiveFilters();
        loadItems(true);
      });
      activeFiltersEl.appendChild(button);
    });
    var clearBtn = el("button", "chip chip-clear", "清空筛选");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", function () {
      state.filters = emptyFilters();
      state.q = "";
      searchInput.value = "";
      state.filterQuery = "";
      filterSearch.value = "";
      renderActiveFilters();
      loadItems(true);
    });
    activeFiltersEl.appendChild(clearBtn);
    updateFilterButton();
  }

  function buildItemsPath(offset) {
    var parts = ["limit=" + state.limit, "offset=" + offset];
    function add(key, value) {
      if (value === undefined || value === null || value === "" || value === false) return;
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    }
    add("q", state.q);
    var f = state.filters;
    add("type", f.type);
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
      clear(cardsEl);
      moreBtn.hidden = true;
      renderActiveFilters();
    }
    var seq = ++state.loadSeq;
    state.loading = true;
    statusEl.textContent = "加载中…";
    fetchApi(buildItemsPath(state.offset)).then(function (data) {
      if (seq !== state.loadSeq) return;
      state.total = data.total || 0;
      (data.items || []).forEach(function (item) { cardsEl.appendChild(renderCard(item)); });
      state.offset += (data.items || []).length;
      state.listLoaded = true;
      if (state.total === 0) {
        statusEl.textContent = "";
        var filtered = state.q || activeFiltersCount() > 0;
        cardsEl.appendChild(el("div", "empty", filtered
          ? "没有符合条件的影片，试试移除筛选或换关键词。"
          : "库里还没有影片。请先在电脑端的 Kura 里扫描、刮削，再回来刷新。"));
        showBanner("", false);
      } else {
        statusEl.textContent = "已显示 " + state.offset + " / 共 " + state.total + " 条";
        showBanner("", false);
      }
      moreBtn.hidden = state.offset >= state.total;
      moreBtn.textContent = "加载更多";
    }).catch(function (err) {
      if (seq !== state.loadSeq) return;
      statusEl.textContent = "";
      showBanner("加载失败：" + (err && err.message ? err.message : String(err)) + "。请确认电脑端 Kura 还开着、手机和电脑在同一 Wi-Fi。", true);
    }).then(function () {
      if (seq === state.loadSeq) state.loading = false;
    });
  }

  function optionChip(text, active, onClick) {
    var button = el("button", "opt" + (active ? " on" : ""), text);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
  }

  function facetText(value, count) {
    return value + (count !== undefined && count !== null ? " (" + count + ")" : "");
  }

  function facetList(key) {
    var facets = state.facets;
    var list = facets && Array.isArray(facets[key]) ? facets[key] : [];
    return list.filter(function (item) { return item && item.value !== undefined && item.value !== null; });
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
      box.appendChild(optionChip(facetText(item.value, item.count), item.value === selected, function () {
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
      box.appendChild(optionChip(facetText(item.value, item.count), active, function () {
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
      filterStatusEl.className = "status";
      filterStatusEl.textContent = "候选加载中…";
    } else if (state.facetsError) {
      filterStatusEl.hidden = false;
      filterStatusEl.className = "status warn";
      filterStatusEl.textContent = "候选加载失败：" + state.facetsError + "（仍可按快捷 / 状态 / 类型筛选）";
    } else {
      filterStatusEl.hidden = true;
      filterStatusEl.className = "status";
      filterStatusEl.textContent = "";
    }

    var quickBox = document.getElementById("f-quick");
    clear(quickBox);
    [
      { key: "favorite", label: "★ 收藏", count: facets ? facets.favorites : null },
      { key: "cracked", label: "破解", count: facets ? facets.cracked : null },
      { key: "missing", label: "缺封面", count: facets ? facets.missingPoster : null }
    ].forEach(function (def) {
      quickBox.appendChild(optionChip(facetText(def.label, def.count), f[def.key] === true, function () {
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
      stateBox.appendChild(optionChip(facetText(def.label, def.count), f.state === def.value, function () {
        f.state = def.value;
        renderFilterPanel();
      }));
    });

    var typeBox = document.getElementById("f-type");
    clear(typeBox);
    var typeCounts = {};
    facetList("type").forEach(function (item) { typeCounts[String(item.value)] = item.count; });
    var typeOrder = Object.keys(TYPE_LABEL);
    Object.keys(typeCounts).forEach(function (value) {
      if (typeOrder.indexOf(value) < 0) typeOrder.push(value);
    });
    typeBox.appendChild(optionChip("全部", f.type === "", function () {
      f.type = "";
      renderFilterPanel();
    }));
    typeOrder.forEach(function (value) {
      typeBox.appendChild(optionChip(
        facetText(TYPE_LABEL[value] || value, typeCounts[value]),
        f.type === value,
        function () {
          f.type = f.type === value ? "" : value;
          renderFilterPanel();
        }
      ));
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
    state.facetsLoading = true;
    state.facetsError = "";
    if (!filterPanel.hidden) renderFilterPanel();
    fetchApi("/api/facets?limit=80").then(function (data) {
      state.facets = data;
    }).catch(function (err) {
      state.facetsError = err && err.message ? err.message : String(err);
    }).then(function () {
      state.facetsLoading = false;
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

  function metaLine(parts) {
    return parts.filter(function (part) { return part !== "" && part !== null && part !== undefined; }).join(" · ");
  }

  function copyText(text, button) {
    var done = function () {
      var old = button.textContent;
      button.textContent = "已复制";
      setTimeout(function () { button.textContent = old; }, 1500);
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

  function setBuffering(visible) {
    playerBuffer.hidden = !visible;
  }

  function playFile(file) {
    playerBox.hidden = false;
    playerName.textContent = file.name;
    setBuffering(true);
    player.src = authUrl(file.url);
    player.load();
    var attempt = player.play();
    if (attempt && attempt.catch) attempt.catch(function () {});
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function detailRow(label, value) {
    var row = el("div", "kv");
    row.appendChild(el("b", "", label));
    row.appendChild(document.createTextNode(value));
    return row;
  }

  function openDetail(key) {
    detailCrumb.textContent = key;
    clear(detailBody);
    detailBody.appendChild(el("div", "empty", "加载中…"));
    fetchApi("/api/item?key=" + encodeURIComponent(key)).then(function (item) {
      clear(detailBody);
      detailCrumb.textContent = item.title || item.number;
      var heroUrl = item.panorama || item.cover;
      if (heroUrl) {
        var hero = document.createElement("img");
        hero.className = "hero";
        hero.alt = item.title || item.number;
        hero.src = authUrl(heroUrl);
        hero.onerror = function () { hero.style.display = "none"; };
        detailBody.appendChild(hero);
      } else {
        detailBody.appendChild(el("div", "hero-ph", "无封面"));
      }
      detailBody.appendChild(el("h2", "", item.title || item.number));
      detailBody.appendChild(el("div", "meta", metaLine([
        item.number,
        item.contentTypeLabel,
        item.domainLabel,
        item.release_date ? String(item.release_date).slice(0, 4) : "",
        item.duration_min ? item.duration_min + " 分钟" : ""
      ])));
      if (item.studio) detailBody.appendChild(detailRow("片商", item.studio));
      if (item.label) detailBody.appendChild(detailRow("厂牌", item.label));
      if (item.series) detailBody.appendChild(detailRow("系列", item.series));
      if (item.directors && item.directors.length) detailBody.appendChild(detailRow("导演", item.directors.join(" / ")));
      if (item.actors && item.actors.length) detailBody.appendChild(detailRow("演员", item.actors.join(" / ")));
      if (item.tags && item.tags.length) detailBody.appendChild(detailRow("标签", item.tags.join(" / ")));
      if (item.plot) {
        var plot = el("div", "plot", item.plot);
        detailBody.appendChild(plot);
      }

      detailBody.appendChild(el("div", "section-title", "文件（" + (item.files || []).length + "）"));
      if (!item.files || item.files.length === 0) {
        detailBody.appendChild(el("div", "empty", "这个条目还没有登记视频文件。可能盘没插，或还没扫描到。"));
        return;
      }
      var list = el("div", "files");
      item.files.forEach(function (file) {
        var box = el("div", "file");
        box.appendChild(el("div", "file-name", file.name));
        var bits = [formatSize(file.size)];
        if (file.season !== null && file.season !== undefined) {
          bits.push("S" + String(file.season).padStart(2, "0"));
        }
        if (file.episode !== null && file.episode !== undefined) {
          bits.push("E" + String(file.episode).padStart(2, "0"));
        }
        box.appendChild(el("div", "file-meta", bits.join(" · ")));
        var actions = el("div", "file-actions");
        var playBtn = el("button", "primary", "播放");
        playBtn.type = "button";
        playBtn.addEventListener("click", function () { playFile(file); });
        var copyBtn = el("button", "", "复制直链（VLC / MX）");
        copyBtn.type = "button";
        copyBtn.addEventListener("click", function () {
          var full = location.origin + authUrl(file.url);
          copyText(full, copyBtn);
        });
        actions.appendChild(playBtn);
        actions.appendChild(copyBtn);
        box.appendChild(actions);
        list.appendChild(box);
      });
      detailBody.appendChild(list);
    }).catch(function (err) {
      clear(detailBody);
      detailBody.appendChild(el("div", "empty", "加载失败：" + (err && err.message ? err.message : String(err)) + "。检查电脑端 Kura 是否还开着。"));
    });
  }

  function keyFromHash() {
    var hash = location.hash || "";
    if (hash.indexOf("#item=") !== 0) return "";
    try { return decodeURIComponent(hash.slice(6)); } catch (err) { return ""; }
  }

  function route() {
    var key = keyFromHash();
    if (key) {
      if (!listView.hidden) state.listScrollY = window.scrollY;
      listView.hidden = true;
      detailView.hidden = false;
      openDetail(key);
    } else {
      detailView.hidden = true;
      listView.hidden = false;
      player.pause();
      player.removeAttribute("src");
      player.load();
      setBuffering(false);
      playerBox.hidden = true;
      if (!state.listLoaded) {
        loadItems(true);
      } else {
        renderActiveFilters();
        window.scrollTo(0, state.listScrollY || 0);
      }
    }
  }

  document.getElementById("search-form").addEventListener("submit", function (event) {
    event.preventDefault();
    state.q = searchInput.value.trim();
    loadItems(true);
  });
  document.getElementById("reload").addEventListener("click", function () {
    loadItems(true);
  });
  moreBtn.addEventListener("click", function () {
    if (!state.loading) loadItems(false);
  });
  document.getElementById("back").addEventListener("click", function () {
    if (history.length > 1) history.back();
    else location.hash = "";
  });
  document.getElementById("close-player").addEventListener("click", function () {
    player.pause();
    setBuffering(false);
    playerBox.hidden = true;
  });

  // 拖动/开头缓冲时给个轻提示; 可播放或播放恢复后收起。不拦截点击, 不遮挡视频控制条。
  ["loadstart", "waiting", "seeking"].forEach(function (name) {
    player.addEventListener(name, function () { setBuffering(true); });
  });
  ["playing", "canplay", "seeked", "error", "emptied"].forEach(function (name) {
    player.addEventListener(name, function () { setBuffering(false); });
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
    state.listScrollY = 0;
    window.scrollTo(0, 0);
    loadItems(true);
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !filterPanel.hidden) closeFilterPanel();
  });

  updateFilterButton();
  window.addEventListener("hashchange", route);
  route();
})();
</script>
</body>
</html>`;

