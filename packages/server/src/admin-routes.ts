import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AppError,
  EXIT,
  appInfoApi,
  authorizeLanRequest,
  configGetApi,
  configSetApi,
  dmmTestApi,
  exitCodeName,
  fileBindApi,
  fileBindLocalApi,
  fileBindManyApi,
  fileDirsApi,
  fileSetSeasonApi,
  fileUnrecognizedApi,
  filesUnparsedApi,
  fsListApi,
  isValidLanToken,
  itemDirsApi,
  itemEpisodesApi,
  itemFacetsApi,
  itemFavoriteApi,
  itemFilesApi,
  itemGetApi,
  itemKeysApi,
  itemListApi,
  itemMergeApi,
  itemRebindApi,
  itemRetypeApi,
  itemRetypeDetectApi,
  itemSpreadSeasonsApi,
  itemUnbindApi,
  itemUpdateApi,
  libraryAddApi,
  libraryCleanupApi,
  libraryListApi,
  libraryRelocateApi,
  libraryRemoveApi,
  libraryRemovePreviewApi,
  libraryRenameApi,
  libraryReorderApi,
  libraryRepairPathsApi,
  librarySetOrganizeApi,
  librarySetTemplateApi,
  listLibraries,
  llmTestApi,
  nfoRecoverApi,
  parseBrowseRoots,
  proxyTestApi,
  resourceFetchApi,
  scrapeKeysApi,
  scrapeShowApi,
  todoCleanupApi,
  todoCountsApi,
  todoFlagsApi,
  todoRecoverApi,
  tmdbSearchApi,
  tmdbSuggestApi,
  tmdbTestApi,
  translateItemsApi,
  updateCheckApi,
  type ApiDeps,
  type ExitCode,
  type Runtime,
  type TaskServiceDeps,
} from "@kura/core";
import type { EventHub } from "./events";
import { hubEventSink } from "./events";
import { redactValue } from "./redact";

/**
 * P2 完整管理面路由 (ADR 0017 决策 2/4)。
 *
 * 全部服务端专属; 与 P1 任务路由同口径: 先鉴权再路由, 无/错 token 404; GET 不改库;
 * 危险动作必须显式 `confirm:true` (HTTP 不弹窗, 对应桌面确认弹窗)。
 */
export const MAX_ADMIN_BODY_BYTES = 512 * 1024;

export type AdminRouteName =
  | "libraries"
  | "config"
  | "app-info"
  | "fs-list"
  | "update-check"
  | "library-add"
  | "library-rename"
  | "library-remove-preview"
  | "library-remove"
  | "library-relocate"
  | "library-set-template"
  | "library-set-organize"
  | "library-reorder"
  | "library-repair-paths"
  | "library-cleanup"
  | "items-query"
  | "items-keys"
  | "items-get"
  | "items-facets"
  | "item-files"
  | "files-unparsed"
  | "item-update"
  | "item-favorite"
  | "item-retype"
  | "item-retype-detect"
  | "todo-counts"
  | "todo-flags"
  | "todo-cleanup"
  | "todo-recover"
  | "nfo-recover"
  | "file-dirs"
  | "file-unrecognized"
  | "file-bind"
  | "file-bind-local"
  | "file-bind-many"
  | "file-set-season"
  | "item-dirs"
  | "item-episodes"
  | "item-spread-seasons"
  | "item-rebind"
  | "item-unbind"
  | "item-merge"
  | "scrape-show"
  | "scrape-keys"
  | "translate-items"
  | "resource-fetch"
  | "llm-test"
  | "dmm-test"
  | "tmdb-test"
  | "tmdb-search"
  | "tmdb-suggest"
  | "proxy-test"
  | "data-open"
  | "files-reveal";

export interface AdminRoute {
  name: AdminRouteName;
  kind: "read" | "write";
}

/** 路径 → 管理路由 (不含任务路由与共享只读路由)。 */
export function classifyAdminRoute(pathname: string): AdminRoute | null {
  const table: Record<string, AdminRoute> = {
    "/api/libraries": { name: "libraries", kind: "read" },
    "/api/config": { name: "config", kind: "write" },
    "/api/app-info": { name: "app-info", kind: "read" },
    "/api/fs/list": { name: "fs-list", kind: "read" },
    "/api/update-check": { name: "update-check", kind: "read" },
    "/api/library/add": { name: "library-add", kind: "write" },
    "/api/library/rename": { name: "library-rename", kind: "write" },
    "/api/library/remove/preview": { name: "library-remove-preview", kind: "read" },
    "/api/library/remove": { name: "library-remove", kind: "write" },
    "/api/library/relocate": { name: "library-relocate", kind: "write" },
    "/api/library/set-template": { name: "library-set-template", kind: "write" },
    "/api/library/set-organize": { name: "library-set-organize", kind: "write" },
    "/api/library/reorder": { name: "library-reorder", kind: "write" },
    "/api/library/repair-paths": { name: "library-repair-paths", kind: "write" },
    "/api/library/cleanup": { name: "library-cleanup", kind: "write" },
    "/api/items/query": { name: "items-query", kind: "read" },
    "/api/items/keys": { name: "items-keys", kind: "read" },
    "/api/items/get": { name: "items-get", kind: "read" },
    "/api/items/facets": { name: "items-facets", kind: "read" },
    "/api/item/files": { name: "item-files", kind: "read" },
    "/api/files/unparsed": { name: "files-unparsed", kind: "read" },
    "/api/item/update": { name: "item-update", kind: "write" },
    "/api/item/favorite": { name: "item-favorite", kind: "write" },
    "/api/item/retype": { name: "item-retype", kind: "write" },
    "/api/item/retype-detect": { name: "item-retype-detect", kind: "write" },
    "/api/todo/counts": { name: "todo-counts", kind: "read" },
    "/api/todo/flags": { name: "todo-flags", kind: "read" },
    "/api/todo/cleanup": { name: "todo-cleanup", kind: "read" },
    "/api/todo/recover": { name: "todo-recover", kind: "read" },
    "/api/nfo/recover": { name: "nfo-recover", kind: "write" },
    "/api/file/dirs": { name: "file-dirs", kind: "read" },
    "/api/file/unrecognized": { name: "file-unrecognized", kind: "read" },
    "/api/file/bind": { name: "file-bind", kind: "write" },
    "/api/file/bind-local": { name: "file-bind-local", kind: "write" },
    "/api/file/bind-many": { name: "file-bind-many", kind: "write" },
    "/api/file/set-season": { name: "file-set-season", kind: "write" },
    "/api/item/dirs": { name: "item-dirs", kind: "read" },
    "/api/item/episodes": { name: "item-episodes", kind: "read" },
    "/api/item/spread-seasons": { name: "item-spread-seasons", kind: "write" },
    "/api/item/rebind": { name: "item-rebind", kind: "write" },
    "/api/item/unbind": { name: "item-unbind", kind: "write" },
    "/api/item/merge": { name: "item-merge", kind: "write" },
    "/api/scrape/show": { name: "scrape-show", kind: "write" },
    "/api/scrape/keys": { name: "scrape-keys", kind: "write" },
    "/api/translate/items": { name: "translate-items", kind: "write" },
    "/api/resource/fetch": { name: "resource-fetch", kind: "write" },
    "/api/llm/test": { name: "llm-test", kind: "read" },
    "/api/dmm/test": { name: "dmm-test", kind: "read" },
    "/api/tmdb/test": { name: "tmdb-test", kind: "read" },
    "/api/tmdb/search": { name: "tmdb-search", kind: "read" },
    "/api/tmdb/suggest": { name: "tmdb-suggest", kind: "write" },
    "/api/proxy/test": { name: "proxy-test", kind: "read" },
    "/api/data/open": { name: "data-open", kind: "write" },
    "/api/files/reveal": { name: "files-reveal", kind: "write" },
  };
  return table[pathname] ?? null;
}

function bearerFromHeader(value: string | string[] | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  if (!text) return null;
  const match = /^Bearer\s+(.+)$/i.exec(text.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function authorized(req: IncomingMessage, url: URL, token: string): boolean {
  if (authorizeLanRequest(url, token)) return true;
  const bearer = bearerFromHeader(req.headers.authorization);
  return bearer !== null && isValidLanToken(bearer, token);
}

function httpStatusForExit(exitCode: ExitCode): number {
  switch (exitCode) {
    case EXIT.USAGE:
    case EXIT.NEEDS_INPUT:
      return 400;
    case EXIT.RETRYABLE:
      return 409;
    case EXIT.NOT_FOUND:
      return 404;
    default:
      return 500;
  }
}

function sendText(res: ServerResponse, status: number, text: string): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, {
    Allow: allow,
    "Content-Length": "0",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end();
}

/** 错误体统一出口: 脱敏 token; 非 AppError 只回通用 500 (不带内部细节/绝对路径)。 */
function sendError(res: ServerResponse, err: unknown, secret: string): void {
  if (err instanceof AppError) {
    const payload = redactValue(
      {
        error: err.message,
        code: exitCodeName(err.exitCode),
        exitCode: err.exitCode,
        ...(err.details ? { details: err.details } : {}),
      },
      [secret],
    );
    sendJson(res, httpStatusForExit(err.exitCode), payload);
    return;
  }
  sendJson(res, 500, { error: "internal error", code: "INTERNAL", exitCode: EXIT.INTERNAL });
}

function readBoundedBody(req: IncomingMessage, limit: number): Promise<{ body: Buffer | null; tooLarge: boolean }> {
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

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_ADMIN_BODY_BYTES) {
    req.resume();
    throw new AppError("请求体过大", EXIT.USAGE, { limit: MAX_ADMIN_BODY_BYTES });
  }
  const read = await readBoundedBody(req, MAX_ADMIN_BODY_BYTES);
  if (!read.body) throw new AppError(read.tooLarge ? "请求体过大" : "无法读取请求体", EXIT.USAGE);
  const text = read.body.toString("utf8").trim();
  if (!text) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AppError("请求体不是合法 JSON", EXIT.USAGE);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError("请求体必须是 JSON 对象", EXIT.USAGE);
  }
  return raw as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value === "string" && value.trim() !== "") return value;
  throw new AppError(`缺少或非法的字段: ${field}`, EXIT.USAGE, { field });
}

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  throw new AppError(`字段不合法: ${field}`, EXIT.USAGE, { field });
}

function requirePositiveInt(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  throw new AppError(`缺少或非法的字段: ${field}`, EXIT.USAGE, { field });
}

function optionalInt(body: Record<string, unknown>, field: string): number | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  throw new AppError(`字段不合法: ${field}`, EXIT.USAGE, { field });
}

function optionalFlag(body: Record<string, unknown>, field: string): boolean | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  throw new AppError(`字段不合法: ${field}`, EXIT.USAGE, { field });
}

function optionalStringArray(body: Record<string, unknown>, field: string): string[] | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value as string[];
  throw new AppError(`字段不合法: ${field}`, EXIT.USAGE, { field });
}

function requiredFlag(body: Record<string, unknown>, field: string): boolean {
  const value = body[field];
  if (typeof value !== "boolean") throw new AppError(`缺少或非法的字段: ${field}`, EXIT.USAGE, { field });
  return value;
}

function listRoots(rt: Runtime): string[] {
  const fromEnv = parseBrowseRoots(process.env.KURA_BROWSE_ROOTS);
  if (fromEnv.length > 0) return fromEnv;
  return listLibraries(rt.db).map((library) => library.root);
}

export interface AdminRouteContext {
  rt: Runtime;
  token: string;
  version: string;
  hub: EventHub;
  deps?: TaskServiceDeps;
}

export async function handleAdminRoute(
  ctx: AdminRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  route: AdminRoute,
): Promise<void> {
  if (!authorized(req, url, ctx.token)) {
    sendText(res, 404, "not found");
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  const deps: ApiDeps = { ...(ctx.deps ?? {}), sink: hubEventSink(ctx.hub) };
  try {
    if (route.name === "config") {
      if (method === "GET" || method === "HEAD") {
        sendJson(res, 200, configGetApi(ctx.rt));
        return;
      }
      if (method === "POST" || method === "PUT") {
        const body = await readJsonObject(req);
        sendJson(res, 200, configSetApi(ctx.rt, body as never));
        return;
      }
      sendMethodNotAllowed(res, "GET, HEAD, POST, PUT");
      return;
    }
    if (route.name === "data-open" || route.name === "files-reveal") {
      if (method !== "POST") {
        sendMethodNotAllowed(res, "POST");
        return;
      }
      sendJson(res, 501, {
        error:
          route.name === "data-open"
            ? "服务端没有本地数据目录窗口（桌面专属）；数据目录由容器卷挂载"
            : "服务端没有资源管理器（桌面专属）；用 KURA_BROWSE_ROOTS + GET /api/fs/list 浏览",
        code: "DESKTOP_ONLY",
        exitCode: EXIT.NEEDS_INPUT,
      });
      return;
    }
    if (route.kind === "read") {
      const allowed = route.name === "llm-test" || route.name === "proxy-test" || route.name === "dmm-test" || route.name === "tmdb-test" || route.name === "tmdb-search" || route.name === "items-query" || route.name === "items-keys" || route.name === "items-get" || route.name === "items-facets" || route.name === "item-files" || route.name === "files-unparsed" || route.name === "todo-counts" || route.name === "todo-flags" || route.name === "todo-cleanup" || route.name === "todo-recover" || route.name === "file-dirs" || route.name === "file-unrecognized" || route.name === "item-dirs" || route.name === "item-episodes" || route.name === "library-remove-preview"
        ? "POST"
        : "GET";
      if (allowed === "GET") {
        if (method !== "GET" && method !== "HEAD") {
          sendMethodNotAllowed(res, "GET, HEAD");
          return;
        }
      } else if (method !== "POST") {
        sendMethodNotAllowed(res, "POST");
        return;
      }
      if (route.name === "libraries") {
        sendJson(res, 200, await libraryListApi(ctx.rt));
        return;
      }
      if (route.name === "app-info") {
        sendJson(res, 200, appInfoApi(ctx.rt, { version: ctx.version, fixturesDir: deps.fixturesDir ?? null, deps }));
        return;
      }
      if (route.name === "fs-list") {
        sendJson(res, 200, await fsListApi(ctx.rt, { ...(url.searchParams.get("path") ? { path: url.searchParams.get("path")! } : {}), roots: listRoots(ctx.rt) }));
        return;
      }
      if (route.name === "update-check") {
        sendJson(res, 200, await updateCheckApi(ctx.rt, { version: ctx.version }));
        return;
      }
      const body: Record<string, unknown> = method === "POST" ? await readJsonObject(req) : {};
      if (route.name === "items-query") {
        sendJson(res, 200, await itemListApi(ctx.rt, { ...(body as Record<string, unknown>), deps } as never));
        return;
      }
      if (route.name === "items-keys") {
        sendJson(res, 200, itemKeysApi(ctx.rt, body as never));
        return;
      }
      if (route.name === "items-get") {
        sendJson(res, 200, await itemGetApi(ctx.rt, { key: requireString(body, "key"), deps }));
        return;
      }
      if (route.name === "items-facets") {
        const libraryId = optionalInt(body, "libraryId");
        sendJson(res, 200, itemFacetsApi(ctx.rt, libraryId !== undefined ? { libraryId } : {}));
        return;
      }
      if (route.name === "item-files") {
        sendJson(res, 200, itemFilesApi(ctx.rt, { key: requireString(body, "key") }));
        return;
      }
      if (route.name === "files-unparsed") {
        const libraryId = optionalInt(body, "libraryId");
        const limit = optionalInt(body, "limit");
        const offset = optionalInt(body, "offset");
        sendJson(res, 200, filesUnparsedApi(ctx.rt, { ...(libraryId !== undefined ? { libraryId } : {}), ...(limit !== undefined ? { limit } : {}), ...(offset !== undefined ? { offset } : {}) }));
        return;
      }
      if (route.name === "todo-counts") {
        const libraryId = optionalInt(body, "libraryId");
        sendJson(res, 200, todoCountsApi(ctx.rt, libraryId !== undefined ? { libraryId } : {}));
        return;
      }
      if (route.name === "todo-flags") {
        const libraryId = optionalInt(body, "libraryId");
        sendJson(res, 200, await todoFlagsApi(ctx.rt, libraryId !== undefined ? { libraryId } : {}));
        return;
      }
      if (route.name === "todo-cleanup") {
        const libraryId = optionalInt(body, "libraryId");
        sendJson(res, 200, await todoCleanupApi(ctx.rt, libraryId !== undefined ? { libraryId } : {}));
        return;
      }
      if (route.name === "todo-recover") {
        const libraryId = optionalInt(body, "libraryId");
        sendJson(res, 200, await todoRecoverApi(ctx.rt, libraryId !== undefined ? { libraryId } : {}));
        return;
      }
      if (route.name === "library-remove-preview") {
        sendJson(res, 200, await libraryRemovePreviewApi(ctx.rt, { libraryId: requirePositiveInt(body, "libraryId") }));
        return;
      }
      if (route.name === "file-dirs") {
        const libraryId = optionalInt(body, "libraryId");
        const limit = optionalInt(body, "limit");
        const offset = optionalInt(body, "offset");
        const kind = body.kind === "tv" || body.kind === "movie" ? body.kind : undefined;
        sendJson(res, 200, fileDirsApi(ctx.rt, { ...(libraryId !== undefined ? { libraryId } : {}), ...(limit !== undefined ? { limit } : {}), ...(offset !== undefined ? { offset } : {}), ...(kind ? { kind } : {}) }));
        return;
      }
      if (route.name === "file-unrecognized") {
        const libraryId = optionalInt(body, "libraryId");
        const limit = optionalInt(body, "limit");
        sendJson(res, 200, fileUnrecognizedApi(ctx.rt, { ...(libraryId !== undefined ? { libraryId } : {}), ...(limit !== undefined ? { limit } : {}) }));
        return;
      }
      if (route.name === "item-dirs") {
        sendJson(res, 200, itemDirsApi(ctx.rt, { key: requireString(body, "key") }));
        return;
      }
      if (route.name === "item-episodes") {
        sendJson(res, 200, itemEpisodesApi(ctx.rt, { key: requireString(body, "key") }));
        return;
      }
      if (route.name === "llm-test") {
        sendJson(res, 200, await llmTestApi(ctx.rt, deps));
        return;
      }
      if (route.name === "dmm-test") {
        const probe = optionalString(body, "probe");
        sendJson(res, 200, await dmmTestApi(ctx.rt, { ...(probe ? { probe } : {}), deps }));
        return;
      }
      if (route.name === "tmdb-test") {
        const raw = body.probeId;
        const probeId = typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : undefined;
        sendJson(res, 200, await tmdbTestApi(ctx.rt, { ...(probeId !== undefined ? { probeId } : {}), deps }));
        return;
      }
      if (route.name === "tmdb-search") {
        const kind = body.kind;
        const query = optionalString(body, "query") ?? "";
        sendJson(res, 200, await tmdbSearchApi(ctx.rt, { kind, query, deps }));
        return;
      }
      if (route.name === "proxy-test") {
        sendJson(res, 200, await proxyTestApi(ctx.rt));
        return;
      }
      sendText(res, 404, "not found");
      return;
    }

    // 以下全部是写端点 (只接受 POST)
    if (method !== "POST") {
      sendMethodNotAllowed(res, "POST");
      return;
    }
    const body = await readJsonObject(req);
    switch (route.name) {
      case "library-add": {
        const root = requireString(body, "root");
        const name = optionalString(body, "name");
        const domain = optionalString(body, "domain");
        const template = optionalString(body, "template");
        const organizeEnabled = optionalFlag(body, "organizeEnabled");
        const allowedRoots = listRoots(ctx.rt);
        sendJson(res, 200, await libraryAddApi(ctx.rt, { root, ...(name ? { name } : {}), ...(domain ? { domain } : {}), ...(template !== undefined ? { template } : {}), ...(organizeEnabled !== undefined ? { organizeEnabled } : {}), ...(allowedRoots.length > 0 ? { allowedRoots } : {}) }));
        return;
      }
      case "library-rename": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const name = requireString(body, "name");
        sendJson(res, 200, libraryRenameApi(ctx.rt, { libraryId, name }));
        return;
      }
      case "library-remove": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const confirm = optionalFlag(body, "confirm");
        sendJson(res, 200, await libraryRemoveApi(ctx.rt, { libraryId, ...(confirm !== undefined ? { confirm } : {}) }));
        return;
      }
      case "library-relocate": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const root = requireString(body, "root");
        const apply = optionalFlag(body, "apply");
        const confirm = optionalFlag(body, "confirm");
        sendJson(res, 200, await libraryRelocateApi(ctx.rt, { libraryId, root, ...(apply !== undefined ? { apply } : {}), ...(confirm !== undefined ? { confirm } : {}) }));
        return;
      }
      case "library-set-template": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const dimension = optionalString(body, "dimension");
        const template = optionalString(body, "template");
        sendJson(res, 200, librarySetTemplateApi(ctx.rt, { libraryId, ...(dimension !== undefined ? { dimension } : {}), ...(template !== undefined ? { template } : {}) }));
        return;
      }
      case "library-set-organize": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const enabled = requiredFlag(body, "enabled");
        sendJson(res, 200, librarySetOrganizeApi(ctx.rt, { libraryId, enabled }));
        return;
      }
      case "library-reorder": {
        const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is number => Number.isInteger(id)) : null;
        if (!ids) throw new AppError("缺少或非法的字段: ids", EXIT.USAGE, { field: "ids" });
        sendJson(res, 200, libraryReorderApi(ctx.rt, { ids }));
        return;
      }
      case "library-repair-paths": {
        const libraryId = optionalInt(body, "libraryId");
        const apply = optionalFlag(body, "apply");
        const confirm = optionalFlag(body, "confirm");
        sendJson(res, 200, await libraryRepairPathsApi(ctx.rt, { ...(libraryId !== undefined ? { libraryId } : {}), ...(apply !== undefined ? { apply } : {}), ...(confirm !== undefined ? { confirm } : {}) }));
        return;
      }
      case "library-cleanup": {
        const libraryId = optionalInt(body, "libraryId");
        const apply = optionalFlag(body, "apply");
        const confirm = optionalFlag(body, "confirm");
        sendJson(res, 200, await libraryCleanupApi(ctx.rt, { ...(libraryId !== undefined ? { libraryId } : {}), ...(apply !== undefined ? { apply } : {}), ...(confirm !== undefined ? { confirm } : {}) }));
        return;
      }
      case "item-update": {
        const key = requireString(body, "key");
        const patch = body.patch && typeof body.patch === "object" && !Array.isArray(body.patch) ? (body.patch as Record<string, string | string[] | number>) : undefined;
        const pin = optionalStringArray(body, "pin");
        const unpin = optionalStringArray(body, "unpin");
        sendJson(res, 200, itemUpdateApi(ctx.rt, { key, ...(patch !== undefined ? { patch } : {}), ...(pin !== undefined ? { pin } : {}), ...(unpin !== undefined ? { unpin } : {}) }));
        return;
      }
      case "item-favorite": {
        const key = requireString(body, "key");
        const favorite = requiredFlag(body, "favorite");
        sendJson(res, 200, itemFavoriteApi(ctx.rt, { key, favorite }));
        return;
      }
      case "item-retype": {
        const key = requireString(body, "key");
        const contentType = requireString(body, "contentType");
        sendJson(res, 200, itemRetypeApi(ctx.rt, { key, contentType }));
        return;
      }
      case "item-retype-detect": {
        const apply = optionalFlag(body, "apply");
        sendJson(res, 200, itemRetypeDetectApi(ctx.rt, apply !== undefined ? { apply } : {}));
        return;
      }
      case "nfo-recover": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const apply = optionalFlag(body, "apply");
        const confirm = optionalFlag(body, "confirm");
        sendJson(res, 200, await nfoRecoverApi(ctx.rt, { libraryId, ...(apply !== undefined ? { apply } : {}), ...(confirm !== undefined ? { confirm } : {}) }));
        return;
      }
      case "file-bind": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const dir = requireString(body, "dir");
        const key = requireString(body, "key");
        const paths = optionalStringArray(body, "paths");
        const season = optionalInt(body, "season");
        sendJson(res, 200, await fileBindApi(ctx.rt, { libraryId, dir, key, ...(paths ? { paths } : {}), ...(season !== undefined ? { season } : {}), deps }));
        return;
      }
      case "file-bind-local": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const dir = requireString(body, "dir");
        const paths = optionalStringArray(body, "paths");
        const title = optionalString(body, "title");
        const type = body.type === "movie" || body.type === "tv" ? body.type : undefined;
        sendJson(res, 200, fileBindLocalApi(ctx.rt, { libraryId, dir, ...(paths ? { paths } : {}), ...(title !== undefined ? { title } : {}), ...(type ? { type } : {}) }));
        return;
      }
      case "file-bind-many": {
        const libraryId = requirePositiveInt(body, "libraryId");
        if (!Array.isArray(body.items)) throw new AppError("缺少或非法的字段: items", EXIT.USAGE, { field: "items" });
        const items = (body.items as unknown[])
          .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry))
          .map((entry) => ({
            dir: typeof entry.dir === "string" ? entry.dir : "",
            key: typeof entry.key === "string" ? entry.key : "",
            ...(Array.isArray(entry.paths) && entry.paths.every((p) => typeof p === "string") ? { paths: entry.paths as string[] } : {}),
          }));
        if (items.some((item) => !item.dir || !item.key)) throw new AppError("items 每项需要 dir 与 key", EXIT.USAGE);
        sendJson(res, 200, await fileBindManyApi(ctx.rt, { libraryId, items, deps }));
        return;
      }
      case "file-set-season": {
        const libraryId = requirePositiveInt(body, "libraryId");
        const dir = requireString(body, "dir");
        const season = optionalInt(body, "season");
        if (season === undefined) throw new AppError("缺少或非法的字段: season", EXIT.USAGE, { field: "season" });
        const key = optionalString(body, "key");
        sendJson(res, 200, fileSetSeasonApi(ctx.rt, { libraryId, dir, season, ...(key ? { key } : {}) }));
        return;
      }
      case "item-spread-seasons": {
        const key = requireString(body, "key");
        const dir = optionalString(body, "dir");
        sendJson(res, 200, itemSpreadSeasonsApi(ctx.rt, { key, ...(dir ? { dir } : {}) }));
        return;
      }
      case "item-rebind": {
        const key = requireString(body, "key");
        const newKey = requireString(body, "newKey");
        sendJson(res, 200, await itemRebindApi(ctx.rt, { key, newKey, deps }));
        return;
      }
      case "item-unbind": {
        sendJson(res, 200, itemUnbindApi(ctx.rt, { key: requireString(body, "key") }));
        return;
      }
      case "item-merge": {
        const from = requireString(body, "from");
        const into = requireString(body, "into");
        sendJson(res, 200, itemMergeApi(ctx.rt, { from, into }));
        return;
      }
      case "scrape-show": {
        sendJson(res, 200, await scrapeShowApi(ctx.rt, { key: requireString(body, "key"), deps }));
        return;
      }
      case "scrape-keys": {
        const keys = optionalStringArray(body, "keys") ?? [];
        sendJson(res, 200, await scrapeKeysApi(ctx.rt, { keys, deps }));
        return;
      }
      case "translate-items": {
        sendJson(res, 200, await translateItemsApi(ctx.rt, { keys: body.keys, deps }));
        return;
      }
      case "resource-fetch": {
        sendJson(res, 200, await resourceFetchApi(ctx.rt, { key: requireString(body, "key"), deps }));
        return;
      }
      case "tmdb-suggest": {
        const libraryId = optionalInt(body, "libraryId");
        const kind = body.kind === "tv" || body.kind === "movie" ? body.kind : undefined;
        const dirs = optionalStringArray(body, "dirs");
        const ai = optionalFlag(body, "ai");
        sendJson(res, 200, await tmdbSuggestApi(ctx.rt, { ...(libraryId !== undefined ? { libraryId } : {}), ...(kind ? { kind } : {}), ...(dirs ? { dirs } : {}), ...(ai !== undefined ? { ai } : {}), deps }));
        return;
      }
      default:
        sendText(res, 404, "not found");
        return;
    }
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendError(res, err, ctx.token);
  }
}
