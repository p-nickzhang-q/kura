/**
 * 媒体文件响应的规划 (纯函数): Range / If-Range / If-None-Match / If-Modified-Since / ETag。
 * 传输无关: 桌面内嵌 LAN 与 packages/server 共用同一份判定, 保证字节级一致。
 */
export type RangeParseResult =
  | { kind: "full" }
  | { kind: "range"; start: number; end: number }
  | { kind: "invalid" };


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
