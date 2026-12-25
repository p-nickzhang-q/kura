import { createReadStream, existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

/**
 * 服务端静态托管 Vue 构建产物 (ADR 0028 P3 决策 5/6)。
 *
 * 同一份 `apps/desktop/dist` 既给桌面 Electron `loadFile`, 也给服务端 `/` + `/assets/*`。
 * 公开范围只有 **应用外壳**: `/`、`/index.html`、Vite 产出的 `/assets/*` (只读、
 * 不含任何库数据、文件名带内容 hash), 以及根级 favicon/apple-touch-icon (浏览器取
 * favicon 不带 token, 所以只能按精确文件名放行) —— 这样浏览器在无 token / token 失效时
 * 仍能加载页面并给出明确提示; 所有数据路由 (含 `/api/*` 与 `/lan`) 仍先鉴权、无/错 token 404。
 *
 * 不做目录枚举: 只按精确路径读文件, 路径穿越 / 符号链接逃逸一律拒绝。
 */
export function resolveWebDir(explicit?: string | null): string | null {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  const env = process.env.KURA_WEB_DIR?.trim();
  if (env) candidates.push(env);
  candidates.push(join(process.cwd(), "apps/desktop/dist"));
  candidates.push(join(process.cwd(), "web"));
  for (const candidate of candidates) {
    try {
      if (existsSync(join(candidate, "index.html"))) return resolve(candidate);
    } catch {
      // 继续找下一个候选
    }
  }
  return null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
};

export function staticContentType(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** 应用外壳需要的根级公开文件: 精确文件名白名单, 不做目录枚举。 */
const PUBLIC_ROOT_FILES = new Map<string, string>([
  ["/favicon.ico", "favicon.ico"],
  ["/favicon.png", "favicon.png"],
  ["/apple-touch-icon.png", "apple-touch-icon.png"],
]);

const PUBLIC_ROOT_CACHE_CONTROL = "public, max-age=86400";

function sendText(res: ServerResponse, status: number, text: string, head: boolean, extra: Record<string, string> = {}): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });
  res.end(head ? undefined : body);
}

async function serveIndex(webDir: string | null, req: IncomingMessage, res: ServerResponse, head: boolean): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, {
      Allow: "GET, HEAD",
      "Content-Length": "0",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
    return;
  }
  if (!webDir) {
    // 没拷构建产物: 仍然是服务端在负责 `/`, 不能落回旧 LAN 页 (旧 LAN 页在 `/lan`)
    sendText(res, 404, "not found", head);
    return;
  }
  let body: Buffer;
  try {
    body = await readFile(join(webDir, "index.html"));
  } catch {
    sendText(res, 404, "not found", head);
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(head ? undefined : body);
}

/** 根级白名单文件 (favicon 等): 只认精确文件名, realpath 后仍必须在 webDir 根内。 */
async function servePublicRootFile(
  webDir: string | null,
  req: IncomingMessage,
  res: ServerResponse,
  fileName: string,
  head: boolean,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, {
      Allow: "GET, HEAD",
      "Content-Length": "0",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
    return;
  }
  if (!webDir) {
    sendText(res, 404, "not found", head);
    return;
  }
  const root = resolve(webDir);
  const target = resolve(root, fileName);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    sendText(res, 404, "not found", head);
    return;
  }
  let realTarget: string;
  let realRoot: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    [realTarget, realRoot] = await Promise.all([realpath(target), realpath(root)]);
    const realRel = relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
      sendText(res, 404, "not found", head);
      return;
    }
    info = await stat(realTarget);
  } catch {
    sendText(res, 404, "not found", head);
    return;
  }
  if (!info.isFile()) {
    sendText(res, 404, "not found", head);
    return;
  }
  res.writeHead(200, {
    "Content-Type": staticContentType(realTarget),
    "Content-Length": String(info.size),
    // 文件名不带内容 hash: 一天缓存足够, 不长到 immutable
    "Cache-Control": PUBLIC_ROOT_CACHE_CONTROL,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  if (head) {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(realTarget), res);
  } catch {
    res.destroy();
  }
}

async function serveAsset(
  webDir: string | null,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  head: boolean,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, {
      Allow: "GET, HEAD",
      "Content-Length": "0",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
    return;
  }
  if (!webDir) {
    sendText(res, 404, "not found", head);
    return;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname.slice("/assets/".length));
  } catch {
    sendText(res, 400, "bad request", head);
    return;
  }
  // Vite 的 assets 只有「目录/文件名」: 拒绝空段、. / ..、反斜杠与绝对路径。
  const segments = decoded.split("/");
  if (
    decoded.length === 0 ||
    decoded.includes("\\") ||
    decoded.includes("\0") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    sendText(res, 404, "not found", head);
    return;
  }
  const assetsRoot = resolve(webDir, "assets");
  const target = resolve(assetsRoot, ...segments);
  const rel = relative(assetsRoot, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    sendText(res, 404, "not found", head);
    return;
  }
  let realTarget: string;
  let realRoot: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    [realTarget, realRoot] = await Promise.all([realpath(target), realpath(assetsRoot)]);
    // 符号链接逃逸: realpath 后仍必须在 assets 根内
    const realRel = relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
      sendText(res, 404, "not found", head);
      return;
    }
    info = await stat(realTarget);
  } catch {
    sendText(res, 404, "not found", head);
    return;
  }
  if (!info.isFile()) {
    sendText(res, 404, "not found", head);
    return;
  }
  res.writeHead(200, {
    "Content-Type": staticContentType(realTarget),
    "Content-Length": String(info.size),
    // 文件名带内容 hash: 长缓存 immutable, 覆盖文件会换名
    "Cache-Control": "public, max-age=31536000, immutable",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  if (head) {
    res.end();
    return;
  }
  try {
    await pipeline(createReadStream(realTarget), res);
  } catch {
    res.destroy();
  }
}

/**
 * 处理一条静态请求。返回 true = 已接管 (包括 404/405), false = 不属于静态托管 (交回路由)。
 */
export async function serveWebRequest(
  webDir: string | null,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const pathname = url.pathname;
  const head = (req.method ?? "GET").toUpperCase() === "HEAD";
  if (pathname === "/" || pathname === "/index.html") {
    await serveIndex(webDir, req, res, head);
    return true;
  }
  if (pathname === "/assets" || pathname.startsWith("/assets/")) {
    await serveAsset(webDir, req, res, url, head);
    return true;
  }
  const publicRootFile = PUBLIC_ROOT_FILES.get(pathname);
  if (publicRootFile) {
    await servePublicRootFile(webDir, req, res, publicRootFile, head);
    return true;
  }
  return false;
}
