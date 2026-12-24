/**
 * 影视域绑定 / 条目操作 / 刮削抽选的传输无关 service (ADR 0017 P2)。
 * 桌面 IPC handler 与服务端 HTTP 路由都是薄壳; 返回形状与桌面同名通道一致。
 */
import { dirname } from "node:path";
import type { Runtime } from "../runtime";
import { AppError, EXIT } from "../exit";
import {
  bindDirectory,
  bindLocalDirectory,
  countBindableDirs,
  countBindableKinds,
  listBindableDirs,
  listItemDirs,
  listUnrecognizedDirs,
  rebindItem,
  setDirectorySeason,
  unbindDirectory,
} from "../tasks/bind";
import { bindManyTask } from "../tasks/bind-many";
import { episodeStats, listEpisodes, scrapeShow, spreadAbsoluteEpisodes } from "../tasks/scrape-show";
import { mergeItems } from "../tasks/merge";
import { getItem } from "../tasks/scrape";
import {
  downloadPoster,
  placeImagesBesideVideo,
  refillArtworkUrls,
} from "../tasks/resources";
import { normalizeScrapeConcurrency } from "../config";
import { scrapeKeysTask } from "../tasks/scrape";
import { translateItemsTask } from "../tasks/translate";
import { fixtureSourcesOption, httpFor, sourcesFor, tmdbFor, translatorFor, type ApiDeps } from "./deps";
import { withLongTaskLock } from "./locks";
import type { JsonValue } from "./types";

/* ---------------- 影视域绑定 ---------------- */

export interface FileDirsInput {
  libraryId?: number;
  limit?: number;
  offset?: number;
  kind?: "tv" | "movie";
}

/** `file:dirs` / `POST /api/file/dirs`: 待绑定候选 + 计数 (tv/movie 各自总数)。 */
export function fileDirsApi(rt: Runtime, input: FileDirsInput = {}): JsonValue {
  const options = { ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}), ...(input.kind ? { kind: input.kind } : {}) };
  const kinds = countBindableKinds(rt, input.libraryId !== undefined ? { libraryId: input.libraryId } : {});
  return {
    dirs: listBindableDirs(rt, { ...options, limit: input.limit ?? 100, offset: input.offset ?? 0 }),
    total: countBindableDirs(rt, options),
    tv: kinds.tv,
    movie: kinds.movie,
  } as unknown as JsonValue;
}

/** `file:unrecognized` / `POST /api/file/unrecognized`: 未识别树 (目录一层 + 文件一层)。 */
export function fileUnrecognizedApi(rt: Runtime, input: { libraryId?: number; limit?: number } = {}): JsonValue {
  return {
    dirs: listUnrecognizedDirs(rt, {
      ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
  } as unknown as JsonValue;
}

export interface FileBindInput {
  libraryId: number;
  dir: string;
  key: string;
  paths?: string[];
  season?: number;
  dryRun?: boolean;
  deps?: ApiDeps;
}

/** `file:bind` / `POST /api/file/bind`: 绑目录并立刻刮一次。 */
export async function fileBindApi(rt: Runtime, input: FileBindInput): Promise<JsonValue> {
  const result = bindDirectory(rt, {
    libraryId: input.libraryId,
    dir: input.dir,
    key: input.key,
    ...(input.paths ? { paths: input.paths } : {}),
    ...(input.season !== undefined ? { season: input.season } : {}),
    ...(input.dryRun === true ? { dryRun: true } : {}),
  });
  if (input.dryRun === true) return { ...result, scraped: null } as unknown as JsonValue;
  const tmdb = await tmdbFor(rt, input.deps);
  if (!tmdb) return { ...result, scraped: null } as unknown as JsonValue;
  const scraped = await scrapeShow(rt, { key: result.key, tmdb, saveImages: rt.settings.saveImages !== false });
  return { ...result, scraped } as unknown as JsonValue;
}

export interface FileBindLocalInput {
  libraryId: number;
  dir: string;
  paths?: string[];
  title?: string;
  type?: "movie" | "tv";
  dryRun?: boolean;
}

/** `file:bind-local` / `POST /api/file/bind-local`。 */
export function fileBindLocalApi(rt: Runtime, input: FileBindLocalInput): JsonValue {
  return bindLocalDirectory(rt, {
    libraryId: input.libraryId,
    dir: input.dir,
    ...(input.paths ? { paths: input.paths } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.type ? { type: input.type } : {}),
    ...(input.dryRun === true ? { dryRun: true } : {}),
  }) as unknown as JsonValue;
}

export interface FileBindManyInput {
  libraryId: number;
  items: { dir: string; key: string; paths?: string[] }[];
  deps?: ApiDeps;
}

/** `file:bind-many` / `POST /api/file/bind-many`: 批量绑定 + 刮削 (任务 + 锁 + bind:progress)。 */
export async function fileBindManyApi(rt: Runtime, input: FileBindManyInput): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "绑定并刮削", async (signal) => {
    const tmdb = await tmdbFor(rt, deps);
    const { task, results } = await bindManyTask(
      rt,
      {
        libraryId: input.libraryId,
        items: input.items,
        tmdb,
        saveImages: rt.settings.saveImages !== false,
      },
      signal,
      (progress) => {
        if (deps.sink) deps.sink({ channel: "bind:progress", payload: progress as unknown as JsonValue });
      },
    );
    return { results, taskId: task.id, cancelled: signal.aborted } as unknown as JsonValue;
  });
}

export interface FileSetSeasonInput {
  libraryId: number;
  dir: string;
  season: number;
  key?: string;
}

/** `file:set-season` / `POST /api/file/set-season`。 */
export function fileSetSeasonApi(rt: Runtime, input: FileSetSeasonInput): JsonValue {
  return setDirectorySeason(rt, {
    dir: input.dir,
    season: input.season,
    ...(input.key ? { key: input.key } : {}),
    libraryId: input.libraryId,
  }) as unknown as JsonValue;
}

/** `item:dirs` / `POST /api/item/dirs`。 */
export function itemDirsApi(rt: Runtime, input: { key: string }): JsonValue {
  return { key: input.key, dirs: listItemDirs(rt, input.key) } as unknown as JsonValue;
}

/** `item:episodes` / `POST /api/item/episodes`。 */
export function itemEpisodesApi(rt: Runtime, input: { key: string }): JsonValue {
  return {
    key: input.key,
    episodes: listEpisodes(rt, input.key),
    stats: episodeStats(rt, [input.key])[input.key] ?? { declared: 0, bound: 0 },
  } as unknown as JsonValue;
}

/** `item:spread-seasons` / `POST /api/item/spread-seasons`。 */
export function itemSpreadSeasonsApi(rt: Runtime, input: { key: string; dir?: string }): JsonValue {
  return spreadAbsoluteEpisodes(rt, { key: input.key, ...(input.dir ? { dir: input.dir } : {}) }) as unknown as JsonValue;
}

/** `item:rebind` / `POST /api/item/rebind`: 改绑并立刻刮一次。 */
export async function itemRebindApi(
  rt: Runtime,
  input: { key: string; newKey: string; deps?: ApiDeps },
): Promise<JsonValue> {
  const result = rebindItem(rt, { key: input.key, newKey: input.newKey });
  const tmdb = await tmdbFor(rt, input.deps);
  const scraped = tmdb
    ? await scrapeShow(rt, { key: result.to, tmdb, saveImages: rt.settings.saveImages !== false })
    : null;
  return { ...result, scraped } as unknown as JsonValue;
}

/** `item:unbind` / `POST /api/item/unbind`。 */
export function itemUnbindApi(rt: Runtime, input: { key: string }): JsonValue {
  const files = rt.db.all<{ path: string; library_id: number }>(
    "select path, library_id from media_files where lower(number) = lower(?)",
    [input.key],
  );
  if (files.length === 0) throw new AppError(`条目 ${input.key} 没有登记到文件`, EXIT.NOT_FOUND, { key: input.key });
  const libraryId = files[0]!.library_id;
  const dir = dirname(files[0]!.path);
  const unbound = unbindDirectory(rt, { libraryId, dir, key: input.key });
  return { unbound } as unknown as JsonValue;
}

/** `item:merge` / `POST /api/item/merge`。 */
export function itemMergeApi(rt: Runtime, input: { from: string; into: string }): JsonValue {
  return mergeItems(rt, { from: input.from, into: input.into }) as unknown as JsonValue;
}

/* ---------------- 影视刮削 / 资源 ---------------- */

/** `scrape:show` / `POST /api/scrape/show`。 */
export async function scrapeShowApi(rt: Runtime, input: { key: string; deps?: ApiDeps }): Promise<JsonValue> {
  const tmdb = await tmdbFor(rt, input.deps);
  if (!tmdb) {
    throw new AppError("未配置 TMDB API key（设置页填写，或环境变量 KURA_TMDB_API_KEY）", EXIT.NEEDS_INPUT, {
      hint: "kura config set --tmdb-api-key <key>",
    });
  }
  return (await scrapeShow(rt, {
    key: input.key,
    tmdb,
    saveImages: rt.settings.saveImages !== false,
  })) as unknown as JsonValue;
}

export interface ScrapeKeysInput {
  keys: string[];
  deps?: ApiDeps;
}

/** `scrape:keys` / `POST /api/scrape/keys`: 勾选批量刮削 (影视走 TMDB, 番号走来源路由)。 */
export async function scrapeKeysApi(rt: Runtime, input: ScrapeKeysInput): Promise<JsonValue> {
  const deps = input.deps ?? {};
  const allKeys = Array.isArray(input.keys) ? input.keys.filter((key): key is string => typeof key === "string") : [];
  return withLongTaskLock(rt, "刮削", async (signal) => {
    const shows = allKeys.filter((key) => key.startsWith("tmdb:"));
    const numbers = allKeys.filter((key) => !key.startsWith("tmdb:"));
    const reports: { key: string; ok: boolean; fields?: string[]; error?: string; declined?: number; missing?: number }[] = [];
    let taskId: number | null = null;
    if (shows.length > 0) {
      const tmdb = await tmdbFor(rt, deps);
      if (!tmdb) throw new AppError("未配置 TMDB API Key", EXIT.NEEDS_INPUT);
      for (const key of shows) {
        if (signal.aborted) break;
        try {
          const report = await scrapeShow(rt, {
            key,
            tmdb,
            saveImages: rt.settings.saveImages !== false,
            signal,
          });
          reports.push({
            key,
            ok: report.ok,
            fields: report.fields,
            ...(report.error ? { error: report.error } : {}),
            declined: report.declared,
            missing: report.missing,
          });
        } catch (err) {
          reports.push({ key, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    if (numbers.length === 0) {
      return { taskId, total: allKeys.length, reports, cancelled: signal.aborted } as unknown as JsonValue;
    }
    const registry = sourcesFor(rt, deps);
    const translator = await translatorFor(rt, deps);
    const { task, result } = await scrapeKeysTask(
      rt,
      {
        keys: numbers,
        registry,
        ...fixtureSourcesOption(deps),
        translator,
        concurrency: deps.concurrency ?? normalizeScrapeConcurrency(rt.settings.scrapeConcurrency),
      },
      signal,
    );
    taskId = task.id;
    const merged = [...reports, ...(result?.reports ?? [])];
    return (
      result
        ? { ...result, taskId, total: allKeys.length, reports: merged }
        : { taskId, total: allKeys.length, reports: merged, cancelled: true }
    ) as unknown as JsonValue;
  });
}

/** `translate:items` / `POST /api/translate/items`: 勾选批量翻译 (任务 + 锁)。 */
export async function translateItemsApi(
  rt: Runtime,
  input: { keys?: unknown; deps?: ApiDeps },
): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "翻译", async (signal) => {
    const translator = await translatorFor(rt, deps);
    if (!translator) throw new AppError("未配置 LLM 或未开启翻译", EXIT.NEEDS_INPUT);
    const keys = Array.isArray(input.keys) ? input.keys.filter((key): key is string => typeof key === "string") : [];
    const { task, result } = await translateItemsTask(rt, { keys, translator }, signal);
    return (
      result ?? { taskId: task.id, count: 0, cancelled: true, reports: [], translated: 0, failed: 0, skipped: 0 }
    ) as unknown as JsonValue;
  });
}

/** `resource:fetch` / `POST /api/resource/fetch`: 下载海报到本地缓存并复制到视频旁。 */
export async function resourceFetchApi(rt: Runtime, input: { key: string; deps?: ApiDeps }): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "下载海报", async () => {
    let item = getItem(rt, input.key);
    if (!item) throw new AppError(`条目不存在: ${input.key}`, EXIT.NOT_FOUND, { key: input.key });
    const client = await tmdbFor(rt, deps);
    if (client) await refillArtworkUrls(rt, client, item.key);
    item = getItem(rt, item.key) ?? item;
    const result = await downloadPoster(rt, httpFor(rt, deps), item);
    if (!result.poster && !result.thumb) {
      throw new AppError(
        result.tried.length === 0
          ? client
            ? "TMDB 那边也没给这张图 (可能这个条目在 TMDB 上没有海报)"
            : "该条目没有图片 URL, 而且没配 TMDB key —— 在设置里填一个就能补"
          : "图片下载失败",
        EXIT.RETRYABLE,
      );
    }
    const file = (resource: { path: string; size: number } | null) =>
      resource ? { path: resource.path, size: resource.size } : null;
    const placed =
      rt.settings.saveImages !== false
        ? await placeImagesBesideVideo(rt, item, {
            poster: result.poster,
            thumb: result.thumb,
            panorama: result.panorama,
          })
        : { saved: [], skipped: [], removed: [], errors: [] };
    return {
      key: item.key,
      poster: file(result.poster),
      thumb: file(result.thumb),
      saved: placed.saved.length,
      removed: placed.removed,
      saveErrors: placed.errors,
    } as unknown as JsonValue;
  });
}
