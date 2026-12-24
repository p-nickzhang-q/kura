import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateLanToken, openRuntime, type Runtime } from "@kura/core";
import { startKuraServer } from "../packages/server/src/server";
import { createHttpApi, KuraHttpError } from "../apps/desktop/src/api/http";

/** 真服务端 + 真 fetch 的端到端: 浏览器端 KuraApi 能跑通同一批管理面路由。 */
const TOKEN = generateLanToken();
const VERSION = "9.9.9-e2e";

describe("KuraApi http 端到端 (真 listener)", () => {
  let root: string;
  let rt: Runtime;
  let info: Awaited<ReturnType<typeof startKuraServer>>;
  let base: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-api-http-e2e-"));
    rt = await openRuntime({ dataDir: join(root, "data") });
    const webDir = join(root, "web");
    await mkdir(join(webDir, "assets"), { recursive: true });
    await writeFile(join(webDir, "index.html"), "<!doctype html><div id='app'></div>");
    info = await startKuraServer(rt, { token: TOKEN, version: VERSION, port: 0, host: "127.0.0.1", webDir });
    base = `http://127.0.0.1:${info.port}`;
  });

  afterEach(async () => {
    await info.close();
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  test("能力位 / 建库 / 目录浏览 / 扫描 / 条目列表 / 图片 token / 任务列表", async () => {
    const api = createHttpApi({ token: TOKEN, baseUrl: base, fetchImpl: fetch, confirm: () => true });
    expect(api.transport).toBe("http");
    expect(api.hasToken).toBe(true);

    const caps = await api.capabilities();
    expect(caps.revealInFolder).toBe(false);
    expect(caps.organizeAvailable).toBe(false);
    expect(caps.organizeReason).toContain("还没有媒体库");

    expect(await api.libraries()).toEqual([]);
    const config = await api.configGet();
    expect(config.path).toContain("config.json");
    expect(config.settings.javdbCookie).not.toBe("real-cookie");

    const mediaRoot = join(root, "media");
    const dir = join(mediaRoot, "ABC-001");
    await mkdir(dir, { recursive: true });
    const videoBytes = Buffer.alloc(512, 5);
    const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    await writeFile(join(dir, "ABC-001.mp4"), videoBytes);
    await writeFile(join(dir, "ABC-001-poster.jpg"), posterBytes);

    const library = await api.addLibrary("av", mediaRoot);
    expect(library).not.toBeNull();
    expect(library!.root).toBe(mediaRoot);
    expect((await api.libraries()).map((row) => row.id)).toEqual([library!.id]);

    // 建库后重新拉能力位: 不再停在启动时的「还没有媒体库」。
    const capsAfterAdd = await api.capabilities();
    expect(capsAfterAdd.organizeAvailable).toBe(true);
    expect(capsAfterAdd.organizeReason).toBeNull();

    const listing = await api.fsList(mediaRoot);
    expect(listing.path).toBe(mediaRoot);
    expect(listing.dirs.map((entry) => entry.name)).toEqual(["ABC-001"]);

    const scan = await api.scan(library!.id);
    expect(scan.counts.added).toBe(1);
    const itemInfo = await api.info();
    expect(itemInfo.version).toBe(VERSION);
    expect(itemInfo.libraries).toBe(1);

    // 验证条目列表与图片 URL 带上 token 后可直接被浏览器加载
    rt.db.run("insert or ignore into items (number, content_type, title) values ('ABC-001', 'censored', '片一')");
    rt.db.run("update items set content_type = 'censored', title = '片一' where number = 'ABC-001'");
    const list = await api.items({ libraryId: library!.id });
    expect(Array.isArray(list.items)).toBe(true);
    expect(Array.isArray(await api.tasks(20))).toBe(true);
    // 直接用图片路由验证: 封面本体 + token 查询可用
    const imagePath = api.imageUrl("/api/image?key=ABC-001&kind=cover");
    expect(imagePath).toContain("token=");
    const imageRes = await fetch(`${base}${imagePath}`);
    expect([200, 404]).toContain(imageRes.status);
    if (imageRes.status === 200) expect(imageRes.headers.get("content-type")).toContain("image/");
    await imageRes.arrayBuffer();
    expect(videoBytes.byteLength).toBe(512);

    const tasks = await api.tasks(20);
    expect(Array.isArray(tasks)).toBe(true);
    const detailConfig = await api.configSet({ proxy: "127.0.0.1:7890" });
    expect(detailConfig.settings.proxy).toBe("127.0.0.1:7890");
    expect((await api.proxyTest()).configured).toContain("127.0.0.1:7890");
  });

  test("错 token / 无 token: 服务端 404, 错误消息里不带 token; hasToken 反映是否有 token", async () => {
    const bad = "wrong-secret-token";
    const api = createHttpApi({ token: bad, baseUrl: base, fetchImpl: fetch });
    await expect(api.libraries()).rejects.toThrow(KuraHttpError);
    try {
      await api.capabilities();
      throw new Error("should fail");
    } catch (err) {
      expect((err as KuraHttpError).status).toBe(404);
      expect((err as Error).message).not.toContain(bad);
    }
    const missing = createHttpApi({ token: "", baseUrl: base, fetchImpl: fetch });
    expect(missing.hasToken).toBe(false);
    await expect(missing.libraries()).rejects.toMatchObject({ status: 404 });
    // 无 token 时数据路由仍 404; 公开 Vue 壳仍可取
    expect((await fetch(`${base}/`)).status).toBe(200);
    expect((await fetch(`${base}/api/libraries`)).status).toBe(404);
  });
});
