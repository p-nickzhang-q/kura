import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT,
  AppError,
  capabilitiesApi,
  createLibrary,
  facetsApi,
  facetsApiFromQuery,
  getItemApi,
  listItemsApi,
  listItemsApiFromQuery,
  listLanFacets,
  openRuntime,
  parseLanFilters,
  parseLanPlaybackPayload,
  parseLanSort,
  planLanFileResponse,
  recordPlaybackApi,
  resolveItemImagePath,
  resolveRegisteredVideoPath,
  resolveResourceFile,
  resourceDir,
  transcodeCapabilities,
  type Runtime,
} from "../src/index";

/**
 * 传输无关 service 层的离线单测 (ADR 0028 P0)。
 * HTTP 层的行为测试在 packages/server/tests/http.test.ts; 这里只验证 service 自己的契约。
 */
describe("api service 层: 条目 / facets / capabilities", () => {
  let root: string;
  let rt: Runtime;
  let fileId: number;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-api-"));
    rt = await openRuntime({ dataDir: join(root, "data") });
    const movies = join(root, "movies");
    const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
    await mkdir(join(movies, "ABC-001"), { recursive: true });
    const video = join(movies, "ABC-001", "ABC-001.mp4");
    await writeFile(video, Buffer.alloc(64, 7));
    await writeFile(join(movies, "ABC-001", "ABC-001-poster.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    rt.db.run(
      "insert into items (number, content_type, title, studio, actors, tags) values (?, 'censored', '片一', ?, ?, ?)",
      ["ABC-001", "S1", JSON.stringify(["Alice"]), JSON.stringify(["tag1"])],
    );
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [video, library.id, "ABC-001", 64, 1],
    );
    fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'ABC-001'")!.id;
  });

  afterEach(async () => {
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  test("listItemsApi 返回分页 + 封面 + 播放聚合, 与 query 适配同形", async () => {
    const direct = await listItemsApi(rt, { filters: {}, limit: 10, offset: 0 });
    const viaQuery = await listItemsApiFromQuery(rt, new URLSearchParams("limit=10"));
    expect(viaQuery).toEqual(direct);
    const result = direct as unknown as {
      items: { key: string; title: string; cover: string | null; watched: boolean; resume: unknown }[];
      total: number;
      limit: number;
      offset: number;
    };
    expect(result.total).toBe(1);
    expect(result.limit).toBe(10);
    expect(result.offset).toBe(0);
    expect(result.items[0]!.key).toBe("ABC-001");
    expect(result.items[0]!.title).toBe("片一");
    expect(result.items[0]!.cover).toBe(`/image?key=ABC-001&kind=cover`);
    expect(result.items[0]!.watched).toBe(false);
    expect(result.items[0]!.resume).toBeNull();

    // 筛选参数与 core 同一口径 (传输层只解析 query, 判定在 service)
    expect(parseLanFilters(new URLSearchParams("type=__untyped__")).untyped).toBe(true);
    const missing = await listItemsApiFromQuery(rt, new URLSearchParams("studio=不存在"));
    expect((missing as unknown as { total: number }).total).toBe(0);
  });

  test("parseLanSort 只认白名单字段与 :desc; listItemsApiFromQuery 透传排序", async () => {
    expect(parseLanSort(new URLSearchParams("sort=release"))).toEqual({ field: "release" });
    expect(parseLanSort(new URLSearchParams("sort= release:desc "))).toEqual({ field: "release", desc: true });
    expect(parseLanSort(new URLSearchParams("sort=number:DESC"))).toEqual({ field: "number", desc: true });
    for (const bad of ["", "evil", "toString", "__proto__", "release:sideways", "release:desc:x", "release:"]) {
      const expected = bad === "release:" ? { field: "release" } : undefined;
      expect(parseLanSort(new URLSearchParams(`sort=${encodeURIComponent(bad)}`))).toEqual(expected);
    }
    expect(parseLanSort(new URLSearchParams(""))).toBeUndefined();

    rt.db.run("insert into items (number, content_type, title, release_date) values (?, 'censored', ?, ?)", [
      "BBB-002",
      "片二",
      "2020-01-01",
    ]);
    rt.db.run("insert into items (number, content_type, title, release_date) values (?, 'censored', ?, ?)", [
      "CCC-003",
      "片三",
      "2024-01-01",
    ]);
    const list = async (qs: string) => {
      const res = (await listItemsApiFromQuery(rt, new URLSearchParams(qs))) as unknown as {
        items: { key: string }[];
        total: number;
      };
      expect(res.total).toBe(3);
      return res.items.map((item) => item.key);
    };
    // 空值(ABC-001 没发行日期)固定排最后, 与方向无关
    expect(await list("sort=release&limit=10")).toEqual(["BBB-002", "CCC-003", "ABC-001"]);
    expect(await list("sort=release:desc&limit=10")).toEqual(["CCC-003", "BBB-002", "ABC-001"]);
    // 非法排序忽略 -> 默认排序 (最近加入在前); 这里只验证服务仍正常返回
    expect((await list("sort=evil&limit=10")).length).toBe(3);
  });

  test("getItemApi 返回详情与文件列表; 不存在抛 AppError(NOT_FOUND)", async () => {
    const detail = (await getItemApi(rt, { key: "ABC-001" })) as unknown as {
      key: string;
      title: string;
      cover: string | null;
      files: { id: number; name: string; url: string; directPlay: boolean }[];
      watched: boolean;
      resume: unknown;
    };
    expect(detail.key).toBe("ABC-001");
    expect(detail.title).toBe("片一");
    expect(detail.cover).toBe("/image?key=ABC-001&kind=cover");
    expect(detail.files).toHaveLength(1);
    expect(detail.files[0]!.id).toBe(fileId);
    expect(detail.files[0]!.name).toBe("ABC-001.mp4");
    expect(detail.files[0]!.url).toBe(`/video/${fileId}`);
    expect(detail.watched).toBe(false);
    expect(detail.resume).toBeNull();

    for (const key of ["", "   ", "NOPE-999"]) {
      try {
        await getItemApi(rt, { key });
        throw new Error("should throw");
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).exitCode).toBe(EXIT.NOT_FOUND);
      }
    }
  });

  test("facetsApi 与旧 query 适配同形; limit 收在 1..200 缺省 200", () => {
    const viaApi = facetsApi(rt, { limit: 2 }) as unknown as { limit: number; type: unknown[] };
    expect(viaApi.limit).toBe(2);
    expect(Array.isArray(viaApi.type)).toBe(true);
    expect((facetsApi(rt, { limit: 9999 }) as unknown as { limit: number }).limit).toBe(200);
    expect((facetsApi(rt, { limit: Number.NaN }) as unknown as { limit: number }).limit).toBe(200);
    expect(listLanFacets(rt, new URLSearchParams("limit=9999"))).toEqual(facetsApi(rt, { limit: 9999 }));
    expect(facetsApiFromQuery(rt, new URLSearchParams("limit=bad"))).toEqual(facetsApi(rt, { limit: undefined }));
    expect((listLanFacets(rt) as unknown as { limit: number }).limit).toBe(200);
    expect((facetsApi(rt, { limit: 80 }) as unknown as { limit: number }).limit).toBe(80);
  });

  test("capabilitiesApi: 桌面直接回 transcodeCapabilities(), 服务端额外声明 revealInFolder:false", () => {
    const desktop = capabilitiesApi(rt, { host: "desktop" }) as unknown as Record<string, unknown>;
    const legacy = transcodeCapabilities();
    expect(desktop).toEqual(legacy);
    expect(Object.keys(desktop).sort()).toEqual(["duration", "ffmpeg", "ffprobe", "hls", "transcode"]);

    const server = capabilitiesApi(rt, { host: "server" }) as unknown as Record<string, unknown>;
    expect(server.ffmpeg).toBe(legacy.ffmpeg);
    expect(server.ffprobe).toBe(legacy.ffprobe);
    expect(server.transcode).toBe(legacy.transcode);
    expect(server.revealInFolder).toBe(false);

    // 缺省按桌面行为 (旧 LAN 路由直接调用不带 host 也保持原样)
    expect(capabilitiesApi(rt)).toEqual(legacy);
  });

  test("recordPlaybackApi 写进度并返回 {ok, progress}; 非法输入按 AppError 抛出", async () => {
    expect(parseLanPlaybackPayload({ fileId, positionSec: 8, durationSec: 30 })).toEqual({
      fileId,
      positionSec: 8,
      durationSec: 30,
    });
    expect(parseLanPlaybackPayload({ fileId: "abc", positionSec: 1, durationSec: 2 })).toBeNull();

    const saved = (await recordPlaybackApi(rt, { fileId, positionSec: 8, durationSec: 30 })) as unknown as {
      ok: boolean;
      progress: { fileId: number; positionSec: number; durationSec: number; finished: boolean; updatedAt: number };
    };
    expect(saved.ok).toBe(true);
    expect(saved.progress.fileId).toBe(fileId);
    expect(saved.progress.positionSec).toBe(8);
    expect(saved.progress.finished).toBe(false);
    expect(typeof saved.progress.updatedAt).toBe("number");

    const detail = (await getItemApi(rt, { key: "ABC-001" })) as unknown as {
      resume: { fileId: number; positionSec: number } | null;
      files: { progress: { positionSec: number } | null }[];
    };
    expect(detail.resume?.fileId).toBe(fileId);
    expect(detail.resume?.positionSec).toBe(8);
    expect(detail.files[0]!.progress?.positionSec).toBe(8);

    await expect(recordPlaybackApi(rt, { fileId: 999999, positionSec: 1, durationSec: 30 })).rejects.toMatchObject({
      exitCode: EXIT.NOT_FOUND,
    });
    await expect(recordPlaybackApi(rt, { fileId, positionSec: 1, durationSec: 0 })).rejects.toMatchObject({
      exitCode: EXIT.USAGE,
    });
  });

  test("媒体解析: 封面 sidecar / 视频白名单 / 缓存资源名白名单", async () => {
    const cover = await resolveItemImagePath(rt, "ABC-001", "cover");
    expect(cover?.contentType).toBe("image/jpeg");
    expect(cover?.size).toBe(4);
    expect(cover?.path.endsWith("ABC-001-poster.jpg")).toBe(true);

    const videoPath = resolveRegisteredVideoPath(rt, fileId);
    expect(videoPath?.endsWith("ABC-001.mp4")).toBe(true);
    expect(resolveRegisteredVideoPath(rt, 999999)).toBeNull();
    expect(resolveRegisteredVideoPath(rt, "../etc/passwd")).toBeNull();

    await mkdir(resourceDir(rt), { recursive: true });
    const name = "abcdef12.jpg";
    await writeFile(join(resourceDir(rt), name), Buffer.from([1, 2, 3]));
    const resource = await resolveResourceFile(rt, name);
    expect(resource?.contentType).toBe("image/jpeg");
    expect(resource?.size).toBe(3);
    for (const bad of ["../abcdef12.jpg", "ABCDEF12.jpg", "abc.jpg", "abcdef12.svg", "abcdef12.jpg/x", ""]) {
      expect(await resolveResourceFile(rt, bad)).toBeNull();
    }
  });

  test("file-response 规划是纯函数: 200 / 206 / 304 / 416 与 ETag", () => {
    const base = {
      size: 100,
      mtimeMs: 1_700_000_000_000,
      contentType: "video/mp4",
      headers: {} as Record<string, string>,
      allowRanges: true,
    };
    const full = planLanFileResponse(base);
    expect(full.status).toBe(200);
    expect(full.headers["Accept-Ranges"]).toBe("bytes");
    expect(full.headers["Content-Length"]).toBe("100");
    const range = planLanFileResponse({ ...base, headers: { range: "bytes=10-19" } });
    expect(range.status).toBe(206);
    expect(range.range).toEqual({ start: 10, end: 19 });
    expect(range.headers["Content-Range"]).toBe("bytes 10-19/100");
    const none = planLanFileResponse({ ...base, headers: { ifNoneMatch: full.headers["ETag"]! } });
    expect(none.status).toBe(304);
    expect(planLanFileResponse({ ...base, headers: { range: "bytes=200-" } }).status).toBe(416);
  });
});
