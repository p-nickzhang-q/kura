import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLibrary,
  generateLanToken,
  openRuntime,
  startLanServer,
  transcodeCapabilities,
  type LanServerInfo,
  type Runtime,
} from "@kura/core";
import { createKuraServer, startKuraServer } from "../src/server";

/**
 * packages/server 的 HTTP 层测试 (ADR 0028 P0):
 * 真 listener + fetch, 不需要 Docker。同时与桌面内嵌 startLanServer 做 JSON 同形对比。
 */
const TOKEN = generateLanToken();
const VERSION = "9.9.9-test";

function auth(route: string, token = TOKEN): string {
  const sep = route.includes("?") ? "&" : "?";
  return `${route}${sep}token=${encodeURIComponent(token)}`;
}

describe("服务端 HTTP: /healthz / token 门槛 / 只读播放", () => {
  let root: string;
  let rt: Runtime;
  let info: Awaited<ReturnType<typeof startKuraServer>>;
  let base: string;
  let fileId: number;
  let videoBytes: Buffer;
  let posterBytes: Buffer;
  let lanInfo: LanServerInfo | null = null;
  let lanBase = "";
  const lanToken = generateLanToken();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-server-http-"));
    rt = await openRuntime({ dataDir: join(root, "data") });
    const movies = join(root, "movies");
    const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
    await mkdir(join(movies, "ABC-001"), { recursive: true });
    videoBytes = Buffer.alloc(4096);
    for (let i = 0; i < videoBytes.length; i += 1) videoBytes[i] = i % 251;
    posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const videoPath = join(movies, "ABC-001", "ABC-001.mp4");
    await writeFile(videoPath, videoBytes);
    await writeFile(join(movies, "ABC-001", "ABC-001-poster.jpg"), posterBytes);
    await mkdir(join(root, "data", "resources"), { recursive: true });
    await writeFile(join(root, "data", "resources", "abcdef12.jpg"), posterBytes);
    rt.db.run(
      "insert into items (number, content_type, title, studio, actors, tags) values (?, 'censored', '片一', ?, ?, ?)",
      ["ABC-001", "S1", JSON.stringify(["Alice"]), JSON.stringify(["tag1"])],
    );
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [videoPath, library.id, "ABC-001", videoBytes.byteLength, 1],
    );
    fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'ABC-001'")!.id;
    // P3: 服务端 `/` 托管 Vue 构建产物, LAN 播放页迁到 `/lan`; 测试放一份最小 dist 壳
    const webDir = join(root, "web");
    await mkdir(join(webDir, "assets"), { recursive: true });
    await writeFile(
      join(webDir, "index.html"),
      '<!doctype html><html><head><script type="module" crossorigin src="./assets/index-test.js"></script></head><body><div id="app"></div></body></html>',
    );
    await writeFile(join(webDir, "assets", "index-test.js"), 'console.log("kura-shell");');
    info = await startKuraServer(rt, { token: TOKEN, version: VERSION, port: 0, host: "127.0.0.1", webDir });
    base = `http://127.0.0.1:${info.port}`;
  });

  afterEach(async () => {
    if (lanInfo) {
      await lanInfo.close();
      lanInfo = null;
    }
    await info.close();
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  test("/healthz 不鉴权, 只回 {ok, version, schemaVersion}, 不含 token 或库内容", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const raw = await res.text();
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain("ABC-001");
    const body = JSON.parse(raw) as Record<string, unknown>;
    expect(body).toEqual({ ok: true, version: VERSION, schemaVersion: rt.schemaVersion });
    expect(Object.keys(body).sort()).toEqual(["ok", "schemaVersion", "version"]);

    const head = await fetch(`${base}/healthz`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    const post = await fetch(`${base}/healthz`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  test("无 token / 错 token 对非 healthz 一律 404 (含 /playback 与写方法)", async () => {
    const routes: [string, RequestInit?][] = [
      ["/lan"],
      ["/lan/"],
      ["/manifest.webmanifest"],
      ["/api/items"],
      ["/api/libraries"],
      ["/api/item?key=ABC-001"],
      ["/api/facets"],
      ["/api/capabilities"],
      ["/image?key=ABC-001&kind=cover"],
      ["/api/image?key=ABC-001&kind=cover"],
      ["/api/resource?name=abcdef12.jpg"],
      [`/video/${fileId}`],
      [`/transcode/${fileId}`],
      [`/hls/${fileId}/index.m3u8`],
      [`/hls/${fileId}/seg/0.ts`],
    ];
    for (const [route, init] of routes) {
      expect((await fetch(`${base}${route}`, init)).status).toBe(404);
      expect((await fetch(`${base}${auth(route, "wrong-token")}`, init)).status).toBe(404);
    }
    for (const token of [undefined, "wrong-token"]) {
      const url = token === undefined ? `${base}/playback` : `${base}/playback?token=${token}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileId, positionSec: 1, durationSec: 30 }),
      });
      expect(res.status).toBe(404);
    }
    // 公开静态资产按现有 findLanPublicAsset 在鉴权前分流 (与桌面 LAN 一致)
    const icon = await fetch(`${base}/icons/icon-192.png`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");
    const sw = await fetch(`${base}/sw.js`);
    expect(sw.status).toBe(200);
    expect(await sw.text()).toContain("self.skipWaiting");
    expect((await fetch(`${base}/icons/other.png`)).status).toBe(404);
  });

  test("正确 token (?token= 与 Bearer): items / item / facets / capabilities / image / resource", async () => {
    const itemsRes = await fetch(`${base}${auth("/api/items?limit=10")}`);
    expect(itemsRes.status).toBe(200);
    const items = (await itemsRes.json()) as {
      items: { key: string; title: string; cover: string | null; watched: boolean }[];
      total: number;
    };
    expect(items.total).toBe(1);
    expect(items.items[0]!.key).toBe("ABC-001");
    expect(items.items[0]!.title).toBe("片一");
    expect(items.items[0]!.cover).toBe("/image?key=ABC-001&kind=cover");
    expect(items.items[0]!.watched).toBe(false);

    // Authorization: Bearer 同样可用 (脚本/agent 推荐方式, 不让 token 进 URL 历史)
    const bearerItems = await fetch(`${base}/api/items?limit=10`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(bearerItems.status).toBe(200);
    expect(await bearerItems.json()).toEqual(items);
    expect(
      (await fetch(`${base}/api/items`, { headers: { Authorization: "Bearer wrong" } })).status,
    ).toBe(404);
    // 无 Authorization 且带错 query, 不能因为 Bearer 分支放行
    expect((await fetch(`${base}${auth("/api/items", "wrong")}`)).status).toBe(404);

    const detailRes = await fetch(`${base}${auth("/api/item?key=ABC-001")}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      key: string;
      files: { id: number; url: string }[];
      watched: boolean;
    };
    expect(detail.key).toBe("ABC-001");
    expect(detail.files[0]!.id).toBe(fileId);
    expect(detail.files[0]!.url).toBe(`/video/${fileId}`);
    expect((await fetch(`${base}${auth("/api/item?key=NOPE")}`)).status).toBe(404);

    const facets = (await (await fetch(`${base}${auth("/api/facets?limit=5")}`)).json()) as {
      limit: number;
      type: unknown[];
    };
    expect(facets.limit).toBe(5);
    expect(Array.isArray(facets.type)).toBe(true);

    const caps = (await (await fetch(`${base}${auth("/api/capabilities")}`)).json()) as Record<string, unknown>;
    expect(typeof caps.ffmpeg).toBe("boolean");
    expect(typeof caps.ffprobe).toBe("boolean");
    expect(caps.transcode).toBe(caps.ffmpeg);
    expect(caps.revealInFolder).toBe(false);

    const imageRes = await fetch(`${base}${auth("/image?key=ABC-001&kind=cover")}`);
    expect(imageRes.status).toBe(200);
    expect(imageRes.headers.get("content-type")).toBe("image/jpeg");
    expect(imageRes.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(Buffer.from(await imageRes.arrayBuffer()).equals(posterBytes)).toBe(true);
    const imageAlias = await fetch(`${base}${auth("/api/image?key=ABC-001&kind=cover")}`);
    expect(imageAlias.status).toBe(200);
    expect(Buffer.from(await imageAlias.arrayBuffer()).equals(posterBytes)).toBe(true);

    const resourceRes = await fetch(`${base}${auth("/api/resource?name=abcdef12.jpg")}`);
    expect(resourceRes.status).toBe(200);
    expect(resourceRes.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await resourceRes.arrayBuffer()).equals(posterBytes)).toBe(true);
    expect((await fetch(`${base}${auth("/api/resource?name=..%2Fkura.db")}`)).status).toBe(404);
    expect((await fetch(`${base}${auth("/api/resource?name=nope.jpg")}`)).status).toBe(404);
  });

  test("video 文件流: 完整 200 / Range 206 / If-None-Match 304 / 416 / HEAD", async () => {
    const full = await fetch(`${base}${auth(`/video/${fileId}`)}`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(full.headers.get("referrer-policy")).toBe("no-referrer");
    const fullBody = Buffer.from(await full.arrayBuffer());
    expect(fullBody.equals(videoBytes)).toBe(true);
    const etag = full.headers.get("etag");
    expect(etag).toBeTruthy();

    const rangeRes = await fetch(`${base}${auth(`/video/${fileId}`)}`, {
      headers: { Range: "bytes=10-19" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 10-19/${videoBytes.byteLength}`);
    expect(rangeRes.headers.get("content-length")).toBe("10");
    expect(Buffer.from(await rangeRes.arrayBuffer()).equals(videoBytes.subarray(10, 20))).toBe(true);

    const head = await fetch(`${base}${auth(`/video/${fileId}`)}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(videoBytes.byteLength));
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    const notModified = await fetch(`${base}${auth(`/video/${fileId}`)}`, {
      headers: { "If-None-Match": etag! },
    });
    expect(notModified.status).toBe(304);
    expect((await notModified.arrayBuffer()).byteLength).toBe(0);

    const badRange = await fetch(`${base}${auth(`/video/${fileId}`)}`, {
      headers: { Range: "bytes=99999-" },
    });
    expect(badRange.status).toBe(416);
    expect(badRange.headers.get("content-range")).toBe(`bytes */${videoBytes.byteLength}`);

    // 未登记 fileId / 非法 id 一律 404
    expect((await fetch(`${base}${auth("/video/999999")}`)).status).toBe(404);
    expect((await fetch(`${base}${auth("/video/abc")}`)).status).toBe(404);
  });

  test("POST /playback 写进度并反映到列表/详情; 规则与桌面 LAN 一致", async () => {
    const authParam = `token=${encodeURIComponent(TOKEN)}`;
    expect((await fetch(`${base}/playback?${authParam}`)).status).toBe(405);
    expect((await fetch(`${base}/playback?${authParam}`, { method: "HEAD" })).status).toBe(405);
    expect((await fetch(`${base}${auth(`/api/items`)}`, { method: "POST" })).status).toBe(405);

    const post = (body: string) =>
      fetch(`${base}/playback?${authParam}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    expect((await post("not json")).status).toBe(400);
    expect((await post("{}")).status).toBe(400);
    expect((await post(JSON.stringify({ fileId: 999999, positionSec: 1, durationSec: 30 }))).status).toBe(404);

    const save = await post(JSON.stringify({ fileId, positionSec: 8, durationSec: 30 }));
    expect(save.status).toBe(200);
    expect(save.headers.get("cache-control")).toBe("no-store");
    const saved = (await save.json()) as {
      ok: boolean;
      progress: { fileId: number; positionSec: number; durationSec: number; finished: boolean; updatedAt: number };
    };
    expect(saved.ok).toBe(true);
    expect(saved.progress.fileId).toBe(fileId);
    expect(saved.progress.positionSec).toBe(8);
    expect(saved.progress.finished).toBe(false);

    const detail = (await (await fetch(`${base}${auth("/api/item?key=ABC-001")}`)).json()) as {
      watched: boolean;
      resume: { fileId: number; positionSec: number; durationSec: number; updatedAt: number } | null;
      files: { progress: { positionSec: number; finished: boolean } | null }[];
    };
    expect(detail.watched).toBe(false);
    expect(detail.resume).toEqual({
      fileId,
      positionSec: 8,
      durationSec: 30,
      updatedAt: saved.progress.updatedAt,
    });
    expect(detail.files[0]!.progress?.positionSec).toBe(8);

    const list = (await (await fetch(`${base}${auth("/api/items?limit=10")}`)).json()) as {
      items: { key: string; resume: { fileId: number; positionSec: number } | null }[];
    };
    expect(list.items[0]!.key).toBe("ABC-001");
    expect(list.items[0]!.resume?.fileId).toBe(fileId);
    expect(list.items[0]!.resume?.positionSec).toBe(8);

    // 95% 阈值: finished + watched
    const finish = await post(JSON.stringify({ fileId, positionSec: 29, durationSec: 30 }));
    expect(((await finish.json()) as { progress: { finished: boolean } }).progress.finished).toBe(true);
    const watched = (await (await fetch(`${base}${auth("/api/item?key=ABC-001")}`)).json()) as {
      watched: boolean;
      resume: unknown;
    };
    expect(watched.watched).toBe(true);
    expect(watched.resume).toBeNull();
  });

  test("LAN 页 / manifest / PWA 资产可取; Vue 壳在 `/` 公开; 转码与 HLS 路由鉴权后按预期报错", async () => {
    const shell = await fetch(`${base}/`);
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(shell.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await shell.text()).toContain("./assets/index-test.js");
    const shellAsset = await fetch(`${base}/assets/index-test.js`);
    expect(shellAsset.status).toBe(200);
    expect(await shellAsset.text()).toContain("kura-shell");

    const page = await fetch(`${base}${auth("/lan")}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("content-security-policy")).toContain("worker-src 'self'");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await page.text();
    expect(html).toContain(`<link rel="manifest" href="/manifest.webmanifest?token=${encodeURIComponent(TOKEN)}">`);
    expect(html).not.toContain("__MANIFEST_HREF__");

    const manifestRes = await fetch(`${base}${auth("/manifest.webmanifest")}`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    const manifest = (await manifestRes.json()) as { name: string; start_url: string };
    expect(manifest.name).toBe("Kura");
    expect(manifest.start_url).toBe(`/lan?token=${encodeURIComponent(TOKEN)}`);

    // 非法 mode / 非法分片序号在路由层直接 400; 未登记 id 404 (不依赖 ffmpeg)
    expect((await fetch(`${base}${auth(`/transcode/${fileId}?mode=weird`)}`)).status).toBe(400);
    expect((await fetch(`${base}${auth(`/hls/${fileId}/seg/abc.ts`)}`)).status).toBe(400);
    expect((await fetch(`${base}${auth("/hls/999999/index.m3u8")}`)).status).toBe(404);
  });

  test("按媒体库筛选: /api/libraries 与 /api/items?libraryId= 与桌面 LAN 同口径", async () => {
    const libList = (await (await fetch(`${base}${auth("/api/libraries")}`)).json()) as {
      id: number;
      name: string;
    }[];
    expect(libList.length).toBe(1);
    const first = libList[0]!;
    expect(first.name).toBe("片库");

    // 再建第二个库, 条目只在对应库出现; 多库条目在两库都出现
    const movies2 = join(root, "movies2");
    const lib2 = createLibrary(rt.db, { name: "片库2", root: movies2, domain: "av" });
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', '片二')", ["BBB-001"]);
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', '双库')", ["MMM-001"]);
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [join(movies2, "BBB-001", "BBB-001.mp4"), lib2.id, "BBB-001", 1024, 1],
    );
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [join(root, "movies", "MMM-001", "MMM-001.mp4"), first.id, "MMM-001", 1024, 1],
    );
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [join(movies2, "MMM-001", "MMM-001.mp4"), lib2.id, "MMM-001", 1024, 1],
    );

    const listFor = async (qs: string) => {
      const res = await fetch(`${base}${auth(`/api/items?${qs}`)}`);
      expect(res.status).toBe(200);
      return (await res.json()) as { items: { key: string }[]; total: number };
    };
    const lib1Items = await listFor(`libraryId=${first.id}&limit=50`);
    expect(lib1Items.total).toBe(2);
    expect(lib1Items.items.map((item) => item.key).sort()).toEqual(["ABC-001", "MMM-001"]);
    const lib2Items = await listFor(`libraryId=${lib2.id}&limit=50`);
    expect(lib2Items.total).toBe(2);
    expect(lib2Items.items.map((item) => item.key).sort()).toEqual(["BBB-001", "MMM-001"]);
    // 非法 libraryId 忽略 -> 全部 3 条; 不会当成 q 搜索 (q 里搜不到 "libraryId=..." 之类)
    const allItems = await listFor("libraryId=abc&limit=50");
    expect(allItems.total).toBe(3);
    // 排序参数同口径走 GET /api/items?sort=<字段>[:desc]
    const sorted = await listFor("sort=number:desc&limit=50");
    expect(sorted.items.map((item) => item.key)).toEqual(["MMM-001", "BBB-001", "ABC-001"]);
    const badSort = await listFor("sort=evil&limit=50");
    expect(badSort.total).toBe(3);
    const badZero = await listFor("libraryId=0&limit=50");
    expect(badZero.total).toBe(3);
    const qOnly = await listFor(`q=${encodeURIComponent("libraryId=3")}`);
    expect(qOnly.total).toBe(0);
    // 服务端 /api/libraries 仍是管理面完整数组 (含 id/name), 桌面内嵌 LAN 返回最小字段
    const libsRes = await fetch(`${base}${auth("/api/libraries")}`);
    const libs = (await libsRes.json()) as { id: number; name: string; root: string }[];
    expect(libs.map((lib) => [lib.name, lib.id])).toEqual([
      ["片库", first.id],
      ["片库2", lib2.id],
    ]);
    expect(libs.every((lib) => typeof lib.root === "string")).toBe(true);

    lanInfo = await startLanServer(rt, { token: lanToken, port: 48636, portAttempts: 1, host: "127.0.0.1" });
    lanBase = `http://127.0.0.1:${lanInfo.port}`;
    const desktopLibsRes = await fetch(`${lanBase}${auth("/api/libraries", lanToken)}`);
    expect(desktopLibsRes.status).toBe(200);
    const desktopLibs = (await desktopLibsRes.json()) as Record<string, unknown>[];
    expect(desktopLibs.map((lib) => ({ id: lib.id, name: lib.name }))).toEqual(
      libs.map((lib) => ({ id: lib.id, name: lib.name })),
    );
    expect(JSON.stringify(desktopLibs)).not.toContain("root");
    expect(JSON.stringify(desktopLibs)).not.toContain("movies");
    // 桌面内嵌 LAN 的 libraryId 过滤结果与服务端一致
    const desktopLib2 = (await (
      await fetch(`${lanBase}${auth(`/api/items?libraryId=${lib2.id}&limit=50`, lanToken)}`)
    ).json()) as { items: { key: string }[]; total: number };
    expect(desktopLib2).toEqual(lib2Items);
  });

  test("与桌面内嵌 LAN 对同一请求返回同形 JSON / 同样的 Range 与图片字节", async () => {
    // ADR 0022: 内嵌 LAN 只走固定端口范围, 不接受 port:0 的系统随机端口; 这里显式给一个范围外的测试端口
    lanInfo = await startLanServer(rt, { token: lanToken, port: 48636, portAttempts: 1, host: "127.0.0.1" });
    lanBase = `http://127.0.0.1:${lanInfo.port}`;

    // 先把进度写进去, 让列表/详情都带 resume 聚合
    const playback = await fetch(`${base}${auth("/playback")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileId, positionSec: 12, durationSec: 120 }),
    });
    expect(playback.status).toBe(200);

    for (const route of ["/api/items?limit=10&offset=0", "/api/item?key=ABC-001", "/api/facets"]) {
      const desktopRes = await fetch(`${lanBase}${auth(route, lanToken)}`);
      const serverRes = await fetch(`${base}${auth(route)}`);
      expect(desktopRes.status).toBe(200);
      expect(serverRes.status).toBe(200);
      expect(await serverRes.json()).toEqual(await desktopRes.json());
    }

    // capabilities: 桌面保持转码能力位原样 (ADR 0020 起含 duration/hls), 服务端在同样字段上多一个 revealInFolder:false
    const desktopCaps = (await (await fetch(`${lanBase}${auth("/api/capabilities", lanToken)}`)).json()) as Record<string, unknown>;
    const serverCaps = (await (await fetch(`${base}${auth("/api/capabilities")}`)).json()) as Record<string, unknown>;
    expect(Object.keys(desktopCaps).sort()).toEqual(["duration", "ffmpeg", "ffprobe", "hls", "transcode"]);
    expect(serverCaps.ffmpeg).toBe(desktopCaps.ffmpeg);
    expect(serverCaps.ffprobe).toBe(desktopCaps.ffprobe);
    expect(serverCaps.transcode).toBe(desktopCaps.transcode);
    expect(serverCaps.duration).toBe(desktopCaps.duration);
    expect(serverCaps.hls).toBe(desktopCaps.hls);
    expect(serverCaps.revealInFolder).toBe(false);

    // 视频 Range: 状态/关键响应头/字节一致
    const rangeHeaders = { Range: "bytes=100-199" };
    const desktopVideo = await fetch(`${lanBase}${auth(`/video/${fileId}`, lanToken)}`, { headers: rangeHeaders });
    const serverVideo = await fetch(`${base}${auth(`/video/${fileId}`)}`, { headers: rangeHeaders });
    expect(serverVideo.status).toBe(desktopVideo.status);
    expect(serverVideo.headers.get("content-range")).toBe(desktopVideo.headers.get("content-range"));
    expect(serverVideo.headers.get("etag")).toBe(desktopVideo.headers.get("etag"));
    expect(serverVideo.headers.get("cache-control")).toBe(desktopVideo.headers.get("cache-control"));
    expect(Buffer.from(await serverVideo.arrayBuffer()).equals(Buffer.from(await desktopVideo.arrayBuffer()))).toBe(true);

    // 图片: 状态/类型/字节一致
    const desktopImage = await fetch(`${lanBase}${auth("/image?key=ABC-001&kind=cover", lanToken)}`);
    const serverImage = await fetch(`${base}${auth("/image?key=ABC-001&kind=cover")}`);
    expect(serverImage.status).toBe(desktopImage.status);
    expect(serverImage.headers.get("content-type")).toBe(desktopImage.headers.get("content-type"));
    expect(serverImage.headers.get("etag")).toBe(desktopImage.headers.get("etag"));
    expect(Buffer.from(await serverImage.arrayBuffer()).equals(Buffer.from(await desktopImage.arrayBuffer()))).toBe(true);

    // 页面 HTML: 同一套模板, 只有宿主专属文案不同; 桌面内嵌保持原「电脑端」说明,
    // 服务端 /lan 用服务端口径且不出现「电脑端」。
    const desktopPage = await (await fetch(`${lanBase}${auth("/", lanToken)}`)).text();
    const serverPage = await (await fetch(`${base}${auth("/lan")}`)).text();
    expect(desktopPage).toContain("只读访问电脑端 Kura 媒体库，退出电脑端即断开。");
    expect(serverPage).toContain("只读访问 Kura 媒体库，服务端关闭即断开。");
    expect(serverPage).not.toContain("电脑端");
    const serverAsDesktop = serverPage
      .replaceAll(encodeURIComponent(TOKEN), "TOKEN")
      .replaceAll("只读访问 Kura 媒体库，服务端关闭即断开。", "只读访问电脑端 Kura 媒体库，退出电脑端即断开。")
      .replaceAll("请先在 Kura 服务端里扫描、刮削，再回来刷新。", "请先在电脑端的 Kura 里扫描、刮削，再回来刷新。")
      .replaceAll("请确认 Kura 服务端还开着、手机和 Kura 在同一网络。", "请确认电脑端 Kura 还开着、手机和电脑在同一 Wi-Fi。")
      .replaceAll(
        "服务端未找到 ffmpeg，无法转码播放；可复制直链用 VLC / MX。",
        "电脑端未找到 ffmpeg，无法转码播放；可复制直链用 VLC / MX。",
      )
      .replaceAll("检查 Kura 服务端是否还开着。", "检查电脑端 Kura 是否还开着。")
      .replaceAll("兼容转码（旧版宿主未细分）", "兼容转码（旧版电脑端未细分）")
      .replaceAll("未知（旧版宿主未提供详细输出）", "未知（旧版电脑端未提供详细输出）")
      .replaceAll("未知（旧版宿主或当前会话信息不可用）", "未知（旧版电脑端或当前会话信息不可用）");
    expect(serverAsDesktop).toBe(desktopPage.replaceAll(encodeURIComponent(lanToken), "TOKEN"));
  });

  test("有 ffmpeg/ffprobe 时: 服务端 HLS playlist 与分片可直接播放 (与桌面同一套实现)", async () => {
    const caps = transcodeCapabilities();
    if (!caps.ffmpeg || !caps.ffprobe) return; // 环境没有 ffmpeg: 只跑其它用例
    const movies = join(root, "movies");
    const videoPath = join(movies, "HLS-009", "HLS-009.mp4");
    await mkdir(join(movies, "HLS-009"), { recursive: true });
    const made = spawnSync(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10:duration=5",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "10",
        videoPath,
      ],
      { encoding: "utf8" },
    );
    if (made.status !== 0) return; // 本机 ffmpeg 缺 libx264 时不把外部依赖失败算成用例失败
    const library = rt.db.get<{ id: number }>("select id from libraries limit 1")!.id;
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', '片二')", ["HLS-009"]);
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [videoPath, library, "HLS-009", 1024, 1],
    );
    const hlsFileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'HLS-009'")!.id;
    const playlistRes = await fetch(`${base}${auth(`/hls/${hlsFileId}/index.m3u8`)}`);
    expect(playlistRes.status).toBe(200);
    expect(playlistRes.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    const playlist = await playlistRes.text();
    expect(playlist).toContain("#EXTM3U");
    expect(playlist).toContain(`seg/0.ts?token=${encodeURIComponent(TOKEN)}`);

    const seg = await fetch(`${base}${auth(`/hls/${hlsFileId}/seg/0.ts`)}`);
    expect(seg.status).toBe(200);
    expect(seg.headers.get("content-type")).toBe("video/mp2t");
    const bytes = Buffer.from(await seg.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(1024);
    expect(bytes[0]).toBe(0x47);
  });

  test("createKuraServer 拒绝空 token (防止无意中开成无鉴权服务)", () => {
    expect(() => createKuraServer(rt, { token: "", version: VERSION })).toThrow();
    expect(() => createKuraServer(rt, { token: TOKEN, version: VERSION })).not.toThrow();
  });
});

describe("服务端数据目录存在性", () => {
  test("数据目录由 core 的 openRuntime 创建, 服务端不另开连接", async () => {
    const root = await mkdtemp(join(tmpdir(), "kura-server-dir-"));
    try {
      const rt = await openRuntime({ dataDir: join(root, "data") });
      const info = await startKuraServer(rt, { token: generateLanToken(), version: VERSION, port: 0, host: "127.0.0.1" });
      try {
        const res = await fetch(`http://127.0.0.1:${info.port}/healthz`);
        expect(res.status).toBe(200);
      } finally {
        await info.close();
        rt.close();
      }
      expect((await stat(join(root, "data", "kura.db"))).isFile()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
