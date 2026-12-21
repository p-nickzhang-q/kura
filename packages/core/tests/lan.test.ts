import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  LAN_FILE_CACHE_CONTROL,
  authorizeLanRequest,
  buildLanEtag,
  buildLanUrls,
  classifyLanRoute,
  contentTypeForPath,
  generateLanToken,
  ifRangeMatches,
  isNotModified,
  isPathWithinRoot,
  isValidLanToken,
  lanResourceValidators,
  listLanFacets,
  listLanItems,
  localIPv4Addresses,
  matchesIfNoneMatch,
  parseFileId,
  parseHttpDateSeconds,
  parseLanFilters,
  parseRangeHeader,
  planLanFileResponse,
  resolveRegisteredVideoPath,
} from "../src/lan";
import { loadSettings, maskSettings, saveSettings } from "../src/config";
import { openRuntime } from "../src/runtime";
import { createLibrary } from "../src/db/rows";
import type { Paths } from "../src/paths";

describe("局域网播放 token 鉴权", () => {
  test("密码学随机生成且不重复", () => {
    const a = generateLanToken();
    const b = generateLanToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(24);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test("只有完全一致的 token 通过", () => {
    const token = generateLanToken();
    expect(isValidLanToken(token, token)).toBe(true);
    expect(isValidLanToken(`${token}x`, token)).toBe(false);
    expect(isValidLanToken("", token)).toBe(false);
    expect(isValidLanToken(undefined, token)).toBe(false);
    expect(isValidLanToken(null, token)).toBe(false);
    // 没生成过 token 时任何输入都不放行
    expect(isValidLanToken("anything", "")).toBe(false);
  });

  test("URL 必须带 query token", () => {
    const token = generateLanToken();
    expect(authorizeLanRequest(`http://192.168.1.2:48620/?token=${encodeURIComponent(token)}`, token)).toBe(true);
    expect(authorizeLanRequest("http://192.168.1.2:48620/", token)).toBe(false);
    expect(authorizeLanRequest(`http://192.168.1.2:48620/?token=wrong`, token)).toBe(false);
    expect(authorizeLanRequest("not a url %%", token)).toBe(false);
  });

  test("config 持久化 token, 但脱敏输出不泄漏明文", async () => {
    const root = await mkdtemp(join(tmpdir(), "kura-lan-cfg-"));
    const paths: Paths = { dataDir: root, dbFile: join(root, "kura.db"), logDir: join(root, "logs") };
    try {
      expect(loadSettings(paths).lanPlay).toBe(false);
      expect(loadSettings(paths).lanToken).toBe("");

      const token = generateLanToken();
      saveSettings(paths, { lanPlay: true, lanToken: token });
      const loaded = loadSettings(paths);
      expect(loaded.lanPlay).toBe(true);
      expect(loaded.lanToken).toBe(token);

      // 其它字段的保存不能把 token 冲掉
      saveSettings(paths, { proxy: "127.0.0.1:7890" });
      expect(loadSettings(paths).lanToken).toBe(token);
      expect(loadSettings(paths).lanPlay).toBe(true);

      const masked = maskSettings(loaded);
      expect(masked.lanToken).not.toBe(token);
      expect(masked.lanToken).not.toContain(token.slice(0, 8));
      expect(JSON.stringify(masked)).not.toContain(token);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Range 解析", () => {
  test("没有 Range 或空值返回 full", () => {
    expect(parseRangeHeader(undefined, 1000)).toEqual({ kind: "full" });
    expect(parseRangeHeader("   ", 1000)).toEqual({ kind: "full" });
  });

  test("单区间三种写法", () => {
    expect(parseRangeHeader("bytes=0-99", 1000)).toEqual({ kind: "range", start: 0, end: 99 });
    expect(parseRangeHeader("bytes=100-", 1000)).toEqual({ kind: "range", start: 100, end: 999 });
    expect(parseRangeHeader("bytes=-50", 1000)).toEqual({ kind: "range", start: 950, end: 999 });
    expect(parseRangeHeader("bytes=-5000", 1000)).toEqual({ kind: "range", start: 0, end: 999 });
    expect(parseRangeHeader("bytes=900-5000", 1000)).toEqual({ kind: "range", start: 900, end: 999 });
  });

  test("越界、倒序、多区间、非 bytes 一律 invalid", () => {
    expect(parseRangeHeader("bytes=1000-", 1000)).toEqual({ kind: "invalid" });
    expect(parseRangeHeader("bytes=5-2", 1000)).toEqual({ kind: "invalid" });
    expect(parseRangeHeader("bytes=0-1,4-5", 1000)).toEqual({ kind: "invalid" });
    expect(parseRangeHeader("items=0-1", 1000)).toEqual({ kind: "invalid" });
    expect(parseRangeHeader("bytes=-0", 1000)).toEqual({ kind: "invalid" });
    expect(parseRangeHeader("bytes=0-", 0)).toEqual({ kind: "invalid" });
  });
});

describe("路由与路径白名单", () => {
  test("已知路径映射, 其它 404", () => {
    expect(classifyLanRoute("/")).toEqual({ name: "page" });
    expect(classifyLanRoute("/index.html")).toEqual({ name: "page" });
    expect(classifyLanRoute("/api/items")).toEqual({ name: "api-items" });
    expect(classifyLanRoute("/api/item")).toEqual({ name: "api-item" });
    expect(classifyLanRoute("/api/facets")).toEqual({ name: "api-facets" });
    expect(classifyLanRoute("/image")).toEqual({ name: "image" });
    expect(classifyLanRoute("/video/12")).toEqual({ name: "video", id: 12 });
    expect(classifyLanRoute("/video/abc")).toEqual({ name: "video", id: null });
    expect(classifyLanRoute("/video/0")).toEqual({ name: "video", id: null });
    expect(classifyLanRoute("/video/12/extra")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/video/..%2F..%2Fetc%2Fpasswd")).toEqual({ name: "video", id: null });
    expect(classifyLanRoute("/etc/passwd")).toEqual({ name: "not-found" });
    expect(parseFileId("7")).toBe(7);
    expect(parseFileId("-1")).toBeNull();
    expect(parseFileId("1.5")).toBeNull();
  });

  test("路径包含判断拦住目录穿越", () => {
    expect(isPathWithinRoot("/movies", "/movies/a/b.mp4")).toBe(true);
    expect(isPathWithinRoot("/movies", "/movies")).toBe(true);
    expect(isPathWithinRoot("/movies", "/movies2/a.mp4")).toBe(false);
    expect(isPathWithinRoot("/movies", "/movies/../etc/passwd")).toBe(false);
    expect(isPathWithinRoot("/movies", "/etc/passwd")).toBe(false);
    expect(isPathWithinRoot("/movies", "/movies/a\0.mp4")).toBe(false);
  });

  test("按文件 id 只解析库里登记的、且在库根内的条目文件", async () => {
    const root = await mkdtemp(join(tmpdir(), "kura-lan-db-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    try {
      const library = createLibrary(rt.db, { name: "片库", root: join(root, "movies"), domain: "av" });
      const inside = join(root, "movies", "ABC-123", "ABC-123.mp4");
      rt.db.run("insert into items (number, content_type) values (?, 'censored')", ["ABC-123"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [inside, library.id, "ABC-123", 1024, 1],
      );
      const goodId = rt.db.get<{ id: number }>("select rowid as id from media_files where path = ?", [inside])!.id;
      expect(resolveRegisteredVideoPath(rt, goodId)).toBe(resolve(inside));
      expect(resolveRegisteredVideoPath(rt, String(goodId))).toBe(resolve(inside));

      // 未绑定条目的文件不能播放
      const unbound = join(root, "movies", "raw.mp4");
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [unbound, library.id, null, 10, 1],
      );
      const unboundId = rt.db.get<{ id: number }>("select rowid as id from media_files where path = ?", [unbound])!.id;
      expect(resolveRegisteredVideoPath(rt, unboundId)).toBeNull();

      // 即使 DB 行被写脏, 库根之外的路径也拒绝
      const outside = join(root, "secret.mp4");
      rt.db.run("insert into items (number, content_type) values (?, 'censored')", ["ABC-999"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [outside, library.id, "ABC-999", 10, 1],
      );
      const outsideId = rt.db.get<{ id: number }>("select rowid as id from media_files where path = ?", [outside])!.id;
      expect(resolveRegisteredVideoPath(rt, outsideId)).toBeNull();

      const traversal = `${join(root, "movies")}/../secret.mp4`;
      rt.db.run("insert into items (number, content_type) values (?, 'censored')", ["ABC-998"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [traversal, library.id, "ABC-998", 10, 1],
      );
      const traversalId = rt.db.get<{ id: number }>("select rowid as id from media_files where path = ?", [traversal])!.id;
      expect(resolveRegisteredVideoPath(rt, traversalId)).toBeNull();

      expect(resolveRegisteredVideoPath(rt, "abc")).toBeNull();
      expect(resolveRegisteredVideoPath(rt, 99999)).toBeNull();
    } finally {
      rt.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("手机页筛选参数与只读查询", () => {
  test("解析单值/状态/多值/开关; 非法值忽略", () => {
    const params = new URLSearchParams();
    params.set("q", "  ABC  ");
    params.set("type", "censored");
    params.set("state", "unscraped");
    params.set("studio", "S1");
    params.set("label", "L1");
    params.set("series", "SER");
    params.set("director", "DirA");
    params.append("tags", "tag1");
    params.append("tags", "tag2");
    params.append("tags", "tag1");
    params.append("tags", "  ");
    params.append("actors", "Alice");
    params.append("actors", "Bob");
    params.set("favorite", "1");
    params.set("cracked", "true");
    params.set("missing", "poster");
    expect(parseLanFilters(params)).toEqual({
      q: "ABC",
      type: "censored",
      state: "unscraped",
      studio: "S1",
      label: "L1",
      series: "SER",
      director: "DirA",
      tags: ["tag1", "tag2"],
      actors: ["Alice", "Bob"],
      favorite: true,
      cracked: true,
      missing: "poster",
    });

    const bad = new URLSearchParams("type=evil&state=failed&missing=cover&favorite=0&cracked=no&limit=abc&foo=bar");
    expect(parseLanFilters(bad)).toEqual({});

    // 缺省与重复参数里的空值不产生条件
    expect(parseLanFilters(new URLSearchParams("q=&type=&tags=&actors="))).toEqual({});
    // 多值只认重复 query 参数, 不做逗号拆分 (标签/演员名里可能有逗号)
    expect(parseLanFilters(new URLSearchParams("tags=a,b")).tags).toEqual(["a,b"]);
  });

  test("多值最多 30 个, 每个值截断到 200 字符", () => {
    const params = new URLSearchParams();
    for (let i = 0; i < 40; i++) params.append("tags", `tag-${i}`);
    params.append("actors", "x".repeat(250));
    const parsed = parseLanFilters(params);
    expect(parsed.tags?.length).toBe(30);
    expect(parsed.tags?.[0]).toBe("tag-0");
    expect(parsed.tags?.[29]).toBe("tag-29");
    expect(parsed.actors).toEqual(["x".repeat(200)]);
    expect(parseLanFilters(new URLSearchParams("q=" + "q".repeat(250))).q).toBe("q".repeat(200));
  });

  test("facets 端点同样要求 token, 结构来自 itemFacets 且 limit 有上限", () => {
    const token = generateLanToken();
    expect(authorizeLanRequest(`/api/facets?token=${encodeURIComponent(token)}`, token)).toBe(true);
    expect(authorizeLanRequest("/api/facets", token)).toBe(false);
    expect(authorizeLanRequest("/api/facets?token=wrong", token)).toBe(false);

    const rt = {
      db: {
        all: () => [],
        get: () => ({ c: 0 }),
      },
      paths: { dataDir: "", dbFile: "", logDir: "" },
      dbInfo: { runtime: "node" },
      schemaVersion: 19,
      settings: {},
      close: () => {},
    } as never;
    const facets = listLanFacets(rt, new URLSearchParams("limit=2"));
    expect(facets.limit).toBe(2);
    expect(Object.keys(facets)).toEqual(expect.arrayContaining([
      "type",
      "tags",
      "actors",
      "studios",
      "labels",
      "series",
      "directors",
      "unscraped",
      "scraped",
      "exhausted",
      "favorites",
      "missingPoster",
      "cracked",
    ]));
    expect(listLanFacets(rt, new URLSearchParams("limit=9999")).limit).toBe(200);
    expect(listLanFacets(rt, new URLSearchParams("limit=bad")).limit).toBe(80);
  });

  test("筛选后的列表与 total 复用 core 口径 (标签 AND / 演员 OR / 单值 / 收藏 / 状态)", async () => {
    const root = await mkdtemp(join(tmpdir(), "kura-lan-filter-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    try {
      rt.db.run(
        `insert into items (number, content_type, title, studio, label, series, directors, actors, tags, favorited_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["ABC-001", "censored", "片一", "S1", "L1", "SER", JSON.stringify(["DirA"]), JSON.stringify(["Alice"]), JSON.stringify(["tag1", "tag2"]), 100],
      );
      rt.db.run(
        `insert into items (number, content_type, title, studio, label, series, directors, actors, tags)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["ABC-002", "uncensored", "片二", "S2", "L1", null, JSON.stringify(["DirB"]), JSON.stringify(["Bob"]), JSON.stringify(["tag1"])],
      );
      rt.db.run("insert into actors (name, normalized) values (?, ?)", ["Alice", "alice"]);
      const aliceId = rt.db.get<{ id: number }>("select id from actors where normalized = ?", ["alice"])!.id;
      rt.db.run("insert into actors (name, normalized) values (?, ?)", ["Bob", "bob"]);
      const bobId = rt.db.get<{ id: number }>("select id from actors where normalized = ?", ["bob"])!.id;
      rt.db.run("insert into item_actors (number, actor_id, position) values (?, ?, 0)", ["ABC-001", aliceId]);
      rt.db.run("insert into item_actors (number, actor_id, position) values (?, ?, 0)", ["ABC-002", bobId]);

      const query = (qs: string) => listLanItems(rt, new URLSearchParams(qs));
      const byType = query("type=uncensored");
      expect(byType.total).toBe(1);
      expect(byType.items.map((item) => item.key)).toEqual(["ABC-002"]);

      const byStudio = query("studio=S1");
      expect(byStudio.total).toBe(1);
      expect(byStudio.items[0]!.key).toBe("ABC-001");

      const byLabel = query("label=L1");
      expect(byLabel.total).toBe(2);

      const bySeries = query("series=SER");
      expect(bySeries.total).toBe(1);

      const byDirector = query("director=DirA");
      expect(byDirector.total).toBe(1);
      expect(byDirector.items[0]!.key).toBe("ABC-001");

      const tagsAnd = query("tags=tag1&tags=tag2");
      expect(tagsAnd.total).toBe(1);
      expect(tagsAnd.items[0]!.key).toBe("ABC-001");

      const actorsOr = query("actors=Alice&actors=Bob");
      expect(actorsOr.total).toBe(2);

      const favorite = query("favorite=1");
      expect(favorite.total).toBe(1);
      expect(favorite.items[0]!.key).toBe("ABC-001");

      const qSearch = query("q=" + encodeURIComponent("片二"));
      expect(qSearch.total).toBe(1);
      expect(qSearch.items[0]!.key).toBe("ABC-002");

      const paged = query("limit=1&offset=1");
      expect(paged.total).toBe(2);
      expect(paged.items.length).toBe(1);

      // 未刮削状态: 无标题的 ugc/普通条目走同一条 state 筛选口径
      rt.db.run("insert into items (number, content_type) values (?, ?)", ["ABC-003", "censored"]);
      const unscraped = query("state=unscraped");
      expect(unscraped.total).toBe(1);
      expect(unscraped.items[0]!.key).toBe("ABC-003");
      const scraped = query("state=scraped");
      expect(scraped.total).toBe(2);
    } finally {
      rt.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("局域网地址与内容类型", () => {
  test("列出所有非 internal IPv4; 没有时回退 127.0.0.1 并标记未连局域网", () => {
    const interfaces = {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth0: [
        { address: "192.168.1.20", family: "IPv4", internal: false },
        { address: "fe80::1", family: "IPv6", internal: false },
      ],
      wifi0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    } as unknown as ReturnType<typeof import("node:os").networkInterfaces>;
    expect(localIPv4Addresses(interfaces)).toEqual(["192.168.1.20"]);

    const empty = localIPv4Addresses({} as ReturnType<typeof import("node:os").networkInterfaces>);
    expect(empty).toEqual([]);
    const urls = buildLanUrls(48620, "a b+c", empty);
    expect(urls.hasLanAddress).toBe(false);
    expect(urls.urls).toEqual(["http://127.0.0.1:48620/?token=a%20b%2Bc"]);

    const lan = buildLanUrls(48620, "tok", ["192.168.1.20", "10.0.0.5"]);
    expect(lan.hasLanAddress).toBe(true);
    expect(lan.urls).toEqual([
      "http://192.168.1.20:48620/?token=tok",
      "http://10.0.0.5:48620/?token=tok",
    ]);
  });

  test("视频与图片扩展名给出正确 Content-Type", () => {
    expect(contentTypeForPath("/a/b.MP4")).toBe("video/mp4");
    expect(contentTypeForPath("/a/b.mkv")).toBe("video/x-matroska");
    expect(contentTypeForPath("/a/b.jpg")).toBe("image/jpeg");
    expect(contentTypeForPath("/a/b.unknown")).toBe("application/octet-stream");
  });
});

describe("文件缓存与条件请求", () => {
  const mtimeMs = Date.UTC(2026, 0, 2, 3, 4, 5) + 678;
  const size = 4096;
  const validators = lanResourceValidators(size, mtimeMs);
  const lastModified = new Date(mtimeMs).toUTCString();

  test("ETag 由 size 与 mtime 十六进制组成, Last-Modified 是 HTTP-date", () => {
    expect(buildLanEtag(4096, 0x1a2b3c)).toBe('"1000-1a2b3c"');
    expect(validators.etag).toBe(`"${size.toString(16)}-${mtimeMs.toString(16)}"`);
    expect(validators.etag.startsWith('"')).toBe(true);
    expect(validators.etag.startsWith("W/")).toBe(false);
    expect(validators.lastModified).toBe(lastModified);
    expect(validators.lastModified).toMatch(/GMT$/);
    // 大小或 mtime 任一变化都会换 ETag
    expect(buildLanEtag(size + 1, mtimeMs)).not.toBe(validators.etag);
    expect(buildLanEtag(size, mtimeMs + 1)).not.toBe(validators.etag);
  });

  test("If-None-Match 支持弱比较、逗号列表与 *", () => {
    expect(matchesIfNoneMatch(validators.etag, validators.etag)).toBe(true);
    expect(matchesIfNoneMatch(`W/${validators.etag}`, validators.etag)).toBe(true);
    expect(matchesIfNoneMatch(`"other", ${validators.etag}`, validators.etag)).toBe(true);
    expect(matchesIfNoneMatch(`"a,b", ${validators.etag}`, validators.etag)).toBe(true);
    expect(matchesIfNoneMatch("*", validators.etag)).toBe(true);
    expect(matchesIfNoneMatch('"other"', validators.etag)).toBe(false);
    expect(matchesIfNoneMatch("", validators.etag)).toBe(false);
    expect(matchesIfNoneMatch(undefined, validators.etag)).toBe(false);
  });

  test("If-Modified-Since 按秒级比较; 有 If-None-Match 时不看它", () => {
    expect(parseHttpDateSeconds(lastModified)).toBe(Math.floor(mtimeMs / 1000));
    expect(parseHttpDateSeconds("not a date")).toBeNull();

    // mtime 带毫秒 .678, 与去掉毫秒的 Last-Modified 比较仍算未修改
    expect(isNotModified(validators, { ifModifiedSince: lastModified })).toBe(true);
    expect(isNotModified(validators, { ifModifiedSince: new Date(mtimeMs - 1000).toUTCString() })).toBe(false);
    expect(isNotModified(validators, { ifModifiedSince: new Date(mtimeMs + 60_000).toUTCString() })).toBe(true);
    expect(isNotModified(validators, { ifModifiedSince: "garbage" })).toBe(false);

    // If-None-Match 优先: 不匹配时即使 IMS 命中也不是 304
    expect(isNotModified(validators, { ifNoneMatch: '"other"', ifModifiedSince: lastModified })).toBe(false);
    // 匹配时即使 IMS 很旧也是 304
    expect(isNotModified(validators, { ifNoneMatch: validators.etag, ifModifiedSince: new Date(0).toUTCString() })).toBe(true);
  });

  test("If-Range 用强比较: ETag 精确匹配或日期秒级相等", () => {
    expect(ifRangeMatches(validators, validators.etag)).toBe(true);
    expect(ifRangeMatches(validators, `W/${validators.etag}`)).toBe(false);
    expect(ifRangeMatches(validators, '"stale"')).toBe(false);
    expect(ifRangeMatches(validators, lastModified)).toBe(true);
    expect(ifRangeMatches(validators, new Date(mtimeMs - 1000).toUTCString())).toBe(false);
    expect(ifRangeMatches(validators, "garbage")).toBe(false);
    expect(ifRangeMatches(validators, undefined)).toBe(false);
  });

  test("plan: 200/206/304/416 与响应头", () => {
    const base = { size, mtimeMs, contentType: "video/mp4", allowRanges: true };
    const full = planLanFileResponse({ ...base, headers: {} });
    expect(full.status).toBe(200);
    expect(full.range).toBeUndefined();
    expect(full.headers["ETag"]).toBe(validators.etag);
    expect(full.headers["Last-Modified"]).toBe(lastModified);
    expect(full.headers["Cache-Control"]).toBe(LAN_FILE_CACHE_CONTROL);
    expect(full.headers["Cache-Control"]).toBe("private, max-age=3600");
    expect(full.headers["Cache-Control"]).not.toContain("no-store");
    expect(full.headers["Accept-Ranges"]).toBe("bytes");
    expect(full.headers["Content-Type"]).toBe("video/mp4");
    expect(full.headers["Content-Length"]).toBe(String(size));

    const range = planLanFileResponse({ ...base, headers: { range: "bytes=0-99" } });
    expect(range.status).toBe(206);
    expect(range.range).toEqual({ start: 0, end: 99 });
    expect(range.headers["Content-Range"]).toBe(`bytes 0-99/${size}`);
    expect(range.headers["Content-Length"]).toBe("100");
    expect(range.headers["ETag"]).toBe(validators.etag);

    const suffix = planLanFileResponse({ ...base, headers: { range: "bytes=-50" } });
    expect(suffix.status).toBe(206);
    expect(suffix.range).toEqual({ start: size - 50, end: size - 1 });

    const badRange = planLanFileResponse({ ...base, headers: { range: "bytes=5000-6000" } });
    expect(badRange.status).toBe(416);
    expect(badRange.headers["Content-Range"]).toBe(`bytes */${size}`);
    expect(badRange.headers["Content-Length"]).toBe("0");
    expect(badRange.headers["ETag"]).toBe(validators.etag);
  });

  test("plan: 304 优先于 Range, 304 不带实体头/body 长度", () => {
    const byEtag = planLanFileResponse({
      size,
      mtimeMs,
      contentType: "video/mp4",
      allowRanges: true,
      headers: { ifNoneMatch: validators.etag, range: "bytes=0-99" },
    });
    expect(byEtag.status).toBe(304);
    expect(byEtag.headers["ETag"]).toBe(validators.etag);
    expect(byEtag.headers["Last-Modified"]).toBe(lastModified);
    expect(byEtag.headers["Cache-Control"]).toBe(LAN_FILE_CACHE_CONTROL);
    expect(byEtag.headers["Content-Type"]).toBeUndefined();
    expect(byEtag.headers["Content-Length"]).toBeUndefined();
    expect(byEtag.range).toBeUndefined();

    const byDate = planLanFileResponse({
      size,
      mtimeMs,
      contentType: "image/jpeg",
      allowRanges: false,
      headers: { ifModifiedSince: lastModified },
    });
    expect(byDate.status).toBe(304);

    const notModifiedMiss = planLanFileResponse({
      size,
      mtimeMs,
      contentType: "video/mp4",
      allowRanges: true,
      headers: { ifNoneMatch: '"other"', range: "bytes=0-99" },
    });
    expect(notModifiedMiss.status).toBe(206);
  });

  test("plan: If-Range 匹配给 206, 不匹配忽略 Range 给完整 200", () => {
    const base = { size, mtimeMs, contentType: "video/mp4", allowRanges: true };
    const fresh = planLanFileResponse({
      ...base,
      headers: { range: "bytes=100-199", ifRange: validators.etag },
    });
    expect(fresh.status).toBe(206);
    expect(fresh.range).toEqual({ start: 100, end: 199 });

    const byDate = planLanFileResponse({
      ...base,
      headers: { range: "bytes=100-199", ifRange: lastModified },
    });
    expect(byDate.status).toBe(206);

    const stale = planLanFileResponse({
      ...base,
      headers: { range: "bytes=100-199", ifRange: '"stale"' },
    });
    expect(stale.status).toBe(200);
    expect(stale.range).toBeUndefined();
    expect(stale.headers["Content-Range"]).toBeUndefined();
    expect(stale.headers["Content-Length"]).toBe(String(size));

    // If-Range 不匹配时连非法 Range 也一并忽略, 回退完整 200
    const staleBadRange = planLanFileResponse({
      ...base,
      headers: { range: "bytes=9999-", ifRange: '"stale"' },
    });
    expect(staleBadRange.status).toBe(200);

    // 弱 If-Range 不匹配强 ETag
    const weak = planLanFileResponse({
      ...base,
      headers: { range: "bytes=0-9", ifRange: `W/${validators.etag}` },
    });
    expect(weak.status).toBe(200);
  });

  test("plan: 图片保留 Accept-Ranges: none, 忽略 Range 但支持条件缓存", () => {
    const image = planLanFileResponse({
      size: 1234,
      mtimeMs,
      contentType: "image/jpeg",
      allowRanges: false,
      headers: { range: "bytes=0-99" },
    });
    expect(image.status).toBe(200);
    expect(image.headers["Accept-Ranges"]).toBe("none");
    expect(image.headers["Content-Length"]).toBe("1234");
    expect(image.headers["Cache-Control"]).toBe("private, max-age=3600");
    expect(image.headers["ETag"]).toBe(buildLanEtag(1234, mtimeMs));
  });
});
