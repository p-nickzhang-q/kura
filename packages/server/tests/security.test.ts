import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary, generateLanToken, openRuntime, type Runtime } from "@kura/core";
import { redactSecrets, redactValue } from "../src/redact";
import { startKuraServer } from "../src/server";

/**
 * ADR 0028 P4 安全收尾:
 *  - 所有响应 (HTML/API/图片/视频/SSE/错误/静态资产/healthz) 统一带 Referrer-Policy: no-referrer
 *    与 X-Content-Type-Options: nosniff;
 *  - 请求日志 / 错误体 / healthz 不含 token 或库信息;
 *  - 无 token / 错 token 仍 404 (不泄露路由存在)。
 */
const TOKEN = generateLanToken();
const WRONG = "wrong-token-should-not-leak";
const VERSION = "9.9.9-p4";

function auth(route: string, token = TOKEN): string {
  const sep = route.includes("?") ? "&" : "?";
  return `${route}${sep}token=${encodeURIComponent(token)}`;
}

function expectSecurityHeaders(res: Response): void {
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

describe("服务端 P4 安全头与脱敏", () => {
  let root: string;
  let rt: Runtime;
  let info: Awaited<ReturnType<typeof startKuraServer>>;
  let base: string;
  let fileId: number;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-server-p4-"));
    rt = await openRuntime({ dataDir: join(root, "data") });
    const movies = join(root, "movies");
    const library = createLibrary(rt.db, { name: "秘密片库", root: movies, domain: "av" });
    await mkdir(join(movies, "ABC-001"), { recursive: true });
    const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const videoPath = join(movies, "ABC-001", "ABC-001.mp4");
    await writeFile(videoPath, Buffer.alloc(1024, 3));
    await writeFile(join(movies, "ABC-001", "ABC-001-poster.jpg"), posterBytes);
    await mkdir(join(root, "data", "resources"), { recursive: true });
    await writeFile(join(root, "data", "resources", "abcdef12.jpg"), posterBytes);
    rt.db.run(
      "insert into items (number, content_type, title) values (?, 'censored', '片一')",
      ["ABC-001"],
    );
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [videoPath, library.id, "ABC-001", 1024, 1],
    );
    fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'ABC-001'")!.id;
    const webDir = join(root, "web");
    await mkdir(join(webDir, "assets"), { recursive: true });
    await writeFile(join(webDir, "index.html"), '<!doctype html><html><body><div id="app"></div></body></html>');
    await writeFile(join(webDir, "assets", "index-test.js"), 'console.log("shell");');
    await writeFile(join(webDir, "favicon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    info = await startKuraServer(rt, { token: TOKEN, version: VERSION, port: 0, host: "127.0.0.1", webDir });
    base = `http://127.0.0.1:${info.port}`;
  });

  afterEach(async () => {
    await info.close();
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  test("所有响应类型都带 Referrer-Policy: no-referrer 与 X-Content-Type-Options: nosniff", async () => {
    const routes: [string, RequestInit?][] = [
      ["/healthz"],
      ["/"],
      ["/index.html"],
      ["/assets/index-test.js"],
      ["/assets/missing.js"],
      ["/assets/..%2Findex.html"],
      ["/favicon.png"],
      ["/favicon.ico"],
      ["/apple-touch-icon.png"],
      ["/icons/icon-192.png"],
      ["/sw.js"],
      ["/"],
      [auth("/api/items?limit=5")],
      [auth("/api/item?key=ABC-001")],
      [auth("/api/item?key=NOPE")],
      [auth("/api/capabilities")],
      [auth("/image?key=ABC-001&kind=cover")],
      [auth("/api/image?key=ABC-001&kind=cover")],
      [auth("/api/resource?name=abcdef12.jpg")],
      [auth("/api/resource?name=missing.jpg")],
      [auth(`/video/${fileId}`)],
      [auth("/lan")],
      [auth("/manifest.webmanifest")],
      [auth("/api/config")],
      [auth("/api/libraries")],
      [auth("/api/data/open"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
      [auth("/api/scan"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "not json" }],
      [auth("/api/scan"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
      [auth("/api/items"), { method: "POST" }],
      [auth("/healthz"), { method: "POST" }],
      ["/api/items"],
      [auth("/api/items", WRONG)],
      ["/not-a-route"],
    ];
    for (const [route, init] of routes) {
      const res = await fetch(`${base}${route}`, init);
      expectSecurityHeaders(res);
      await res.arrayBuffer();
    }

    // SSE: long-lived stream also carries both headers + no-store / X-Accel-Buffering
    const controller = new AbortController();
    const sse = await fetch(`${base}${auth("/api/events")}`, { signal: controller.signal });
    expect(sse.status).toBe(200);
    expectSecurityHeaders(sse);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(sse.headers.get("x-accel-buffering")).toBe("no");
    await sse.body?.cancel();
    controller.abort();
  });

  test("请求 ?token= / 错 token / 错误体 / 日志都不含 token 或库信息", async () => {
    const logged: string[] = [];
    const capture = (...args: unknown[]): void => {
      logged.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    const spies = [
      spyOn(console, "log").mockImplementation(capture),
      spyOn(console, "warn").mockImplementation(capture),
      spyOn(console, "error").mockImplementation(capture),
    ];
    try {
      const requests: [string, RequestInit?][] = [
        [`/?token=${encodeURIComponent(TOKEN)}`],
        [`/api/items?token=${encodeURIComponent(TOKEN)}`],
        [`/api/items?token=${encodeURIComponent(WRONG)}`],
        [`/api/scan?token=${encodeURIComponent(TOKEN)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "not json" }],
        [`/api/scan?token=${encodeURIComponent(TOKEN)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
        [`/api/config?token=${encodeURIComponent(TOKEN)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "not json" }],
        [`/api/fs/list?token=${encodeURIComponent(TOKEN)}&path=${encodeURIComponent("/outside")}`],
      ];
      for (const [route, init] of requests) {
        const res = await fetch(`${base}${route}`, init);
        const text = await res.text();
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(WRONG);
        // 错误体是标准 JSON 形状; 不暴露服务端内部数据目录/库文件路径 (用户请求的媒体路径除外)
        if (res.status >= 400 && res.headers.get("content-type")?.includes("application/json")) {
          expect(text).not.toContain(rt.paths.dataDir);
          expect(text).not.toContain("kura.db");
          expect(text).not.toContain("config.json");
          const parsed = JSON.parse(text) as Record<string, unknown>;
          expect(typeof parsed.error).toBe("string");
        }
      }
      // /healthz 不含库/路径/token (只回 ok/version/schemaVersion)
      const health = await fetch(`${base}/healthz`);
      const healthText = await health.text();
      expect(healthText).not.toContain(TOKEN);
      expect(healthText).not.toContain(root);
      expect(healthText).not.toContain("秘密片库");
      expect(healthText).not.toContain("ABC-001");
      expect(Object.keys(JSON.parse(healthText) as Record<string, unknown>).sort()).toEqual(["ok", "schemaVersion", "version"]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(logged.join("\n")).not.toContain(TOKEN);
    expect(logged.join("\n")).not.toContain(WRONG);
  });

  test("脱敏工具: token / 带 token URL / Bearer 头 / details 递归", () => {
    const secret = "s3cr3t-token-value";
    const raw = `GET /?token=${secret}&x=1 Authorization: Bearer ${secret} url=/?token=${encodeURIComponent(secret)}`;
    const out = redactSecrets(raw, [secret]);
    expect(out).not.toContain(secret);
    expect(out).not.toContain(encodeURIComponent(secret));
    expect(out).toContain("?token=[redacted]");

    const payload = redactValue(
      { error: `bad token ${secret}`, details: { hint: `/?token=${secret}`, nested: [secret], count: 2 } },
      [secret],
    );
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect(payload.details.nested).toEqual(["[redacted]"]);
    expect(payload.details.count).toBe(2);
  });
});
