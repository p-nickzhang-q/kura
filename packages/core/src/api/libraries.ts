/**
 * 媒体库管理的传输无关 service (ADR 0028 P2)。
 *
 * 桌面 IPC / 服务端 HTTP 共用: 建库 (HTTP 用请求体路径, 不弹 dialog)、改名、删索引、
 * 换库根、模板/整理开关、排序、修陈旧索引路径、清空壳目录。
 * 危险动作 (remove/relocate apply/repair-paths apply/cleanup apply) 必须显式 `confirm:true` ——
 * HTTP 不弹窗, 与桌面确认弹窗等价 (ADR 0028 决策 4)。
 */
import { basename } from "node:path";
import type { Runtime } from "../runtime";
import { AppError, EXIT } from "../exit";
import {
  createLibrary,
  deleteLibrary,
  findLibrary,
  listLibraries,
  renameLibrary,
  reorderLibraries,
  updateLibraryOrganize,
  updateLibraryTemplate,
  type DeleteLibraryResult,
} from "../db/rows";
import { isLibraryReachable, relocateLibrary } from "../db/volume";
import { dimensionTemplate, DIMENSIONS } from "../domain/dimensions";
import type { Library } from "../domain/materialize";
import type { LibraryDomain } from "../domain/types";
import { isLibraryDomain } from "../domain/types";
import { isPathWithinRoot } from "./media";
import { repairIndexPaths } from "../tasks/repair";
import { cleanupEmptyDirs } from "../tasks/organize-video";
import { withLongTaskLock } from "./locks";
import { resolveRealPath } from "../path-map";
import type { JsonValue } from "./types";

function requireLibrary(rt: Runtime, id: number): Library {
  const library = findLibrary(rt.db, String(id));
  if (!library) throw new AppError(`媒体库不存在: ${id}`, EXIT.NOT_FOUND, { id });
  return library;
}

function requireConfirm(value: unknown, message: string): void {
  if (value !== true) {
    throw new AppError(message, EXIT.USAGE, { field: "confirm" });
  }
}

export interface LibraryListInput {
  /** 库根可达性探测超时 (ms), 默认 800。 */
  reachTimeoutMs?: number;
}

/**
 * LAN 播放页只读库列表: 只暴露选库所需的最小字段, 不含 root/template/密钥。
 * 顺序与 `listLibraries` 一致 (sort_order 优先, 否则按名字)。
 */
export function lanLibrariesApi(rt: Runtime): JsonValue {
  return listLibraries(rt.db).map((library) => ({
    id: library.id,
    name: library.name,
    domain: library.domain,
    ...(typeof library.sortOrder === "number" ? { sortOrder: library.sortOrder } : {}),
  })) as unknown as JsonValue;
}

/** `library:list` / `GET /api/libraries`: 库列表 + rootMissing (盘没插/未挂载)。 */
export async function libraryListApi(rt: Runtime, input: LibraryListInput = {}): Promise<JsonValue> {
  const libraries = listLibraries(rt.db);
  const timeout = input.reachTimeoutMs ?? 800;
  const rows = await Promise.all(
    libraries.map(async (library) => ({
      ...library,
      rootMissing: !(await isLibraryReachable(resolveRealPath(rt, library.root), timeout)),
    })),
  );
  return rows as unknown as JsonValue;
}

export interface LibraryAddInput {
  root: string;
  name?: string;
  domain?: string;
  template?: string;
  organizeEnabled?: boolean;
  /** HTTP 宿主传入的白名单根 (KURA_BROWSE_ROOTS / 已有库根); 不传不限制 (桌面/CLI)。 */
  allowedRoots?: string[];
}

/** `library:add` / `POST /api/library/add` (HTTP 用请求体路径, 不弹 dialog)。 */
export async function libraryAddApi(rt: Runtime, input: LibraryAddInput): Promise<JsonValue> {
  const root = (input.root ?? "").trim().replace(/[\\/]+$/, "") || "";
  if (!root) throw new AppError("缺少媒体库根目录: root", EXIT.USAGE, { field: "root" });
  if (input.allowedRoots && input.allowedRoots.length > 0) {
    const allowed = input.allowedRoots.some((item) => isPathWithinRoot(item, root));
    if (!allowed) {
      throw new AppError(`目录不在允许的浏览范围内: ${root}`, EXIT.USAGE, {
        root,
        roots: input.allowedRoots,
        hint: "用 KURA_BROWSE_ROOTS 配置允许的媒体根目录",
      });
    }
  }
  const rawDomain = input.domain ?? "av";
  if (!isLibraryDomain(rawDomain)) {
    throw new AppError(`未知的域: ${rawDomain}`, EXIT.USAGE, {
      domain: rawDomain,
      allowed: ["av", "video"],
    });
  }
  const domain: LibraryDomain = rawDomain;
  const name = (input.name ?? "").trim() || basename(root) || root;
  const library = createLibrary(rt.db, {
    name,
    root,
    domain,
    ...(input.template !== undefined ? { template: input.template } : {}),
    ...(input.organizeEnabled !== undefined ? { organizeEnabled: input.organizeEnabled } : {}),
  });
  return library as unknown as JsonValue;
}

export interface LibraryIdInput {
  libraryId: number;
}

/** `library:rename` / `POST /api/library/rename`。 */
export function libraryRenameApi(rt: Runtime, input: LibraryIdInput & { name: string }): JsonValue {
  requireLibrary(rt, input.libraryId);
  return renameLibrary(rt.db, input.libraryId, input.name ?? "") as unknown as JsonValue;
}

/** `library:remove` 的干跑信息。 */
export async function libraryRemovePreviewApi(rt: Runtime, input: LibraryIdInput): Promise<JsonValue> {
  const library = requireLibrary(rt, input.libraryId);
  const removedFiles =
    rt.db.get<{ n: number }>("select count(*) as n from media_files where library_id = ?", [library.id])?.n ?? 0;
  const removedItems =
    rt.db.get<{ n: number }>(
      "select count(*) as n from items i where not exists (select 1 from media_files mf where mf.number = i.number and mf.library_id <> ?)",
      [library.id],
    )?.n ?? 0;
  return { library, removedFiles, removedItems } as unknown as JsonValue;
}

/** `library:remove` / `POST /api/library/remove`: 只删索引, 必须 confirm:true。 */
export async function libraryRemoveApi(
  rt: Runtime,
  input: LibraryIdInput & { confirm?: boolean },
): Promise<JsonValue> {
  requireLibrary(rt, input.libraryId);
  requireConfirm(input.confirm, "删除媒体库会清掉它的文件索引: 必须显式 confirm:true（先调 /api/library/remove/preview 看影响）");
  const removed: DeleteLibraryResult = deleteLibrary(rt.db, input.libraryId);
  return removed as unknown as JsonValue;
}

export interface LibraryRelocateInput extends LibraryIdInput {
  root: string;
  apply?: boolean;
  confirm?: boolean;
}

/** `library:relocate` / `POST /api/library/relocate`: 改索引前缀, 不改磁盘; apply 要 confirm。 */
export async function libraryRelocateApi(rt: Runtime, input: LibraryRelocateInput): Promise<JsonValue> {
  const library = requireLibrary(rt, input.libraryId);
  const root = (input.root ?? "").trim();
  if (!root) throw new AppError("缺少新根目录: root", EXIT.USAGE, { field: "root" });
  const apply = input.apply === true;
  if (apply) requireConfirm(input.confirm, "换库根会改索引路径: 必须显式 confirm:true（先不带 apply 干跑看计划）");
  const report = relocateLibrary(rt.db, library, root, {
    apply,
    resolvePath: (path) => resolveRealPath(rt, path),
  });
  return { ...report, applied: apply } as unknown as JsonValue;
}

export interface LibrarySetTemplateInput extends LibraryIdInput {
  dimension?: string;
  template?: string;
}

/** `library:set-template` / `POST /api/library/set-template`。 */
export function librarySetTemplateApi(rt: Runtime, input: LibrarySetTemplateInput): JsonValue {
  const library = requireLibrary(rt, input.libraryId);
  let template: string | null = null;
  if (typeof input.dimension === "string" && input.dimension.trim() !== "") {
    template = dimensionTemplate(input.dimension);
    if (!template) {
      throw new AppError(`未知维度: ${input.dimension}`, EXIT.USAGE, {
        dimension: input.dimension,
        dimensions: DIMENSIONS.map((item) => item.id),
      });
    }
  } else if (typeof input.template === "string" && input.template.trim() !== "") {
    template = input.template;
  }
  if (!template) throw new AppError("需要 dimension 或 template", EXIT.USAGE);
  updateLibraryTemplate(rt.db, library.id, template);
  return { ...library, template } as unknown as JsonValue;
}

/** `library:set-organize` / `POST /api/library/set-organize`。 */
export function librarySetOrganizeApi(rt: Runtime, input: LibraryIdInput & { enabled: boolean }): JsonValue {
  const library = requireLibrary(rt, input.libraryId);
  const enabled = input.enabled === true;
  updateLibraryOrganize(rt.db, library.id, enabled);
  return { ...library, organizeEnabled: enabled } as unknown as JsonValue;
}

/** `library:reorder` / `POST /api/library/reorder`。 */
export function libraryReorderApi(rt: Runtime, input: { ids: number[] }): JsonValue {
  const ids = Array.isArray(input.ids) ? input.ids.filter((id): id is number => Number.isInteger(id)) : [];
  return reorderLibraries(rt.db, ids) as unknown as JsonValue;
}

export interface LibraryRepairPathsInput {
  libraryId?: number;
  apply?: boolean;
  confirm?: boolean;
}

/** `library:repair-paths` / `POST /api/library/repair-paths`。 */
export async function libraryRepairPathsApi(rt: Runtime, input: LibraryRepairPathsInput = {}): Promise<JsonValue> {
  const apply = input.apply === true;
  if (apply) requireConfirm(input.confirm, "修路径会改索引行并删除旧位置的孤儿 nfo: 必须显式 confirm:true（先干跑）");
  const scope = input.libraryId === undefined ? {} : { libraryId: input.libraryId };
  if (input.libraryId !== undefined) requireLibrary(rt, input.libraryId);
  const report = await repairIndexPaths(rt, { ...scope, apply });
  return { ...report, applied: apply } as unknown as JsonValue;
}

export interface LibraryCleanupInput {
  libraryId?: number;
  apply?: boolean;
  confirm?: boolean;
}

/** `library:cleanup` / `POST /api/library/cleanup`: 清空壳目录; apply 要 confirm。 */
export async function libraryCleanupApi(rt: Runtime, input: LibraryCleanupInput = {}): Promise<JsonValue> {
  const apply = input.apply === true;
  if (apply) requireConfirm(input.confirm, "清理空壳目录会删除只有 Kura 海报/nfo 的旧目录: 必须显式 confirm:true（先干跑）");
  if (input.libraryId !== undefined) requireLibrary(rt, input.libraryId);
  return withLongTaskLock(rt, "清理空目录", async () => {
    const report = await cleanupEmptyDirs(rt, {
      ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
      apply,
    });
    return report as unknown as JsonValue;
  });
}
