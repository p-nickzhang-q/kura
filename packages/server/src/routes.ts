import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AppError,
  EXIT,
  authorizeLanRequest,
  exitCodeName,
  getTaskDetailApi,
  isValidLanToken,
  taskFailuresApi,
  listTasksApi,
  nfoSyncApi,
  organizeApplyApi,
  organizePreviewApi,
  retryTaskApi,
  scanStartApi,
  scrapeCancelApi,
  scrapePendingApi,
  stopTaskApi,
  translateCancelApi,
  translatePendingApi,
  type ExitCode,
  type Runtime,
  type TaskServiceDeps,
} from "@kura/core";
import type { EventHub } from "./events";
import { hubEventSink } from "./events";
import { redactValue } from "./redact";

/**
 * 服务端的任务型写操作路由 + SSE (ADR 0028 P1)。
 *
 * 全部是 `handleKuraRequest` (core 的只读/播放共享处理器) 之外的**服务端专属**路由:
 * 桌面内嵌 LAN 仍然只有只读 + `POST /playback`, 行为一个字节都不变。
 *
 * 口径与 P0 一致: 先鉴权再路由 (无/错 token 一律 404, 不泄露路由存在); 任何 GET 不改库;
 * 只接受 POST 的端点对其它方法回 405 + Allow; 错误按 AppError 的退出码映射成 HTTP 状态码。
 */

export const MAX_TASK_BODY_BYTES = 256 * 1024;

export type TaskRoute =
  | { name: "events" }
  | { name: "tasks-list" }
  | { name: "tasks-detail"; id: number | null }
  | { name: "tasks-failures"; id: number | null }
  | { name: "tasks-cancel"; id: number | null }
  | { name: "tasks-retry"; id: number | null }
  | { name: "scan" }
  | { name: "scrape" }
  | { name: "scrape-cancel" }
  | { name: "nfo-sync" }
  | { name: "translate" }
  | { name: "translate-cancel" }
  | { name: "organize-preview" }
  | { name: "organize-apply" };

/** 解析任务路由的路径 (不含鉴权与查询参数)。不是这些路径就返回 null (交回共享处理器)。 */
export function classifyTaskRoute(pathname: string): TaskRoute | null {
  if (pathname === "/api/events") return { name: "events" };
  if (pathname === "/api/tasks") return { name: "tasks-list" };
  const detail = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
  if (detail) return { name: "tasks-detail", id: parseTaskId(detail[1]!) };
  const failures = /^\/api\/tasks\/([^/]+)\/failures$/.exec(pathname);
  if (failures) return { name: "tasks-failures", id: parseTaskId(failures[1]!) };
  const cancel = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
  if (cancel) return { name: "tasks-cancel", id: parseTaskId(cancel[1]!) };
  const retry = /^\/api\/tasks\/([^/]+)\/retry$/.exec(pathname);
  if (retry) return { name: "tasks-retry", id: parseTaskId(retry[1]!) };
  switch (pathname) {
    case "/api/scan":
      return { name: "scan" };
    case "/api/scrape":
      return { name: "scrape" };
    case "/api/scrape/cancel":
      return { name: "scrape-cancel" };
    case "/api/nfo-sync":
      return { name: "nfo-sync" };
    case "/api/translate":
      return { name: "translate" };
    case "/api/translate/cancel":
      return { name: "translate-cancel" };
    case "/api/organize/preview":
      return { name: "organize-preview" };
    case "/api/organize/apply":
      return { name: "organize-apply" };
    default:
      return null;
  }
}

function parseTaskId(raw: string): number | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!/^\d+$/.test(decoded)) return null;
  const id = Number(decoded);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** 退出码 → HTTP 状态码 (口径写在 docs/dev/server.md): 用法/缺凭据 400, 忙 409, 不存在 404。 */
export function httpStatusForExit(exitCode: ExitCode): number {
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

function bearerFromHeader(value: string | string[] | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  if (!text) return null;
  const match = /^Bearer\s+(.+)$/i.exec(text.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

/** 与共享处理器同一条鉴权规则: `?token=` (浏览器/EventSource/Android) 或 `Authorization: Bearer`。 */
function authorized(req: IncomingMessage, url: URL, token: string): boolean {
  if (authorizeLanRequest(url, token)) return true;
  const bearer = bearerFromHeader(req.headers.authorization);
  return bearer !== null && isValidLanToken(bearer, token);
}

function setNoReferrer(res: ServerResponse): void {
  res.setHeader("Referrer-Policy", "no-referrer");
}

function sendText(res: ServerResponse, status: number, text: string, extraHeaders: Record<string, string> = {}): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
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

/** 错误体统一出口: 脱敏 token; 非 AppError 一律只回通用 500 (不带堆栈/绝对路径/内部细节)。 */
function sendError(res: ServerResponse, err: unknown, secret: string): void {
  if (err instanceof AppError) {
    const status = httpStatusForExit(err.exitCode);
    const payload = redactValue(
      {
        error: err.message,
        code: exitCodeName(err.exitCode),
        exitCode: err.exitCode,
        ...(err.details ? { details: err.details } : {}),
      },
      [secret],
    );
    sendJson(res, status, payload);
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

/** 读 JSON 对象请求体; 空请求体当成 `{}` (例如 `POST /api/scrape/cancel` 不需要 body)。 */
async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_TASK_BODY_BYTES) {
    req.resume();
    throw new AppError("请求体过大", EXIT.USAGE, { limit: MAX_TASK_BODY_BYTES });
  }
  const read = await readBoundedBody(req, MAX_TASK_BODY_BYTES);
  if (!read.body) {
    throw new AppError(read.tooLarge ? "请求体过大" : "无法读取请求体", EXIT.USAGE);
  }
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

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  throw new AppError(`字段不合法: ${field}`, EXIT.USAGE, { field });
}

function optionalStringArray(body: Record<string, unknown>, field: string): string[] | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value as string[];
  throw new AppError(`字段不合法: ${field}`, EXIT.USAGE, { field });
}

function requireTaskId(id: number | null): number {
  if (id === null) throw new AppError("任务 id 必须是正整数", EXIT.USAGE);
  return id;
}

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export interface TaskRouteContext {
  rt: Runtime;
  token: string;
  hub: EventHub;
  /** 服务端宿主的任务依赖 (默认: core 自建 Node HttpClient; sink 由 hub 提供)。 */
  deps?: TaskServiceDeps;
}

/**
 * 处理一条任务路由 (调用方只在 `classifyTaskRoute` 命中时调它, 其它路径交回共享处理器)。
 *
 * 先鉴权再路由: 无/错 token 一律 404。GET 只读 (列表/详情/SSE), 写操作只接受 POST。
 */
export async function handleTaskRoute(
  ctx: TaskRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  route: TaskRoute,
): Promise<void> {
  setNoReferrer(res);
  // 先鉴权再路由: EventSource 只能把 token 放 query, 脚本可以用 Bearer。
  if (!authorized(req, url, ctx.token)) {
    sendText(res, 404, "not found");
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  const deps: TaskServiceDeps = { ...(ctx.deps ?? {}), sink: hubEventSink(ctx.hub) };

  if (route.name === "events") {
    if (method !== "GET") {
      sendMethodNotAllowed(res, "GET");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      // 反代 (nginx) 默认会缓冲整个响应, SSE 必须关掉缓冲, 否则事件要等连接结束才到
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    ctx.hub.subscribe(req, res);
    return;
  }

  try {
    if (route.name === "tasks-list") {
      if (method !== "GET" && method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }
      const limit = clampInt(url.searchParams.get("limit"), 20, 1, 200);
      sendJson(res, 200, { tasks: listTasksApi(ctx.rt, { limit }) });
      return;
    }

    if (route.name === "tasks-detail") {
      if (method !== "GET" && method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }
      const id = requireTaskId(route.id);
      const failureLimit = clampInt(url.searchParams.get("failureLimit"), 200, 1, 1000);
      sendJson(res, 200, getTaskDetailApi(ctx.rt, { id, failureLimit }));
      return;
    }

    if (route.name === "tasks-failures") {
      if (method !== "GET" && method !== "HEAD") {
        sendMethodNotAllowed(res, "GET, HEAD");
        return;
      }
      const id = requireTaskId(route.id);
      const limit = clampInt(url.searchParams.get("limit"), 200, 1, 1000);
      sendJson(res, 200, taskFailuresApi(ctx.rt, { id, limit }));
      return;
    }

    // 以下全部是写端点: 只接受 POST (GET 绝不改库)。
    if (method !== "POST") {
      sendMethodNotAllowed(res, "POST");
      return;
    }
    if (route.name === "tasks-cancel") {
      sendJson(res, 200, stopTaskApi(ctx.rt, { id: requireTaskId(route.id) }));
      return;
    }
    if (route.name === "tasks-retry") {
      const body = await readJsonObject(req);
      const onlyFailed = optionalFlag(body, "onlyFailed") === true;
      sendJson(res, 200, await retryTaskApi(ctx.rt, { id: requireTaskId(route.id), onlyFailed, deps }));
      return;
    }
    if (route.name === "scrape-cancel") {
      await readJsonObject(req);
      sendJson(res, 200, scrapeCancelApi(ctx.rt));
      return;
    }
    if (route.name === "translate-cancel") {
      await readJsonObject(req);
      sendJson(res, 200, translateCancelApi(ctx.rt));
      return;
    }
    if (route.name === "scan") {
      const body = await readJsonObject(req);
      const libraryId = requirePositiveInt(body, "libraryId");
      const force = optionalFlag(body, "force") === true;
      sendJson(res, 200, await scanStartApi(ctx.rt, { libraryId, force, deps }));
      return;
    }
    if (route.name === "scrape") {
      const body = await readJsonObject(req);
      const limit = optionalInt(body, "limit");
      sendJson(res, 200, await scrapePendingApi(ctx.rt, { ...(limit !== undefined ? { limit } : {}), deps }));
      return;
    }
    if (route.name === "nfo-sync") {
      const body = await readJsonObject(req);
      const libraryId = optionalInt(body, "libraryId");
      const number = optionalString(body, "number");
      const numbers = optionalStringArray(body, "numbers");
      const apply = optionalFlag(body, "apply") === true;
      const includeUnscraped = optionalFlag(body, "includeUnscraped") === true;
      const writeOnly = optionalFlag(body, "writeOnly") === true;
      sendJson(
        res,
        200,
        await nfoSyncApi(ctx.rt, {
          ...(libraryId !== undefined ? { libraryId } : {}),
          ...(number ? { number } : {}),
          ...(numbers !== undefined ? { numbers } : {}),
          apply,
          includeUnscraped,
          writeOnly,
          deps,
        }),
      );
      return;
    }
    if (route.name === "translate") {
      const body = await readJsonObject(req);
      const limit = optionalInt(body, "limit");
      sendJson(res, 200, await translatePendingApi(ctx.rt, { ...(limit !== undefined ? { limit } : {}), deps }));
      return;
    }
    if (route.name === "organize-preview") {
      const body = await readJsonObject(req);
      const libraryId = requirePositiveInt(body, "libraryId");
      sendJson(res, 200, await organizePreviewApi(ctx.rt, { libraryId }));
      return;
    }
    if (route.name === "organize-apply") {
      const body = await readJsonObject(req);
      const libraryId = requirePositiveInt(body, "libraryId");
      // 整理是唯一不可逆的动作 (ADR 0002 决策 5): HTTP 不弹窗, 所以要显式 confirm:true,
      // 与桌面那个「确认」弹窗等价 —— preview 与 apply 同源 (organizePreviewApi / organizeApplyApi)。
      if (body.confirm !== true) {
        throw new AppError("整理会移动磁盘上的文件: 必须显式传 confirm:true (先调 /api/organize/preview 看计划)", EXIT.USAGE, {
          field: "confirm",
        });
      }
      sendJson(res, 200, await organizeApplyApi(ctx.rt, { libraryId, deps }));
      return;
    }
    sendText(res, 404, "not found");
  } catch (err) {
    // 鉴权后的所有错误按 AppError 的退出码映射; 响应已经写出去了只能断开连接。
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendError(res, err, ctx.token);
  }
}
