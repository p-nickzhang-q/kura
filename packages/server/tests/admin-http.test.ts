import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateLanToken, openRuntime, type Runtime } from "@kura/core";
import { startKuraServer } from "../src/server";

/**
 * 服务端 P2 完整管理面 HTTP 测试 (ADR 0028):
 * 真 listener + fetch, 离线; 覆盖库/设置/影视绑定/条目/待办/目录浏览/确认两步/路径映射/只读卷。
 */
const TOKEN = generateLanToken();
const VERSION = "9.9.9-p2";

function auth(route: string, token = TOKEN): string {
  const sep = route.includes("?") ? "&" : "?";
  return `${route}${sep}token=${encodeURIComponent(token)}`;
}

async function postJson(base: string, route: string, body: unknown = {}): Promise<Response> {
  return fetch(`${base}${auth(route)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function getJson<T = Record<string, unknown>>(base: string, route: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${auth(route)}`);
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body: body as T };
}

describe("服务端 P2 管理面 HTTP", () => {
  let root: string;
  let dataDir: string;
  let rt: Runtime;
  let base: string;
  let info: Awaited<ReturnType<typeof startKuraServer>>;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of ["KURA_BROWSE_ROOTS", "KURA_TMDB_API_KEY", "KURA_DMM_API_ID", "KURA_DMM_AFFILIATE_ID", "KURA_JAVDB_COOKIE", "KURA_LLM_BASE_URL", "KURA_LLM_API_KEY", "KURA_LLM_MODEL", "KURA_TRANSLATE", "KURA_PROXY"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    root = await mkdtemp(join(tmpdir(), "kura-server-p2-"));
    dataDir = join(root, "data");
    rt = await openRuntime({ dataDir });
    info = await startKuraServer(rt, { token: TOKEN, version: VERSION, port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${info.port}`;
  });

  afterEach(async () => {
    await info.close();
    rt.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  test("路径映射全链路: config set → library add → scan → nfo sync → organize preview/apply (不改 DB 的绝对路径)", async () => {
    const logicalRoot = join(root, "nas", "video");
    const realRoot = join(root, "container", "video");
    const realDir = join(realRoot, "ABC-001");
    await mkdir(realDir, { recursive: true });
    const videoBytes = Buffer.alloc(256, 7);
    await writeFile(join(realDir, "ABC-001.mp4"), videoBytes);
    const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    await writeFile(join(realDir, "ABC-001-poster.jpg"), posterBytes);

    const cfg = await postJson(base, "/api/config", {
      pathMappings: [{ from: logicalRoot, to: realRoot }],
    });
    expect(cfg.status).toBe(200);
    const cfgBody = (await cfg.json()) as { settings: { pathMappings: { from: string; to: string }[] } };
    expect(cfgBody.settings.pathMappings).toEqual([{ from: logicalRoot, to: realRoot }]);
    expect(((await stat(join(dataDir, "config.json"))).mode & 0o777).toString(8)).toBe("600");

    const added = await postJson(base, "/api/library/add", { root: logicalRoot, name: "映射库" });
    expect(added.status).toBe(200);
    const library = (await added.json()) as { id: number; root: string; name: string };
    expect(library.root).toBe(logicalRoot);
    expect(library.name).toBe("映射库");

    const libraries = await getJson<{ id: number; rootMissing: boolean }[]>(base, "/api/libraries");
    expect(libraries.status).toBe(200);
    expect(libraries.body[0]!.id).toBe(library.id);
    expect(libraries.body[0]!.rootMissing).toBe(false);

    // 目录浏览对逻辑路径经映射读真实目录
    const browse = await getJson<{ dirs: { name: string }[] }>(base, `/api/fs/list?path=${encodeURIComponent(logicalRoot)}`);
    expect(browse.status).toBe(200);
    expect(browse.body.dirs.map((entry) => entry.name)).toContain("ABC-001");

    const scan = await postJson(base, "/api/scan", { libraryId: library.id });
    expect(scan.status).toBe(200);
    const scanReport = (await scan.json()) as { counts: { added: number } };
    expect(scanReport.counts.added).toBe(1);

    // DB 里存的是逻辑路径, 磁盘上是映射后的真实路径
    const row = rt.db.get<{ path: string }>("select path from media_files where library_id = ?", [library.id])!;
    expect(row.path).toBe(join(logicalRoot, "ABC-001", "ABC-001.mp4"));
    expect((await stat(join(realRoot, "ABC-001", "ABC-001.mp4"))).isFile()).toBe(true);

    // 经映射读图 / 读视频
    const imageRes = await fetch(`${base}${auth("/api/image?key=ABC-001&kind=cover")}`);
    expect(imageRes.status).toBe(200);
    expect(Buffer.from(await imageRes.arrayBuffer()).equals(posterBytes)).toBe(true);
    const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where library_id = ?", [library.id])!.id;
    const videoRes = await fetch(`${base}${auth(`/video/${fileId}`)}`);
    expect(videoRes.status).toBe(200);
    expect(Buffer.from(await videoRes.arrayBuffer()).equals(videoBytes)).toBe(true);

    // 条目更新 + NFO 写回 (真实路径)
    const updated = await postJson(base, "/api/item/update", {
      key: "ABC-001",
      patch: { title: "映射标题", studio: "S1" },
    });
    expect(updated.status).toBe(200);
    // 模拟已联网刮过 (离线测试不联网): 否则 nfo sync 走「读 nfo 补空字段」方向, 不会写回
    rt.db.run("update items set field_sources = ? where number = 'ABC-001'", [
      JSON.stringify({ title: "dmm", studio: "dmm" }),
    ]);
    const nfo = await postJson(base, "/api/nfo-sync", { libraryId: library.id, apply: true });
    expect(nfo.status).toBe(200);
    expect(((await nfo.json()) as { dryRun: boolean }).dryRun).toBe(false);
    const nfoPath = join(realRoot, "ABC-001", "ABC-001.nfo");
    expect(await readFile(nfoPath, "utf8")).toContain("映射标题");
    expect(rt.db.get<{ path: string }>("select path from media_files where library_id = ?", [library.id])!.path).toBe(
      join(logicalRoot, "ABC-001", "ABC-001.mp4"),
    );
    const taskList = await getJson<{ tasks: { id: number; type: string; status: string }[] }>(base, "/api/tasks?limit=5");
    expect(taskList.status).toBe(200);
    expect(taskList.body.tasks[0]!.type).toBe("nfo.sync");
    const failures = await getJson<unknown[]>(base, `/api/tasks/${taskList.body.tasks[0]!.id}/failures`);
    expect(failures.status).toBe(200);
    expect(Array.isArray(failures.body)).toBe(true);

    const preview = await postJson(base, "/api/organize/preview", { libraryId: library.id });
    expect(preview.status).toBe(200);
    const plan = (await preview.json()) as {
      plan: { entries: { action: string; from?: string; to?: string }[]; summary: { move: number } };
      applied: unknown;
    };
    expect(plan.plan.summary.move).toBe(1);
    expect(plan.applied).toBeNull();
    const move = plan.plan.entries.find((entry) => entry.action === "move")!;
    expect(move.from).toBe(join(logicalRoot, "ABC-001", "ABC-001.mp4"));
    expect(move.to!.startsWith(logicalRoot)).toBe(true);
    const realTarget = move.to!.replace(logicalRoot, realRoot);

    const noConfirm = await postJson(base, "/api/organize/apply", { libraryId: library.id });
    expect(noConfirm.status).toBe(400);
    await noConfirm.arrayBuffer();
    expect((await stat(join(realRoot, "ABC-001", "ABC-001.mp4"))).isFile()).toBe(true);
    expect(await stat(realTarget).then(() => true, () => false)).toBe(false);

    const applied = await postJson(base, "/api/organize/apply", { libraryId: library.id, confirm: true });
    expect(applied.status).toBe(200);
    const report = (await applied.json()) as { taskId: number; plan: { summary: { move: number } } };
    expect(report.plan.summary.move).toBe(1);
    expect(await stat(realTarget).then(() => true, () => false)).toBe(true);
    expect(await stat(join(realRoot, "ABC-001", "ABC-001.mp4")).then(() => true, () => false)).toBe(false);
    expect(rt.db.get<{ path: string }>("select path from media_files where library_id = ?", [library.id])!.path).toBe(
      move.to,
    );
  });

  test("GET /api/fs/list 限制在 KURA_BROWSE_ROOTS / 已配置库根内, 拒绝越界与符号链接逃逸", async () => {
    const mediaRoot = join(root, "media");
    const allowedRoot = join(root, "allowed");
    const outside = join(root, "secret");
    await mkdir(join(mediaRoot, "A"), { recursive: true });
    await mkdir(join(allowedRoot, "inner"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(mediaRoot, "A", "a.mp4"), Buffer.alloc(8));
    await symlink(outside, join(allowedRoot, "escape"));

    // 未配置 env: 默认根 = 已配置库根 (逻辑路径经映射读到真实目录)
    const added = await postJson(base, "/api/library/add", { root: mediaRoot, name: "浏览库" });
    expect(added.status).toBe(200);
    const libraryId = ((await added.json()) as { id: number }).id;
    const listed = await getJson<{ path: string; dirs: { name: string }[] }>(
      base,
      `/api/fs/list?path=${encodeURIComponent(mediaRoot)}`,
    );
    expect(listed.status).toBe(200);
    expect(listed.body.dirs.map((entry) => entry.name)).toEqual(["A"]);

    const escaped1 = await getJson(base, `/api/fs/list?path=${encodeURIComponent(join(mediaRoot, "..", "secret"))}`);
    expect(escaped1.status).toBe(400);
    const escaped2 = await getJson(base, `/api/fs/list?path=${encodeURIComponent(`${mediaRoot}/A/../../secret`)}`);
    expect(escaped2.status).toBe(400);
    const missing = await getJson(base, `/api/fs/list?path=${encodeURIComponent(join(mediaRoot, "NOPE"))}`);
    expect(missing.status).toBe(404);

    // 配置 KURA_BROWSE_ROOTS 后只允许 env 根; 符号链接逃逸也必须被拒
    process.env.KURA_BROWSE_ROOTS = allowedRoot;
    const envList = await getJson<{ path: string; dirs: { name: string }[] }>(
      base,
      `/api/fs/list?path=${encodeURIComponent(allowedRoot)}`,
    );
    expect(envList.status).toBe(200);
    expect(envList.body.dirs.map((entry) => entry.name)).toContain("inner");
    const outsideList = await getJson(base, `/api/fs/list?path=${encodeURIComponent(mediaRoot)}`);
    expect(outsideList.status).toBe(400);
    const symlinkEscape = await getJson(base, `/api/fs/list?path=${encodeURIComponent(join(allowedRoot, "escape"))}`);
    expect(symlinkEscape.status).toBe(400);
    // 书库本身仍能读 (lib id 只是为了确保创建成功)
    expect(libraryId).toBeGreaterThan(0);
  });

  test("config:get 脱敏回显 / config:set 落盘 0600 且脱敏值不覆盖真密钥; 未配置的自检错误码", async () => {
    const saved = await postJson(base, "/api/config", {
      tmdbApiKey: "tmdb-secret-9876",
      llmApiKey: "llm-secret-1234",
      javdbCookie: "_jdb_session=raw-cookie-5555",
      apiId: "dmm-id-0001",
    });
    expect(saved.status).toBe(200);
    const rawSaved = await saved.text();
    expect(rawSaved).not.toContain("tmdb-secret-9876");
    expect(rawSaved).not.toContain("llm-secret-1234");
    expect(rawSaved).not.toContain("raw-cookie-5555");
    const savedBody = JSON.parse(rawSaved) as { settings: { tmdbApiKey: string; llm: { apiKey: string }; javdbCookie: string } };
    expect(savedBody.settings.tmdbApiKey).toBe("••••9876");
    expect(savedBody.settings.llm.apiKey).toBe("••••1234");
    expect(savedBody.settings.javdbCookie.startsWith("••••")).toBe(true);

    const file = join(dataDir, "config.json");
    expect(((await stat(file)).mode & 0o777).toString(8)).toBe("600");
    const onDisk = JSON.parse(await readFile(file, "utf8")) as { tmdbApiKey: string; llm: { apiKey: string } };
    expect(onDisk.tmdbApiKey).toBe("tmdb-secret-9876");
    expect(onDisk.llm.apiKey).toBe("llm-secret-1234");

    const got = await getJson<{ settings: { tmdbApiKey: string; llm: { apiKey: string } } }>(base, "/api/config");
    expect(got.status).toBe(200);
    expect(JSON.stringify(got.body)).not.toContain("tmdb-secret-9876");
    expect(got.body.settings.tmdbApiKey).toBe("••••9876");

    // 把脱敏值原样写回: 不能覆盖真密钥
    const maskedWriteBack = await postJson(base, "/api/config", { tmdbApiKey: got.body.settings.tmdbApiKey });
    expect(maskedWriteBack.status).toBe(200);
    expect((JSON.parse(await readFile(file, "utf8")) as { tmdbApiKey: string }).tmdbApiKey).toBe("tmdb-secret-9876");

    // 清空 tmdb key, 验证未配置时的网络自检口径 (离线, 不发网络请求)
    await postJson(base, "/api/config", { tmdbApiKey: "" });
    const tmdbTest = await postJson(base, "/api/tmdb/test", {});
    expect(tmdbTest.status).toBe(200);
    expect(((await tmdbTest.json()) as { status: string }).status).toBe("missing-key");
    const tmdbSearch = await postJson(base, "/api/tmdb/search", { kind: "tv", query: "x" });
    expect(tmdbSearch.status).toBe(400);
    expect(((await tmdbSearch.json()) as { code: string }).code).toBe("NEEDS_INPUT");
    const dmm = await postJson(base, "/api/dmm/test", {});
    expect(dmm.status).toBe(200);
    expect(((await dmm.json()) as { status: string }).status).toBe("missing-config");
    const llm = await postJson(base, "/api/llm/test", {});
    expect(llm.status).toBe(400);
    expect(((await llm.json()) as { code: string }).code).toBe("NEEDS_INPUT");
    const proxy = await postJson(base, "/api/proxy/test", {});
    expect(proxy.status).toBe(200);
    expect(typeof ((await proxy.json()) as { configured: string }).configured).toBe("string");
  });

  test("capabilities: revealInFolder:false / 可写卷 organizeAvailable:true / 只读卷 false 带原因 / 只索引库是合法组合", async () => {
    const mediaRoot = join(root, "media");
    await mkdir(join(mediaRoot, "ABC-001"), { recursive: true });
    await writeFile(join(mediaRoot, "ABC-001", "ABC-001.mp4"), Buffer.alloc(32, 1));
    const added = await postJson(base, "/api/library/add", { root: mediaRoot, name: "卷库" });
    expect(added.status).toBe(200);
    const libraryId = ((await added.json()) as { id: number }).id;

    const caps = (await (await fetch(`${base}${auth("/api/capabilities")}`)).json()) as Record<string, unknown>;
    expect(caps.revealInFolder).toBe(false);
    expect(caps.organizeAvailable).toBe(true);
    expect(caps.organizeReason).toBeNull();

    await chmod(mediaRoot, 0o555);
    try {
      const readonlyCaps = (await (await fetch(`${base}${auth("/api/capabilities")}`)).json()) as {
        organizeAvailable: boolean;
        organizeReason: string | null;
      };
      expect(readonlyCaps.organizeAvailable).toBe(false);
      expect(readonlyCaps.organizeReason).toContain("只读");

      // 只读卷 + 只索引库 = 合法组合: 能力位仍 false 并说明原因, scan 照常可用
      const toggled = await postJson(base, "/api/library/set-organize", { libraryId, enabled: false });
      expect(toggled.status).toBe(200);
      const onlyIndexCaps = (await (await fetch(`${base}${auth("/api/capabilities")}`)).json()) as {
        organizeAvailable: boolean;
        organizeReason: string | null;
      };
      expect(onlyIndexCaps.organizeAvailable).toBe(false);
      expect(onlyIndexCaps.organizeReason).toContain("只索引");
      // 网页版库编辑表单里也能改回「允许整理」: 同一路由反向调用必须落库
      const restored = await postJson(base, "/api/library/set-organize", { libraryId, enabled: true });
      expect(restored.status).toBe(200);
      expect(((await restored.json()) as { organizeEnabled: boolean }).organizeEnabled).toBe(true);
      const afterRestore = (await (await fetch(`${base}${auth("/api/capabilities")}`)).json()) as {
        organizeAvailable: boolean;
        organizeReason: string | null;
      };
      expect(afterRestore.organizeReason).not.toContain("只索引");
      const scan = await postJson(base, "/api/scan", { libraryId });
      expect(scan.status).toBe(200);
      expect(((await scan.json()) as { counts: { added: number } }).counts.added).toBe(1);
    } finally {
      await chmod(mediaRoot, 0o755);
    }
  });

  test("危险操作统一两步: 无 confirm 一律 400 且不动库/磁盘", async () => {
    const mediaRoot = join(root, "media");
    const cleanupDir = join(mediaRoot, "old", "shell");
    await mkdir(cleanupDir, { recursive: true });
    await writeFile(join(cleanupDir, "poster.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await mkdir(join(mediaRoot, "keepme"), { recursive: true });
    await writeFile(join(mediaRoot, "keepme", "note.txt"), "user file");
    const added = await postJson(base, "/api/library/add", { root: mediaRoot, name: "危险库", domain: "video" });
    expect(added.status).toBe(200);
    const libraryId = ((await added.json()) as { id: number }).id;

    // library:remove
    const removeNoConfirm = await postJson(base, "/api/library/remove", { libraryId });
    expect(removeNoConfirm.status).toBe(400);
    expect(((await removeNoConfirm.json()) as { code: string }).code).toBe("USAGE");
    expect(rt.db.get<{ id: number }>("select id from libraries where id = ?", [libraryId])).toBeTruthy();
    const removePreview = await postJson(base, "/api/library/remove/preview", { libraryId });
    expect(removePreview.status).toBe(200);
    expect(((await removePreview.json()) as { library: { id: number } }).library.id).toBe(libraryId);

    // library:cleanup
    const cleanupNoConfirm = await postJson(base, "/api/library/cleanup", { libraryId, apply: true });
    expect(cleanupNoConfirm.status).toBe(400);
    await cleanupNoConfirm.arrayBuffer();
    expect(await stat(cleanupDir).then(() => true, () => false)).toBe(true);
    const cleanupDry = await postJson(base, "/api/library/cleanup", { libraryId });
    expect(cleanupDry.status).toBe(200);
    expect(((await cleanupDry.json()) as { removedDirs: string[] }).removedDirs).toContain(cleanupDir);
    expect(await stat(cleanupDir).then(() => true, () => false)).toBe(true);
    const cleanupConfirmed = await postJson(base, "/api/library/cleanup", { libraryId, apply: true, confirm: true });
    expect(cleanupConfirmed.status).toBe(200);
    expect(await stat(cleanupDir).then(() => true, () => false)).toBe(false);

    // library:repair-paths
    const repairNoConfirm = await postJson(base, "/api/library/repair-paths", { libraryId, apply: true });
    expect(repairNoConfirm.status).toBe(400);
    await repairNoConfirm.arrayBuffer();
    const repairDry = await postJson(base, "/api/library/repair-paths", { libraryId });
    expect(repairDry.status).toBe(200);
    expect(((await repairDry.json()) as { applied: boolean }).applied).toBe(false);

    // library:relocate
    const newRoot = join(root, "new-media");
    await mkdir(newRoot, { recursive: true });
    const relocateNoConfirm = await postJson(base, "/api/library/relocate", { libraryId, root: newRoot, apply: true });
    expect(relocateNoConfirm.status).toBe(400);
    await relocateNoConfirm.arrayBuffer();
    expect(rt.db.get<{ root: string }>("select root from libraries where id = ?", [libraryId])!.root).toBe(mediaRoot);
    const relocateDry = await postJson(base, "/api/library/relocate", { libraryId, root: newRoot });
    expect(relocateDry.status).toBe(200);
    expect(((await relocateDry.json()) as { applied: boolean }).applied).toBe(false);

    // nfo:recover (影视库)
    const recoverDir = join(mediaRoot, "Show", "Season 01");
    await mkdir(recoverDir, { recursive: true });
    await writeFile(join(recoverDir, "Show - S01E01.mkv"), Buffer.alloc(16, 1));
    await postJson(base, "/api/scan", { libraryId });
    const recoverDry = await postJson(base, "/api/nfo/recover", { libraryId });
    expect(recoverDry.status).toBe(200);
    expect(((await recoverDry.json()) as { confirmed: boolean }).confirmed).toBe(false);
    const itemsBefore = rt.db.get<{ n: number }>("select count(*) as n from items")!.n;
    const recoverNoConfirm = await postJson(base, "/api/nfo/recover", { libraryId, apply: true });
    expect(recoverNoConfirm.status).toBe(400);
    await recoverNoConfirm.arrayBuffer();
    expect(rt.db.get<{ n: number }>("select count(*) as n from items")!.n).toBe(itemsBefore);

    // 桌面专属 shell 操作在服务端回 501 (能力位另见 /api/capabilities)
    const openData = await postJson(base, "/api/data/open", {});
    expect(openData.status).toBe(501);
    expect(((await openData.json()) as { code: string }).code).toBe("DESKTOP_ONLY");
    const reveal = await postJson(base, "/api/files/reveal", { path: "/x" });
    expect(reveal.status).toBe(501);
    await reveal.arrayBuffer();

    // 真删 (confirm) 才删索引
    const removed = await postJson(base, "/api/library/remove", { libraryId, confirm: true });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as { removedFiles: number }).removedFiles).toBeGreaterThanOrEqual(1);
    expect(rt.db.get<{ id: number }>("select id from libraries where id = ?", [libraryId]) ?? null).toBeNull();
    // 磁盘文件仍在 (删索引不动磁盘)
    expect(await stat(join(recoverDir, "Show - S01E01.mkv")).then(() => true, () => false)).toBe(true);
  });

  test("库管理 / 条目 / 待办 / 刮削抽选 / 资源 各组读写与错误", async () => {
    const mediaRoot = join(root, "media");
    await mkdir(join(mediaRoot, "ABC-001"), { recursive: true });
    await mkdir(join(mediaRoot, "loose"), { recursive: true });
    await writeFile(join(mediaRoot, "ABC-001", "ABC-001.mp4"), Buffer.alloc(64, 3));
    await writeFile(join(mediaRoot, "loose", "random.mp4"), Buffer.alloc(16, 4));

    const added = await postJson(base, "/api/library/add", { root: mediaRoot, name: "管理库" });
    const library = (await added.json()) as { id: number; name: string };
    await postJson(base, "/api/scan", { libraryId: library.id });

    // 库管理
    const renamed = await postJson(base, "/api/library/rename", { libraryId: library.id, name: "改名库" });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { name: string }).name).toBe("改名库");
    const tpl = await postJson(base, "/api/library/set-template", { libraryId: library.id, dimension: "actor" });
    expect(tpl.status).toBe(200);
    expect(((await tpl.json()) as { template: string }).template).toContain("{actor}");
    const badTpl = await postJson(base, "/api/library/set-template", { libraryId: library.id, dimension: "nope" });
    expect(badTpl.status).toBe(400);
    await badTpl.arrayBuffer();
    const reorder = await postJson(base, "/api/library/reorder", { ids: [library.id] });
    expect(reorder.status).toBe(200);

    // 条目读
    const query = await postJson(base, "/api/items/query", { limit: 10, offset: 0, q: "ABC" });
    expect(query.status).toBe(200);
    const listed = (await query.json()) as {
      items: { key: string; coverUrl: string | null; title: string | null }[];
      total: number;
      pending: number;
      favorites: number;
    };
    expect(listed.total).toBeGreaterThanOrEqual(1);
    expect(listed.items.some((item) => item.key === "ABC-001")).toBe(true);
    const keys = await postJson(base, "/api/items/keys", { limit: 10 });
    expect(keys.status).toBe(200);
    expect(((await keys.json()) as { keys: string[] }).keys).toContain("ABC-001");
    const detail = await postJson(base, "/api/items/get", { key: "ABC-001" });
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { key: string }).key).toBe("ABC-001");
    const facets = await postJson(base, "/api/items/facets", { libraryId: library.id });
    expect(facets.status).toBe(200);
    const files = await postJson(base, "/api/items/keys", {});
    expect(files.status).toBe(200);
    const itemFiles = await postJson(base, "/api/item/files", { key: "ABC-001" });
    expect(itemFiles.status).toBe(200);
    expect(((await itemFiles.json()) as { path: string }[])[0]!.path).toContain("ABC-001.mp4");
    const unparsed = await postJson(base, "/api/files/unparsed", { libraryId: library.id });
    expect(unparsed.status).toBe(200);
    expect(((await unparsed.json()) as { files: unknown[] }).files.length).toBeGreaterThanOrEqual(1);

    // 条目写 (含错误路径)
    const update = await postJson(base, "/api/item/update", { key: "ABC-001", patch: { title: "管理标题" } });
    expect(update.status).toBe(200);
    const badUpdate = await postJson(base, "/api/item/update", { key: "ABC-001", patch: { nope: "x" } });
    expect(badUpdate.status).toBe(400);
    await badUpdate.arrayBuffer();
    const missingUpdate = await postJson(base, "/api/item/update", { key: "NOPE-999", patch: { title: "x" } });
    expect(missingUpdate.status).toBe(404);
    await missingUpdate.arrayBuffer();
    const fav = await postJson(base, "/api/item/favorite", { key: "ABC-001", favorite: true });
    expect(fav.status).toBe(200);
    expect(((await fav.json()) as { favoritedAt: number | null }).favoritedAt).not.toBeNull();
    const retype = await postJson(base, "/api/item/retype", { key: "ABC-001", contentType: "uncensored" });
    expect(retype.status).toBe(200);
    const retypeBad = await postJson(base, "/api/item/retype", { key: "ABC-001", contentType: "bogus" });
    expect(retypeBad.status).toBe(400);
    await retypeBad.arrayBuffer();
    const retypeDetect = await postJson(base, "/api/item/retype-detect", { apply: false });
    expect(retypeDetect.status).toBe(200);

    // 待办
    for (const route of ["/api/todo/counts", "/api/todo/flags", "/api/todo/cleanup", "/api/todo/recover"]) {
      const res = await postJson(base, route, { libraryId: library.id });
      expect(res.status).toBe(200);
    }

    // 刮削 / 翻译 / 资源 (离线: 缺配置按 NEEDS_INPUT / RETRYABLE 报, 不联网)
    const scrapeKeys = await postJson(base, "/api/scrape/keys", { keys: [] });
    expect(scrapeKeys.status).toBe(200);
    expect(Array.isArray(((await scrapeKeys.json()) as { reports: unknown[] }).reports)).toBe(true);
    const scrapeKeysNeedsTmdb = await postJson(base, "/api/scrape/keys", { keys: ["tmdb:tv:1399"] });
    expect(scrapeKeysNeedsTmdb.status).toBe(400);
    expect(((await scrapeKeysNeedsTmdb.json()) as { code: string }).code).toBe("NEEDS_INPUT");
    const scrapeShowNeedsTmdb = await postJson(base, "/api/scrape/show", { key: "tmdb:tv:1399" });
    expect(scrapeShowNeedsTmdb.status).toBe(400);
    expect(((await scrapeShowNeedsTmdb.json()) as { code: string }).code).toBe("NEEDS_INPUT");
    const translateNeedsLlm = await postJson(base, "/api/translate/items", { keys: ["ABC-001"] });
    expect(translateNeedsLlm.status).toBe(400);
    expect(((await translateNeedsLlm.json()) as { code: string }).code).toBe("NEEDS_INPUT");
    const noUrlsResource = await postJson(base, "/api/resource/fetch", { key: "ABC-001" });
    expect(noUrlsResource.status).toBe(409);
    expect(((await noUrlsResource.json()) as { code: string }).code).toBe("RETRYABLE");
    const missingResource = await postJson(base, "/api/resource/fetch", { key: "NOPE" });
    expect(missingResource.status).toBe(404);

    // app-info 元信息
    const appInfo = await getJson<{ version: string; schemaVersion: number; libraries: number }>(base, "/api/app-info");
    expect(appInfo.status).toBe(200);
    expect(appInfo.body.version).toBe(VERSION);
    expect(appInfo.body.schemaVersion).toBe(rt.schemaVersion);
    expect(appInfo.body.libraries).toBe(1);
  });

  test("影视域绑定走 HTTP 全程离线可用 (TMDB 未配置时只绑不刮)", async () => {
    const mediaRoot = join(root, "video");
    const showDir = join(mediaRoot, "Show", "Season 01");
    const show2Dir = join(mediaRoot, "Show2", "Season 01");
    const localDir = join(mediaRoot, "Lecture");
    await mkdir(showDir, { recursive: true });
    await mkdir(show2Dir, { recursive: true });
    await mkdir(localDir, { recursive: true });
    await writeFile(join(showDir, "Show - S01E01.mkv"), Buffer.alloc(16, 1));
    await writeFile(join(showDir, "Show - S01E02.mkv"), Buffer.alloc(16, 2));
    await writeFile(join(show2Dir, "Show2 - S01E01.mkv"), Buffer.alloc(16, 3));
    await writeFile(join(show2Dir, "Show2 - S01E02.mkv"), Buffer.alloc(16, 4));
    await writeFile(join(localDir, "lecture.mp4"), Buffer.alloc(16, 5));

    const added = await postJson(base, "/api/library/add", { root: mediaRoot, name: "影视库", domain: "video" });
    expect(added.status).toBe(200);
    const libraryId = ((await added.json()) as { id: number }).id;
    const scan = await postJson(base, "/api/scan", { libraryId });
    expect(scan.status).toBe(200);

    const dirs = await postJson(base, "/api/file/dirs", { libraryId });
    expect(dirs.status).toBe(200);
    const dirsBody = (await dirs.json()) as { dirs: { dir: string; kind: string }[]; tv: number; movie: number };
    expect(dirsBody.tv).toBeGreaterThanOrEqual(2);
    const unrecognized = await postJson(base, "/api/file/unrecognized", { libraryId });
    expect(unrecognized.status).toBe(200);
    expect(((await unrecognized.json()) as { dirs: unknown[] }).dirs.length).toBeGreaterThanOrEqual(3);

    // 单目录绑定 (TMDB 离线不校验存在, 只绑不刮)
    const bind = await postJson(base, "/api/file/bind", {
      libraryId,
      dir: join(mediaRoot, "Show"),
      key: "tmdb:tv:1399",
      paths: [join(showDir, "Show - S01E01.mkv"), join(showDir, "Show - S01E02.mkv")],
    });
    expect(bind.status).toBe(200);
    const bound = (await bind.json()) as { key: string; bound: number; scraped: unknown };
    expect(bound.key).toBe("tmdb:tv:1399");
    expect(bound.bound).toBe(2);
    expect(bound.scraped).toBeNull();

    const episodes = await postJson(base, "/api/item/episodes", { key: "tmdb:tv:1399" });
    expect(episodes.status).toBe(200);
    const episodesBody = (await episodes.json()) as { episodes: unknown[]; stats: { bound: number } };
    expect(episodesBody.stats.bound).toBe(2);
    const itemDirs = await postJson(base, "/api/item/dirs", { key: "tmdb:tv:1399" });
    expect(itemDirs.status).toBe(200);

    // 批量绑定
    const bindMany = await postJson(base, "/api/file/bind-many", {
      libraryId,
      items: [
        {
          dir: join(mediaRoot, "Show2"),
          key: "tmdb:tv:1400",
          paths: [join(show2Dir, "Show2 - S01E01.mkv"), join(show2Dir, "Show2 - S01E02.mkv")],
        },
      ],
    });
    expect(bindMany.status).toBe(200);
    expect(((await bindMany.json()) as { results: { ok: boolean }[] }).results[0]!.ok).toBe(true);

    // 本地条目
    const bindLocal = await postJson(base, "/api/file/bind-local", {
      libraryId,
      dir: join(localDir, "lecture.mp4"),
      paths: [join(localDir, "lecture.mp4")],
      title: "讲座",
    });
    expect(bindLocal.status).toBe(200);
    const local = (await bindLocal.json()) as { key: string; title: string };
    expect(local.key.startsWith("local:")).toBe(true);
    expect(local.title).toBe("讲座");

    // 改季 / 改绑 / 解绑 / 合并错误 (剧集不能合并)
    const setSeason = await postJson(base, "/api/file/set-season", {
      libraryId,
      dir: join(mediaRoot, "Show"),
      season: 2,
      key: "tmdb:tv:1399",
    });
    expect(setSeason.status).toBe(200);
    const spread = await postJson(base, "/api/item/spread-seasons", { key: "tmdb:tv:1399" });
    // 尚未刮削, 没有声明的集列表 → NEEDS_INPUT
    expect(spread.status).toBe(400);
    expect(((await spread.json()) as { code: string }).code).toBe("NEEDS_INPUT");

    const rebind = await postJson(base, "/api/item/rebind", { key: "tmdb:tv:1399", newKey: "tmdb:tv:1500" });
    expect(rebind.status).toBe(200);
    expect(((await rebind.json()) as { to: string }).to).toBe("tmdb:tv:1500");
    const mergeBad = await postJson(base, "/api/item/merge", { from: "tmdb:tv:1500", into: "tmdb:tv:1400" });
    expect(mergeBad.status).toBe(400);
    await mergeBad.arrayBuffer();
    const unbind = await postJson(base, "/api/item/unbind", { key: "tmdb:tv:1500" });
    expect(unbind.status).toBe(200);
    expect(((await unbind.json()) as { unbound: number }).unbound).toBeGreaterThanOrEqual(1);
    const unbindMissing = await postJson(base, "/api/item/unbind", { key: "tmdb:tv:1500" });
    expect(unbindMissing.status).toBe(404);
  });

  test("P2 新路由先鉴权再路由: 无/错 token 一律 404; 写端点 GET 405", async () => {
    const routes: [string, string][] = [
      ["GET", "/api/libraries"],
      ["GET", "/api/config"],
      ["GET", "/api/app-info"],
      ["GET", "/api/fs/list"],
      ["POST", "/api/library/add"],
      ["POST", "/api/config"],
      ["POST", "/api/items/query"],
      ["POST", "/api/items/keys"],
      ["POST", "/api/item/favorite"],
      ["POST", "/api/nfo/recover"],
      ["POST", "/api/file/bind"],
      ["POST", "/api/todo/counts"],
      ["POST", "/api/scrape/show"],
      ["POST", "/api/translate/items"],
      ["POST", "/api/resource/fetch"],
    ];
    for (const [method, route] of routes) {
      const init: RequestInit = {
        method,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
      };
      expect((await fetch(`${base}${route}`, init)).status).toBe(404);
      expect((await fetch(`${base}${route}?token=wrong`, init)).status).toBe(404);
    }
    // 写端点 GET 405 + Allow
    for (const route of ["/api/library/add", "/api/library/remove", "/api/library/cleanup", "/api/config"]) {
      const res = await fetch(`${base}${auth(route)}`);
      expect(res.status).toBe(route === "/api/config" ? 200 : 405);
      if (route !== "/api/config") expect(res.headers.get("allow")).toBe("POST");
      await res.arrayBuffer();
    }
  });
});
