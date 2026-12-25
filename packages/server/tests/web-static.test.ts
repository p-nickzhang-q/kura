import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateLanToken, openRuntime, type Runtime } from "@kura/core";
import { startKuraServer } from "../src/server";

/**
 * ADR 0028 P3: 服务端静态托管 Vue 构建产物 + token 门槛。
 *
 * 规则:
 *  - `/` / `/index.html` / `/assets/*` 是公开的应用外壳 (不含库数据, 让浏览器能显示
 *    「缺少/无效 token」提示), `/assets/*` 只按精确路径读文件、禁止穿越;
 *  - 根级 favicon / apple-touch-icon 按精确文件名白名单公开 (浏览器取 favicon 不带 token),
 *    其它根文件仍不暴露;
 *  - 所有数据路由 (`/api/*` 等) 与 LAN 播放页 `/lan` 仍然先鉴权, 无/错 token 一律 404;
 *  - PWA 公开资产 (`/icons/*`、`/sw.js`) 与 `/healthz` 保持既有公开行为。
 */
const TOKEN = generateLanToken();
const VERSION = "9.9.9-p3";

function auth(route: string, token = TOKEN): string {
  const sep = route.includes("?") ? "&" : "?";
  return `${route}${sep}token=${encodeURIComponent(token)}`;
}

describe("服务端 P3: 静态托管 / token / LAN 页新路径", () => {
  let root: string;
  let rt: Runtime;
  let info: Awaited<ReturnType<typeof startKuraServer>>;
  let base: string;
  const indexHtml =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="icon" href="./favicon.png">' +
    '<link rel="icon" href="./favicon.ico"><link rel="apple-touch-icon" href="./apple-touch-icon.png">' +
    '<script type="module" crossorigin src="./assets/index-abc123.js"></script>' +
    '<link rel="stylesheet" crossorigin href="./assets/index-abc123.css"></head><body><div id="app"></div></body></html>';
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const icoBytes = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-server-web-"));
    rt = await openRuntime({ dataDir: join(root, "data") });
    const webDir = join(root, "web");
    await mkdir(join(webDir, "assets"), { recursive: true });
    await writeFile(join(webDir, "index.html"), indexHtml);
    await writeFile(join(webDir, "assets", "index-abc123.js"), 'console.log("kura-ui");');
    await writeFile(join(webDir, "assets", "index-abc123.css"), "body{color:#fff}");
    await writeFile(join(webDir, "favicon.png"), Buffer.concat([pngMagic, Buffer.from("fake-png-body")]));
    await writeFile(join(webDir, "favicon.ico"), icoBytes);
    await writeFile(join(webDir, "apple-touch-icon.png"), Buffer.concat([pngMagic, Buffer.from("fake-touch-body")]));
    await writeFile(join(webDir, "secret.txt"), "not-an-asset");
    const outside = join(root, "outside.js");
    await writeFile(outside, "outside-secret");
    await symlink(outside, join(webDir, "assets", "escape.js"));
    info = await startKuraServer(rt, { token: TOKEN, version: VERSION, port: 0, host: "127.0.0.1", webDir });
    base = `http://127.0.0.1:${info.port}`;
  });

  afterEach(async () => {
    await info.close();
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  test("/ 与 /index.html 公开返回 Vue 壳 (无 token 也能加载页面来显示提示), 不含 token", async () => {
    for (const route of ["/", "/index.html"]) {
      const res = await fetch(`${base}${route}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const html = await res.text();
      expect(html).toContain('<div id="app"></div>');
      expect(html).toContain("./assets/index-abc123.js");
      expect(html).toContain('href="./favicon.png"');
      expect(html).toContain('href="./favicon.ico"');
      expect(html).toContain('href="./apple-touch-icon.png"');
      expect(html).not.toContain(TOKEN);
    }
    const head = await fetch(`${base}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    const post = await fetch(`${base}/`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  test("相对 base 的 /assets/* 公开可达、类型/长缓存正确、禁止穿越与越界读", async () => {
    const js = await fetch(`${base}/assets/index-abc123.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(js.headers.get("cache-control")).toContain("immutable");
    expect(await js.text()).toContain("kura-ui");

    const css = await fetch(`${base}/assets/index-abc123.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");

    const head = await fetch(`${base}/assets/index-abc123.js`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(Number(head.headers.get("content-length"))).toBeGreaterThan(0);
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${base}/assets/..%2Findex.html`)).status).toBe(404);
    expect((await fetch(`${base}/assets/%2e%2e%2fsecret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/assets/escape.js`)).status).toBe(404);
    expect((await fetch(`${base}/assets/index-abc123.js`, { method: "POST" })).status).toBe(405);
  });

  test("根级 favicon 白名单无 token 可取、类型正确; 其它根文件与未知路径仍 404", async () => {
    const cases: [string, string, string][] = [
      ["/favicon.png", "image/png", "fake-png-body"],
      ["/favicon.ico", "image/x-icon", ""],
      ["/apple-touch-icon.png", "image/png", "fake-touch-body"],
    ];
    for (const [route, contentType, marker] of cases) {
      const res = await fetch(`${base}${route}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(contentType);
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.byteLength).toBe(Number(res.headers.get("content-length")));
      expect(body.byteLength).toBeGreaterThan(0);
      if (marker) expect(body.toString("utf8")).toContain(marker);
      expect(body.toString("utf8")).not.toContain(TOKEN);

      const head = await fetch(`${base}${route}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe(contentType);
      expect(Number(head.headers.get("content-length"))).toBe(body.byteLength);
      expect((await head.arrayBuffer()).byteLength).toBe(0);

      const post = await fetch(`${base}${route}`, { method: "POST" });
      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET, HEAD");
    }

    // 白名单只认精确文件名: 根下其它文件、相似名、目录枚举与穿越一律不暴露
    for (const route of [
      "/secret.txt",
      "/favicon.png.bak",
      "/favicon-192.png",
      "/favicon.ico/extra",
      "/apple-touch-icon.png/extra",
    ]) {
      const res = await fetch(`${base}${route}`);
      expect(res.status).toBe(404);
      const text = await res.text();
      expect(text).not.toContain("fake-png-body");
      expect(text).not.toContain("not-an-asset");
    }
    expect((await fetch(`${base}/assets/..%2Ffavicon.png`)).status).toBe(404);
  });

  test("数据路由与 LAN 页仍先鉴权: 无/错 token 一律 404; 正确 token 正常", async () => {
    for (const route of ["/api/config", "/api/libraries", "/api/items", "/api/capabilities", "/lan", "/manifest.webmanifest"]) {
      expect((await fetch(`${base}${route}`)).status).toBe(404);
      expect((await fetch(`${base}${auth(route, "wrong-token")}`)).status).toBe(404);
    }
    const caps = await fetch(`${base}${auth("/api/capabilities")}`);
    expect(caps.status).toBe(200);
    const capsBody = (await caps.json()) as { revealInFolder: boolean };
    expect(capsBody.revealInFolder).toBe(false);

    const lan = await fetch(`${base}${auth("/lan")}`);
    expect(lan.status).toBe(200);
    expect(lan.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const lanHtml = await lan.text();
    expect(lanHtml).toContain("Kura 远程播放");
    expect(lanHtml).toContain(`/manifest.webmanifest?token=${encodeURIComponent(TOKEN)}`);

    const manifest = await fetch(`${base}${auth("/manifest.webmanifest")}`);
    expect(manifest.status).toBe(200);
    const manifestBody = (await manifest.json()) as { start_url: string };
    expect(manifestBody.start_url).toBe(`/lan?token=${encodeURIComponent(TOKEN)}`);
  });

  test("/healthz 与 PWA 公开资产不受影响", async () => {
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, version: VERSION });
    expect((await fetch(`${base}/icons/icon-192.png`)).status).toBe(200);
    expect((await fetch(`${base}/sw.js`)).status).toBe(200);
  });
});
