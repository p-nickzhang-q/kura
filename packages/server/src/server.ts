import { createServer, type Server } from "node:http";
import { AppError, EXIT, handleKuraRequest, type Runtime, type TaskServiceDeps } from "@kura/core";
import { EventHub, type EventHubOptions } from "./events";
import { classifyTaskRoute, handleTaskRoute } from "./routes";
import { classifyAdminRoute, handleAdminRoute } from "./admin-routes";
import { resolveWebDir, serveWebRequest } from "./web";

/**
 * packages/server 的 HTTP 宿主 (ADR 0028 P0–P3)。
 *
 * 路由能力全部来自 core 的传输无关 service + 共享 HTTP 处理器 (handleKuraRequest);
 * 这里只负责: 不鉴权的 /healthz、Vue 应用外壳静态托管 (`/`、`/assets/*`)、监听,
 * 以及把宿主身份/鉴权选项传给共享处理器。
 * 不打印任何请求日志: URL 的 query 里带 token, 打印出来就是明文泄漏。
 */
export interface KuraServerOptions {
  token: string;
  version: string;
  /** SSE 心跳间隔 (ms); 不传用默认 15s (测试要看心跳时改小)。 */
  sseKeepalive?: EventHubOptions;
  /** 事件总线; 不传则自建。测试要断言连接数 (断连清理) 时自己传一个。 */
  events?: EventHub;
  /** 任务写操作的宿主依赖 (服务端默认: core 自建 Node HttpClient, sink 走 SSE)。 */
  taskDeps?: TaskServiceDeps;
  /** Vue 构建产物目录 (默认 KURA_WEB_DIR / 仓库 apps/desktop/dist / 运行目录 web)。 */
  webDir?: string | null;
}

export interface KuraServerInfo {
  port: number;
  host: string;
  close(): Promise<void>;
}

function healthBody(rt: Runtime, version: string): { ok: true; version: string; schemaVersion: number } {
  return { ok: true, version, schemaVersion: rt.schemaVersion };
}

function sendHealthz(rt: Runtime, version: string, head: boolean, res: import("node:http").ServerResponse): void {
  const body = Buffer.from(JSON.stringify(healthBody(rt, version)), "utf8");
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(head ? undefined : body);
}

/**
 * 建一个未监听的 HTTP server (测试与入口共用)。
 * `/healthz` 不鉴权、只回 {ok, version, schemaVersion} (不含库内容 / 密钥 / token);
 * 其余全部交给 handleKuraRequest: 无/错 token 一律 404, 公开静态资产 (图标/sw.js) 例外。
 */
export function createKuraServer(rt: Runtime, options: KuraServerOptions): Server {
  if (!options.token) throw new AppError("服务端缺少访问 token", EXIT.INTERNAL);
  const hub = options.events ?? new EventHub(options.sseKeepalive);
  const webDir = resolveWebDir(options.webDir);
  return createServer((req, res) => {
    // P4 安全头: 所有响应 (HTML/API/图片/视频/SSE/错误/静态/healthz) 统一带。
    // Referrer-Policy: token 在 URL 里, 不外带 Referer; nosniff: 防 MIME 嗅探把资源当脚本。
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const method = (req.method ?? "GET").toUpperCase();
    const head = method === "HEAD";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": "0", "Cache-Control": "no-store" });
      res.end();
      return;
    }
    const fail = (): void => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("internal error");
      } else {
        res.destroy();
      }
    };
    void (async () => {
      if (url.pathname === "/healthz") {
        if (method !== "GET" && method !== "HEAD") {
          res.writeHead(405, { Allow: "GET, HEAD", "Content-Length": "0" });
          res.end();
          return;
        }
        sendHealthz(rt, options.version, head, res);
        return;
      }
      // ADR 0028 P3: Vue 构建产物托管在 `/` 与 `/assets/*` (应用外壳公开, 数据仍鉴权)。
      if (await serveWebRequest(webDir, req, res, url)) return;
      // ADR 0028 P1: 任务型写操作 + SSE (服务端专属, 桌面内嵌 LAN 不新增这些路由)。
      const taskRoute = classifyTaskRoute(url.pathname);
      if (taskRoute) {
        await handleTaskRoute({ rt, token: options.token, hub, deps: options.taskDeps }, req, res, url, taskRoute);
        return;
      }
      // ADR 0028 P2: 完整管理面 (库/设置/影视绑定/条目/待办/目录浏览)。
      const adminRoute = classifyAdminRoute(url.pathname);
      if (adminRoute) {
        await handleAdminRoute(
          { rt, token: options.token, version: options.version, hub, ...(options.taskDeps ? { deps: options.taskDeps } : {}) },
          req,
          res,
          url,
          adminRoute,
        );
        return;
      }
      // 旧 LAN / 只读播放路由保持原样, 只是 LAN 播放页让位到 `/lan`; manifest 随之指向它。
      await handleKuraRequest(
        rt,
        { token: options.token, host: "server", allowBearer: true, resourceRoute: true, lanPagePath: "/lan" },
        req,
        res,
      );
    })().catch(fail);
  });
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

/** 启动服务端 (端口占用直接失败, 不做桌面 LAN 的连续端口回退)。 */
export async function startKuraServer(
  rt: Runtime,
  options: KuraServerOptions & { port?: number; host?: string },
): Promise<KuraServerInfo> {
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? 8080;
  // 同一个 EventHub 既要交给 server (SSE 订阅/广播), 也要能在 close() 时结束长连接。
  const hub = options.events ?? new EventHub(options.sseKeepalive);
  const server = createKuraServer(rt, { ...options, events: hub });
  try {
    await listen(server, port, host);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "EADDRINUSE") {
      throw new AppError(`服务端端口 ${port} 已被占用`, EXIT.RETRYABLE, { port });
    }
    throw err;
  }
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  let closed = false;
  const close = (): Promise<void> => {
    if (closed) return Promise.resolve();
    closed = true;
    hub.closeAll();
    return new Promise((resolveClose) => {
      server.close(() => resolveClose());
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      (server as Server & { closeIdleConnections?: () => void }).closeIdleConnections?.();
    });
  };
  return { port: actualPort, host, close };
}
