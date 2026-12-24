/**
 * 条目 / 待办 / NFO 恢复的传输无关 service (ADR 0017 P2)。
 *
 * `item:list` / `item:get` 保留桌面返回形状 (含 coverUrl / panoramaUrl); 图片 URL 的具体
 * 方案由宿主注入 `deps.imageUrl` (桌面 = kura-res:// / kura-file://, 服务端默认 = /api/image)。
 */
import { statSync } from "node:fs";
import type { Runtime } from "../runtime";
import { AppError, EXIT } from "../exit";
import {
  countCracked,
  countExhausted,
  countItems,
  countMissingPoster,
  countPending,
  getItem,
  itemFacets,
  listItemKeys,
  listItems,
  type ItemView,
  type ListItemOptions,
} from "../tasks/scrape";
import { detectRetypes, retypeItem, updateItem } from "../tasks/item";
import { countFavorites, setFavorite } from "../tasks/favorite";
import { episodeStats } from "../tasks/scrape-show";
import { listFiles, countFiles } from "../tasks/scan";
import { todoCounts, todoFlags, todoRecover } from "../tasks/todo";
import { hasCleanupWork } from "../tasks/organize-video";
import { recoverFromNfo } from "../tasks/nfo-recover";
import { cachedPanorama, cachedWideThumb, croppedCoverKey, findResources, findSidecarImagesAsync } from "../tasks/resources";
import { isLibraryReachable } from "../db/volume";
import { listLibraries } from "../db/rows";
import { resolveRealPath } from "../path-map";
import type { ApiDeps } from "./deps";
import type { JsonValue } from "./types";

export interface CoverTarget {
  key: string;
  kind: "cover" | "panorama";
  source: "resource" | "file";
  path: string;
  mtime?: number;
}

export interface ItemAdminDeps extends ApiDeps {
  /** 图片 URL 构造器; 不传按服务端 HTTP (`/api/image?key=&kind=`)。 */
  imageUrl?: (target: CoverTarget) => string;
}

function defaultImageUrl(target: CoverTarget): string {
  return `/api/image?key=${encodeURIComponent(target.key)}&kind=${target.kind}`;
}

function urlFor(deps: ItemAdminDeps, target: CoverTarget): string {
  return (deps.imageUrl ?? defaultImageUrl)(target);
}

export interface ItemListInput {
  limit?: number;
  offset?: number;
  type?: string;
  untyped?: boolean;
  actor?: string;
  libraryId?: number;
  q?: string;
  studio?: string;
  label?: string;
  series?: string;
  director?: string;
  tag?: string;
  tags?: string[];
  actors?: string[];
  state?: "unscraped" | "scraped" | "exhausted";
  favorite?: boolean;
  missing?: "poster";
  cracked?: boolean;
  sort?: { field: "updated" | "number" | "title" | "release" | "studio" | "duration" | "favorited"; desc?: boolean };
  deps?: ItemAdminDeps;
}

function filtersOf(input: ItemListInput): Omit<ListItemOptions, "limit" | "offset"> {
  return {
    type: input.type,
    untyped: input.untyped,
    actor: input.actor,
    actors: input.actors,
    libraryId: input.libraryId,
    q: input.q,
    studio: input.studio,
    label: input.label,
    series: input.series,
    director: input.director,
    tag: input.tag,
    tags: input.tags,
    state: input.state,
    favorite: input.favorite,
    missing: input.missing,
    cracked: input.cracked,
    sort: input.sort,
  };
}

interface ReachCache {
  at: number;
  ids: Set<number>;
}
const reachCache = new WeakMap<Runtime, ReachCache>();
const REACH_TTL_MS = 30_000;

async function reachableLibraryIds(rt: Runtime): Promise<Set<number>> {
  const cached = reachCache.get(rt);
  if (cached && Date.now() - cached.at < REACH_TTL_MS) return cached.ids;
  const ids = new Set<number>();
  await Promise.all(
    listLibraries(rt.db).map(async (library) => {
      if (await isLibraryReachable(resolveRealPath(rt, library.root), 800)) ids.add(library.id);
    }),
  );
  reachCache.set(rt, { at: Date.now(), ids });
  return ids;
}

/** 桌面列表用的封面解析: 资源缓存优先 (裁好的竖版封面), 其次视频旁边的现成图。 */
async function coverUrlsFor(
  rt: Runtime,
  items: Pick<ItemView, "key" | "poster_urls" | "cover_urls" | "thumb_urls">[],
  reachable: Set<number>,
  deps: ItemAdminDeps,
): Promise<Map<string, string | null>> {
  const urlsByItem = new Map<string, string[]>();
  const allUrls: string[] = [];
  for (const item of items) {
    const urls = [...(item.poster_urls ?? []), ...(item.cover_urls ?? []), ...(item.thumb_urls ?? [])];
    urlsByItem.set(item.key, urls);
    allUrls.push(...urls, ...urls.map((url) => croppedCoverKey(url)));
  }
  const cache = findResources(rt, allUrls);

  const firstFile = new Map<string, string>();
  const keys = items.map((item) => item.key);
  for (let index = 0; index < keys.length; index += 400) {
    const chunk = keys.slice(index, index + 400);
    const rows = rt.db.all<{ number: string; path: string; library_id: number }>(
      `select number, path, library_id from media_files where number in (${chunk.map(() => "?").join(",")}) order by path`,
      chunk,
    );
    for (const row of rows) {
      if (reachable.has(row.library_id) && !firstFile.has(row.number)) firstFile.set(row.number, row.path);
    }
  }

  const result = new Map<string, string | null>();
  const unresolved: typeof items = [];
  for (const item of items) {
    const urls = urlsByItem.get(item.key) ?? [];
    const cropped = urls.map((url) => croppedCoverKey(url)).find((url) => cache.has(url));
    if (cropped) {
      const hit = cache.get(cropped)!;
      result.set(item.key, urlFor(deps, { key: item.key, kind: "cover", source: "resource", path: hit.path, ...(hit.mtime !== undefined ? { mtime: hit.mtime } : {}) }));
      continue;
    }
    const raw = urls.find((url) => cache.has(url));
    if (raw) {
      const hit = cache.get(raw)!;
      result.set(item.key, urlFor(deps, { key: item.key, kind: "cover", source: "resource", path: hit.path, ...(hit.mtime !== undefined ? { mtime: hit.mtime } : {}) }));
      continue;
    }
    result.set(item.key, null);
    unresolved.push(item);
  }

  const workers = Math.min(6, unresolved.length);
  let cursor = 0;
  const deadline = Date.now() + 1500;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (Date.now() >= deadline) return;
      const index = cursor++;
      if (index >= unresolved.length) return;
      const item = unresolved[index]!;
      const file = firstFile.get(item.key);
      if (!file) continue;
      const found = await findSidecarImagesAsync(file, {
        timeoutMs: 400,
        resolvePath: (entry) => resolveRealPath(rt, entry),
      });
      if (!found.poster) continue;
      let mtime: number | undefined;
      try {
        mtime = statSync(found.poster).mtimeMs;
      } catch {
        mtime = undefined;
      }
      result.set(
        item.key,
        urlFor(deps, {
          key: item.key,
          kind: "cover",
          source: "file",
          path: found.poster,
          ...(mtime !== undefined ? { mtime } : {}),
        }),
      );
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return result;
}

/** `item:list` / `POST /api/items/query`: 列表 + 计数 + 封面 URL (与桌面返回形状一致)。 */
export async function itemListApi(rt: Runtime, input: ItemListInput = {}): Promise<JsonValue> {
  const deps = input.deps ?? {};
  const filters = filtersOf(input);
  const items = listItems(rt, { ...filters, limit: input.limit ?? 100, offset: input.offset ?? 0 });
  const covers = await coverUrlsFor(rt, items, await reachableLibraryIds(rt), deps);
  const showKeys = items.filter((item) => item.domain === "tv").map((item) => item.key);
  const stats = episodeStats(rt, showKeys);
  return {
    items: items.map((item) => ({
      ...item,
      coverUrl: covers.get(item.key) ?? null,
      ...(item.domain === "tv" ? { episodeStats: stats[item.key] ?? { declared: 0, bound: 0 } } : {}),
    })),
    total: countItems(rt, filters),
    pending: countPending(rt, { libraryId: input.libraryId }),
    exhausted: countExhausted(rt, { libraryId: input.libraryId }),
    favorites: countFavorites(rt, { libraryId: input.libraryId }),
    missingPoster: countMissingPoster(rt, { libraryId: input.libraryId }),
    cracked: countCracked(rt, { libraryId: input.libraryId }),
  } as unknown as JsonValue;
}

/** `item:keys` / `POST /api/items/keys`。 */
export function itemKeysApi(rt: Runtime, input: ItemListInput = {}): JsonValue {
  const filters = filtersOf(input);
  return { keys: listItemKeys(rt, filters) } as unknown as JsonValue;
}

/** `item:get` / `POST /api/items/get`: 桌面详情形状 (coverUrl/panoramaUrl + 文件列表)。 */
export async function itemGetApi(rt: Runtime, input: { key: string; deps?: ItemAdminDeps }): Promise<JsonValue> {
  const deps = input.deps ?? {};
  const item = getItem(rt, input.key);
  if (!item) return null;
  const covers = await coverUrlsFor(rt, [item], await reachableLibraryIds(rt), deps);
  const coverUrl = covers.get(item.key) ?? null;
  const wide = item.domain && item.domain !== "av" ? cachedWideThumb(rt, item) : cachedPanorama(rt, item);
  const panoramaUrl = wide
    ? urlFor(deps, {
        key: item.key,
        kind: "panorama",
        source: "resource",
        path: wide.path,
        ...(wide.mtime !== undefined ? { mtime: wide.mtime } : {}),
      })
    : null;
  return { ...item, coverUrl, panoramaUrl } as unknown as JsonValue;
}

/** `item:facets` / `POST /api/items/facets`。 */
export function itemFacetsApi(rt: Runtime, input: { libraryId?: number } = {}): JsonValue {
  return itemFacets(rt, input.libraryId !== undefined ? { libraryId: input.libraryId } : {}) as unknown as JsonValue;
}

/** `item:files` / `POST /api/item/files`。 */
export function itemFilesApi(rt: Runtime, input: { key: string }): JsonValue {
  return rt.db
    .all<{ path: string; size: number }>("select path, size from media_files where number = ? order by path", [input.key])
    .map((row) => ({ path: row.path, size: row.size })) as unknown as JsonValue;
}

/** `files:unparsed` / `POST /api/files/unparsed`。 */
export function filesUnparsedApi(rt: Runtime, input: { libraryId?: number; limit?: number; offset?: number } = {}): JsonValue {
  return {
    files: listFiles(rt, {
      ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
      unparsedOnly: true,
      limit: input.limit ?? 100,
      offset: input.offset ?? 0,
    }),
    total: countFiles(rt, {
      ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
      unparsedOnly: true,
    }),
  } as unknown as JsonValue;
}

/** `item:update` / `POST /api/item/update`。 */
export function itemUpdateApi(
  rt: Runtime,
  input: { key: string; patch?: Record<string, string | string[] | number>; pin?: string[]; unpin?: string[] },
): JsonValue {
  return updateItem(rt, {
    key: input.key,
    ...(input.patch !== undefined ? { patch: input.patch as never } : {}),
    ...(input.pin !== undefined ? { pin: input.pin as never } : {}),
    ...(input.unpin !== undefined ? { unpin: input.unpin as never } : {}),
  }) as unknown as JsonValue;
}

/** `item:favorite` / `POST /api/item/favorite`。 */
export function itemFavoriteApi(rt: Runtime, input: { key: string; favorite: boolean }): JsonValue {
  return setFavorite(rt, input.key, input.favorite === true) as unknown as JsonValue;
}

/** `item:retype` / `POST /api/item/retype`。 */
export function itemRetypeApi(rt: Runtime, input: { key: string; contentType: string }): JsonValue {
  const result = retypeItem(rt, input.key, input.contentType);
  return { ...result, item: getItem(rt, input.key) } as unknown as JsonValue;
}

/** `item:retype-detect` / `POST /api/item/retype-detect`。 */
export function itemRetypeDetectApi(rt: Runtime, input: { apply?: boolean } = {}): JsonValue {
  const apply = input.apply === true;
  const changes = detectRetypes(rt, { apply });
  return { applied: apply, changes } as unknown as JsonValue;
}

/* ---------------- 待办 / NFO 恢复 ---------------- */

export function todoCountsApi(rt: Runtime, input: { libraryId?: number } = {}): JsonValue {
  return todoCounts(rt, input.libraryId !== undefined ? { libraryId: input.libraryId } : {}) as unknown as JsonValue;
}

export async function todoFlagsApi(rt: Runtime, input: { libraryId?: number } = {}): Promise<JsonValue> {
  return (await todoFlags(rt, input.libraryId !== undefined ? { libraryId: input.libraryId } : {})) as unknown as JsonValue;
}

export async function todoCleanupApi(rt: Runtime, input: { libraryId?: number } = {}): Promise<JsonValue> {
  return (await hasCleanupWork(rt, input.libraryId !== undefined ? { libraryId: input.libraryId } : {})) as unknown as JsonValue;
}

export async function todoRecoverApi(rt: Runtime, input: { libraryId?: number } = {}): Promise<JsonValue> {
  return (await todoRecover(rt, input.libraryId !== undefined ? { libraryId: input.libraryId } : {})) as unknown as JsonValue;
}

export interface NfoRecoverInput {
  libraryId: number;
  apply?: boolean;
  confirm?: boolean;
  signal?: AbortSignal;
}

/** `nfo:recover` / `POST /api/nfo/recover`: 干跑列清单; apply 必须显式 confirm:true。 */
export async function nfoRecoverApi(rt: Runtime, input: NfoRecoverInput): Promise<JsonValue> {
  const apply = input.apply === true;
  const dry = await recoverFromNfo(rt, { libraryId: input.libraryId, ...(input.signal ? { signal: input.signal } : {}) });
  if (!apply) return { ...dry, confirmed: false } as unknown as JsonValue;
  if (input.confirm !== true) {
    throw new AppError("从 nfo 恢复会建条目并绑定文件: 必须显式 confirm:true（先干跑看清单）", EXIT.USAGE, {
      field: "confirm",
    });
  }
  const applied = await recoverFromNfo(rt, {
    libraryId: input.libraryId,
    apply: true,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return { ...applied, confirmed: true } as unknown as JsonValue;
}
