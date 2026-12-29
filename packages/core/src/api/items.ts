/**
 * 条目列表 / 详情的只读 service (ADR 0028 service 层起步)。
 *
 * 输入是普通值 (筛选结构 / 分页), 返回可直接 JSON 序列化的形状; 传输层只做参数解析与
 * 错误到状态码的映射。桌面内嵌 LAN 与 packages/server 必须调用同一份函数。
 */
import type { Runtime } from "../runtime";
import { basename } from "node:path";
import { normalizePathForMatch } from "../path-map";
import { AppError, EXIT } from "../exit";
import { CONTENT_TYPES, CONTENT_TYPE_LABEL, DOMAIN_LABEL } from "../domain/types";
import { countItems, getItem, isItemSortField, listItems, type ItemSort, type ListItemOptions } from "../tasks/scrape";
import { getPlaybackMap, summarizeItemPlayback, summarizeItemsPlayback, type PlaybackFileEntry } from "../playback";
import {
  buildCopyCodecs,
  buildFilePlaybackMeta,
  classifyDirectPlay,
  probeMedia,
  resolveItemImagePath,
  resolveRegisteredVideoPath,
  transcodeCapabilities,
} from "./media";
import type { JsonValue } from "./types";

export const LAN_FILTER_MULTI_LIMIT = 30;
export const LAN_FILTER_VALUE_MAX = 200;
/** /api/items 的 type 哨兵: 筛 content_type 为空的影视域条目 (facet 里的 value:"")。 */
export const LAN_UNTYPED_FILTER = "__untyped__";
/** 页面上这一组的显示标签。 */
export const LAN_UNTYPED_LABEL = "影视";
export const LAN_FACETS_DEFAULT_LIMIT = 200;
export const LAN_FACETS_MAX_LIMIT = 200;

/** 手机端 /api/items 的筛选参数: 与电脑端 listItems/countItems 同一套口径。 */
export type LanItemFilters = Omit<ListItemOptions, "limit" | "offset">;

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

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

/** 解析 `libraryId`: 只接受正安全整数; 非法/<=0 忽略而不抛。 */
export function parseLanLibraryId(params: URLSearchParams): number | undefined {
  const raw = params.get("libraryId");
  if (raw === null) return undefined;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return undefined;
  const id = Number(text);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * 解析 /api/items 的排序参数: `sort=<字段>` 或 `sort=<字段>:desc`。
 * 字段只认 `SORT_COLUMNS` 白名单; 非法/未知值忽略 (保持默认排序), 不报错。
 */
export function parseLanSort(params: URLSearchParams): ItemSort | undefined {
  const raw = params.get("sort");
  if (raw === null) return undefined;
  const text = raw.trim().toLowerCase();
  if (!text) return undefined;
  const parts = text.split(":");
  if (parts.length > 2) return undefined;
  const field = parts[0]!;
  if (!isItemSortField(field)) return undefined;
  const direction = parts[1];
  if (direction === undefined || direction === "") return { field };
  if (direction === "desc") return { field, desc: true };
  return undefined;
}

/**
 * 解析 /api/items 的筛选参数, 非法值忽略而不报错 (手机端筛选面板的选项可能随库变化)。
 * `favorite=1` / `cracked=1` / `missing=poster`; `tags` 多选 AND, `actors` 多选 OR。
 * `libraryId` 只接受正整数, 与 q 是各自独立的参数。
 */
export function parseLanFilters(params: URLSearchParams): LanItemFilters {
  const filters: LanItemFilters = {};
  const q = queryText(params, "q");
  if (q) filters.q = q;
  const libraryId = parseLanLibraryId(params);
  if (libraryId !== undefined) filters.libraryId = libraryId;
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
  const sort = parseLanSort(params);
  const limit = clampInt(params.get("limit"), 24, 1, 50);
  const offset = clampInt(params.get("offset"), 0, 0, 1_000_000);
  const items = listItems(rt, { ...filters, limit, offset, ...(sort ? { sort } : {}) });
  const total = countItems(rt, filters);
  return { items, total, limit, offset, filters };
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

async function itemApi(rt: Runtime, key: string) {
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
        name: basename(normalizePathForMatch(row.path)),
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



export interface ListItemsApiInput {
  filters: LanItemFilters;
  limit: number;
  offset: number;
  /** 排序; 不给按默认(文件加入顺序倒序)。 */
  sort?: ItemSort;
}

/**
 * GET /api/items 的 service: 一页条目 + 播放聚合 + 是否有封面。
 * 与旧 lan.ts 的 listApi 返回完全同形 (items/total/limit/offset)。
 */
export async function listItemsApi(rt: Runtime, input: ListItemsApiInput): Promise<JsonValue> {
  const { filters, limit, offset, sort } = input;
  const result = {
    items: listItems(rt, { ...filters, limit, offset, ...(sort ? { sort } : {}) }),
    total: countItems(rt, filters),
    limit,
    offset,
  };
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
  return { items: rows, total: result.total, limit: result.limit, offset: result.offset } as unknown as JsonValue;
}

/** 传输适配: 从 query 解析筛选、排序与分页 (limit 1..50, offset 0..1e6), 调用 listItemsApi。 */
export async function listItemsApiFromQuery(rt: Runtime, params: URLSearchParams): Promise<JsonValue> {
  const filters = parseLanFilters(params);
  const sort = parseLanSort(params);
  const limit = clampInt(params.get("limit"), 24, 1, 50);
  const offset = clampInt(params.get("offset"), 0, 0, 1_000_000);
  return listItemsApi(rt, { filters, limit, offset, ...(sort ? { sort } : {}) });
}

/** GET /api/item?key= 的 service: 详情 + 文件列表 + 探测编码 + 播放进度; 不存在抛 404。 */
export async function getItemApi(rt: Runtime, input: { key: string }): Promise<JsonValue> {
  const key = (input.key ?? "").trim();
  if (!key) throw new AppError("条目不存在", EXIT.NOT_FOUND, { key });
  const detail = await itemApi(rt, key);
  if (!detail) throw new AppError("条目不存在", EXIT.NOT_FOUND, { key });
  return detail as unknown as JsonValue;
}
