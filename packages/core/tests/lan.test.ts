import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  HLS_IDLE_CLEANUP_MS,
  HLS_PLAYLIST_PREFETCH_SEGMENTS,
  HLS_PREFETCH_AHEAD,
  HLS_PREFETCH_CONCURRENCY,
  HLS_SEGMENT_CACHE_MAX_ENTRIES,
  HLS_SEGMENT_SEC,
  HLS_TS_BASE_OFFSET_SEC,
  LAN_CONTROLS_AUTOHIDE_MS,
  LAN_FILE_CACHE_CONTROL,
  LAN_HUD_FADE_MS,
  LAN_HLS_PLAYLIST_HEADERS,
  LAN_HLS_SEGMENT_HEADERS,
  LAN_SCRUB_DRAG_THRESHOLD_PX,
  LAN_SCRUB_SEEK_SPAN_SEC,
  LAN_TAP_TOGGLE_DELAY_MS,
  LAN_TRANSCODE_HEADERS,
  LAN_UNTYPED_FILTER,
  LAN_UNTYPED_LABEL,
  MAX_CONCURRENT_HLS_SEGMENTS,
  authorizeLanRequest,
  buildCopyArgs,
  buildCopyCodecs,
  buildFilePlaybackMeta,
  buildPlaybackOutputInfo,
  buildHlsPlaylist,
  buildHlsSegmentArgs,
  buildLanEtag,
  buildLanUrls,
  buildTranscodeArgs,
  clampPlaybackTarget,
  clampTranscodeStart,
  classifyDirectPlay,
  classifyDragAxis,
  classifyLanRoute,
  computeScrubTarget,
  configureHlsIdleCleanup,
  contentTypeForPath,
  degradeBufferAhead,
  planQuotaEviction,
  generateLanToken,
  hlsPrefetchWindow,
  hlsSchedulerSnapshot,
  hlsSegmentCount,
  hlsSegmentTsOffset,
  ifRangeMatches,
  isNotModified,
  isPathWithinRoot,
  isValidLanToken,
  lanResourceValidators,
  listLanFacets,
  listLanItems,
  localIPv4Addresses,
  matchesIfNoneMatch,
  parseFfprobeJson,
  parseFileId,
  parseHlsSegmentIndex,
  parseHttpDateSeconds,
  parseKeyframePtsCsv,
  parseLanFilters,
  parseLanSessionId,
  parseLanStreamMode,
  parseLanPlaybackPayload,
  parseRangeHeader,
  pickHlsJobKind,
  pickKeyframe,
  planHlsPrefetch,
  planLanFileResponse,
  selectHlsPreemptVictim,
  formatStreamOffset,
  renderLanPlayerPage,
  resolveRegisteredVideoPath,
  relativeSeekInBuffered,
  SEEK_COALESCE_MS,
  SEEK_STEP_SEC,
  accumulateSeekTarget,
  isForwardTargetBuffered,
  pickHlsStartSegmentIndex,
  normalizeKeyframePts,
  resetLanHardwareEncoderCache,
  resetLanTranscodeCache,
  siblingProbeBinary,
  startLanServer,
  transcodeCapabilities,
  TRANSCODE_BUFFER_AHEAD_SEC,
  TRANSCODE_KEEP_BACK_SEC,
  TRANSCODE_MIN_BUFFER_AHEAD_SEC,
  type MediaProbeInfo,
} from "../src/lan";
import {
  DEFAULT_HARDWARE_PROBE_TIMEOUT_MS,
  HARDWARE_ENCODERS,
  HARDWARE_PROBE_DURATION_SEC,
  HARDWARE_PROBE_HEIGHT,
  HARDWARE_PROBE_MAX_SPEED_RATIO,
  HARDWARE_PROBE_SOURCE,
  HARDWARE_PROBE_WIDTH,
  buildHardwareProbeArgs,
  buildSoftwareBaselineProbeArgs,
  cachedHardwareEncoder,
  classifyHardwareProbeOutcome,
  computeHardwareCandidateTimeoutMs,
  hardwareVideoEncodeArgs,
  isHardwareProbeQualified,
  isHardwareProbeSettled,
  isValidHardwareProbeOutput,
  markHardwareEncoderFailed,
  resetHardwareEncoderProbe,
  runHardwareProbePlan,
  selectQualifiedHardwareEncoder,
  startHardwareEncoderProbe,
} from "../src/hardware-encode";
import {
  LAN_APPLE_TOUCH_ICON_PATH,
  LAN_ICON_192_PATH,
  LAN_ICON_512_PATH,
  LAN_ICON_MASKABLE_512_PATH,
  LAN_MANIFEST_CACHE_CONTROL,
  LAN_MANIFEST_CONTENT_TYPE,
  LAN_PWA_APPLE_TOUCH_ICON,
  LAN_PWA_ICON_192,
  LAN_PWA_ICON_512,
  LAN_PWA_ICON_CACHE_CONTROL,
  LAN_PWA_ICON_MASKABLE_512,
  LAN_SW_CACHE_CONTROL,
  LAN_SW_JS,
  LAN_SW_PATH,
  buildLanManifest,
  findLanPublicAsset,
  lanManifestHref,
  type LanPwaIcon,
  type LanWebManifest,
} from "../src/lan-pwa";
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
    expect(classifyLanRoute("/api/libraries")).toEqual({ name: "api-libraries" });
    expect(classifyLanRoute("/api/item")).toEqual({ name: "api-item" });
    expect(classifyLanRoute("/api/facets")).toEqual({ name: "api-facets" });
    expect(classifyLanRoute("/api/capabilities")).toEqual({ name: "api-capabilities" });
    expect(classifyLanRoute("/playback")).toEqual({ name: "playback" });
    expect(classifyLanRoute("/playback/extra")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/image")).toEqual({ name: "image" });
    expect(classifyLanRoute("/video/12")).toEqual({ name: "video", id: 12 });
    expect(classifyLanRoute("/video/abc")).toEqual({ name: "video", id: null });
    expect(classifyLanRoute("/video/0")).toEqual({ name: "video", id: null });
    expect(classifyLanRoute("/video/12/extra")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/video/..%2F..%2Fetc%2Fpasswd")).toEqual({ name: "video", id: null });
    expect(classifyLanRoute("/transcode/12")).toEqual({ name: "transcode", id: 12 });
    expect(classifyLanRoute("/transcode/abc")).toEqual({ name: "transcode", id: null });
    expect(classifyLanRoute("/transcode/12/extra")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/transcode/..%2F..%2Fetc%2Fpasswd")).toEqual({ name: "transcode", id: null });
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

  test("libraryId: 只解析正整数, 非法/<=0 忽略, 与 q 互不混淆", () => {
    expect(parseLanFilters(new URLSearchParams("libraryId=3"))).toEqual({ libraryId: 3 });
    expect(parseLanFilters(new URLSearchParams("libraryId=03"))).toEqual({ libraryId: 3 });
    expect(parseLanFilters(new URLSearchParams("q=ABC&libraryId=3&type=censored"))).toEqual({
      q: "ABC",
      libraryId: 3,
      type: "censored",
    });
    for (const bad of ["0", "-1", "abc", "1.5", "1e2", "", " ", "3x", "999999999999999999999999"]) {
      expect(parseLanFilters(new URLSearchParams(`libraryId=${encodeURIComponent(bad)}`))).toEqual({});
    }
    // q 里出现 libraryId=3 只是普通搜索词
    const qOnly = parseLanFilters(new URLSearchParams("q=libraryId%3D3"));
    expect(qOnly).toEqual({ q: "libraryId=3" });
    expect(qOnly.libraryId).toBeUndefined();
  });

  test("按 libraryId 过滤: 两库各自返回本库条目, 多库条目各库都出现, 非法值忽略", async () => {
    const root = await mkdtemp(join(tmpdir(), "kura-lan-library-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    try {
      const libA = createLibrary(rt.db, { name: "库1", root: join(root, "lib-a"), domain: "av" });
      const libB = createLibrary(rt.db, { name: "库2", root: join(root, "lib-b"), domain: "av" });
      for (const [number, title] of [
        ["AAA-001", "仅库1"],
        ["BBB-001", "仅库2"],
        ["MMM-001", "双库"],
      ] as const) {
        rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, title]);
      }
      const addFile = (libraryId: number, number: string, path: string) => {
        rt.db.run(
          "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
          [path, libraryId, number, 1024, 1],
        );
      };
      addFile(libA.id, "AAA-001", join(root, "lib-a", "AAA-001", "AAA-001.mp4"));
      addFile(libB.id, "BBB-001", join(root, "lib-b", "BBB-001", "BBB-001.mp4"));
      addFile(libA.id, "MMM-001", join(root, "lib-a", "MMM-001", "MMM-001.mp4"));
      addFile(libB.id, "MMM-001", join(root, "lib-b", "MMM-001", "MMM-001.mp4"));

      const query = (qs: string) => listLanItems(rt, new URLSearchParams(qs));
      const all = query("");
      expect(all.total).toBe(3);
      expect(all.filters).toEqual({});

      const inA = query(`libraryId=${libA.id}`);
      expect(inA.filters).toEqual({ libraryId: libA.id });
      expect(inA.total).toBe(2);
      expect(inA.items.map((item) => item.key).sort()).toEqual(["AAA-001", "MMM-001"]);

      const inB = query(`libraryId=${libB.id}`);
      expect(inB.total).toBe(2);
      expect(inB.items.map((item) => item.key).sort()).toEqual(["BBB-001", "MMM-001"]);

      // 组合筛选与分页仍按库生效
      const combo = query(`libraryId=${libA.id}&q=${encodeURIComponent("双库")}`);
      expect(combo.total).toBe(1);
      expect(combo.items[0]!.key).toBe("MMM-001");
      const paged = query(`libraryId=${libA.id}&limit=1&offset=1`);
      expect(paged.total).toBe(2);
      expect(paged.items.length).toBe(1);

      // 非法 libraryId 忽略 => 退回全部库
      for (const bad of ["abc", "0", "-5", "1.5", ""]) {
        const unfiltered = query(`libraryId=${encodeURIComponent(bad)}`);
        expect(unfiltered.filters).toEqual({});
        expect(unfiltered.total).toBe(3);
      }
      // 不存在的库 => 空结果, total 一致
      const missing = query("libraryId=99999");
      expect(missing.total).toBe(0);
      expect(missing.items).toEqual([]);
    } finally {
      rt.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("/api/libraries: 鉴权/方法/最小字段/顺序, 不暴露 root", async () => {
    const token = generateLanToken();
    const root = await mkdtemp(join(tmpdir(), "kura-lan-libraries-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    const info = await startLanServer(rt, { token, port: 48634, portAttempts: 1, host: "127.0.0.1" });
    try {
      const secretA = join(root, "SECRET-ROOT-A");
      const secretB = join(root, "SECRET-ROOT-B");
      const libA = createLibrary(rt.db, { name: "库 A", root: secretA, domain: "av" });
      const libB = createLibrary(rt.db, { name: "库 B", root: secretB, domain: "video" });
      // 按现有 listLibraries 顺序: sort_order 优先 (库 B=1 在 库 A=2 前)
      rt.db.run("update libraries set sort_order = 2 where id = ?", [libA.id]);
      rt.db.run("update libraries set sort_order = 1 where id = ?", [libB.id]);
      const base = `http://127.0.0.1:${info.port}`;
      const query = `token=${encodeURIComponent(token)}`;

      // 无/错 token 404, 不泄露路由存在
      expect((await fetch(`${base}/api/libraries`)).status).toBe(404);
      expect((await fetch(`${base}/api/libraries?token=wrong`)).status).toBe(404);

      const res = await fetch(`${base}/api/libraries?${query}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = (await res.json()) as Array<Record<string, unknown>>;
      expect(body).toEqual([
        { id: libB.id, name: "库 B", domain: "video", sortOrder: 1 },
        { id: libA.id, name: "库 A", domain: "av", sortOrder: 2 },
      ]);
      const raw = JSON.stringify(body);
      expect(raw).not.toContain("SECRET-ROOT");
      expect(raw).not.toContain("root");
      for (const entry of body) expect(entry).not.toHaveProperty("root");

      const head = await fetch(`${base}/api/libraries?${query}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(Number(head.headers.get("content-length"))).toBeGreaterThan(0);
      expect((await head.arrayBuffer()).byteLength).toBe(0);

      const post = await fetch(`${base}/api/libraries?${query}`, { method: "POST" });
      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET, HEAD");
      expect((await fetch(`${base}/api/libraries?${query}`, { method: "PUT" })).status).toBe(405);
    } finally {
      await info.close();
      rt.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("type=__untyped__ 转成 untyped 哨兵, 不设 type; 非法 type 仍忽略", () => {
    expect(LAN_UNTYPED_FILTER).toBe("__untyped__");
    expect(LAN_UNTYPED_LABEL).toBe("影视");
    const parsed = parseLanFilters(new URLSearchParams("type=__untyped__"));
    expect(parsed).toEqual({ untyped: true });
    expect(parsed.type).toBeUndefined();
    expect(parseLanFilters(new URLSearchParams("type=__untyped__&favorite=1"))).toEqual({ untyped: true, favorite: true });
    expect(parseLanFilters(new URLSearchParams("type=evil"))).toEqual({});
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

  test("远程播放页含媒体库筛选控件、libraryId 参数与 /api/libraries 调用", () => {
    const html = renderLanPlayerPage("tok");
    expect(html).toContain('id="library-bar"');
    expect(html).toContain('id="library-filter"');
    expect(html).toContain('aria-label="媒体库"');
    expect(html).toContain("全部库");
    expect(html).toContain("/api/libraries");
    expect(html).toContain("function loadLibraries()");
    expect(html).toContain('add("libraryId", state.libraryId);');
    expect(html).toContain("libraryId: \"\"");
    expect(html).toContain("function applyLibraryFilter(value)");
    expect(html).toContain("renderEmpty(Boolean(state.q) || activeFiltersCount() > 0 || Boolean(state.libraryId))");
    expect(html).toContain("切回全部库");
    expect(html).toContain('librarySelect.addEventListener("change"');
    expect(html).toContain('label: "媒体库: " + libraryNameFor(state.libraryId)');
    // 排序组: 与桌面端字段同口径, 拼进 buildItemsPath, 记住当前排序
    expect(html).toContain('id="f-sort"');
    expect(html).toContain('add("sort", state.sort);');
    expect(html).toContain("function cycleSort(current, field)");
    expect(html).toContain('state.draftSort = state.sort;');
    // 页面里不引入外网资源
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    // 服务端 /lan 同一份页面也有该控件
    const serverHtml = renderLanPlayerPage("tok", "server");
    expect(serverHtml).toContain('id="library-filter"');
    expect(serverHtml).toContain("/api/libraries");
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
      schemaVersion: 20,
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
    expect(listLanFacets(rt, new URLSearchParams("limit=bad")).limit).toBe(200);
    expect(listLanFacets(rt, new URLSearchParams("limit=80")).limit).toBe(80);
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

  test("type=__untyped__ 只返回空 content_type 的影视条目, total 一致且 facets 保留空值", async () => {
    const root = await mkdtemp(join(tmpdir(), "kura-lan-untyped-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    try {
      rt.db.run(
        "insert into items (number, content_type, title, domain) values (?, ?, ?, ?)",
        ["TMDB-001", "", "电影一", "movie"],
      );
      rt.db.run(
        "insert into items (number, content_type, title, domain) values (?, ?, ?, ?)",
        ["TMDB-002", "", "剧集一", "tv"],
      );
      rt.db.run("insert into items (number, content_type, title, domain) values (?, ?, ?, ?)", [
        "ABC-001",
        "censored",
        "番号一",
        "av",
      ]);

      const query = (qs: string) => listLanItems(rt, new URLSearchParams(qs));
      const untyped = query("type=__untyped__");
      expect(untyped.filters).toEqual({ untyped: true });
      expect(untyped.total).toBe(2);
      expect(untyped.items.map((item) => item.key).sort()).toEqual(["TMDB-001", "TMDB-002"]);

      // 和其它筛选组合时仍然按同一口径
      const withQ = query("type=__untyped__&q=" + encodeURIComponent("剧集"));
      expect(withQ.total).toBe(1);
      expect(withQ.items[0]!.key).toBe("TMDB-002");

      // facets 不把空 content_type 改名 (页面负责映射成「影视」)
      const facets = listLanFacets(rt);
      expect(facets.type).toEqual(expect.arrayContaining([{ value: "", count: 2 }]));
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

describe("按需转码: 直连判定与 ffprobe 解析", () => {
  const h264Aac: MediaProbeInfo = {
    durationSec: 600,
    videoCodec: "h264",
    pixFmt: "yuv420p",
    width: 1920,
    height: 1080,
    audioCodec: "aac",
    profile: "High",
    level: 40,
    audioProfile: "LC",
  };

  test("mp4/m4v + h264 8-bit + aac/mp3/无音频 才直连", () => {
    expect(classifyDirectPlay(h264Aac, "/movies/ABC-123/ABC-123.mp4")).toBe(true);
    expect(classifyDirectPlay(h264Aac, "/movies/ABC-123/ABC-123.M4V")).toBe(true);
    expect(classifyDirectPlay(h264Aac, "/movies/ABC-123/ABC-123.MP4")).toBe(true);
    expect(classifyDirectPlay({ ...h264Aac, pixFmt: "yuvj420p" }, "a.mp4")).toBe(true);
    expect(classifyDirectPlay({ ...h264Aac, audioCodec: "mp3" }, "a.mp4")).toBe(true);
    expect(classifyDirectPlay({ ...h264Aac, audioCodec: null }, "a.mp4")).toBe(true);
  });

  test("hevc / 10-bit / 非 aac 音频 / 非 mp4 容器 一律不直连", () => {
    // SNOS-503.mp4 这类: hev1 + yuv420p10le
    const hevc10 = { ...h264Aac, videoCodec: "hevc", pixFmt: "yuv420p10le" };
    expect(classifyDirectPlay(hevc10, "SNOS-503.mp4")).toBe(false);
    expect(classifyDirectPlay({ ...h264Aac, pixFmt: "yuv420p10le" }, "a.mp4")).toBe(false);
    expect(classifyDirectPlay({ ...h264Aac, pixFmt: null }, "a.mp4")).toBe(false);
    expect(classifyDirectPlay({ ...h264Aac, videoCodec: "vp9" }, "a.mp4")).toBe(false);
    expect(classifyDirectPlay({ ...h264Aac, audioCodec: "ac3" }, "a.mp4")).toBe(false);
    expect(classifyDirectPlay({ ...h264Aac, audioCodec: "flac" }, "a.mp4")).toBe(false);
    expect(classifyDirectPlay(h264Aac, "a.mkv")).toBe(false);
    expect(classifyDirectPlay(h264Aac, "a.rmvb")).toBe(false);
    expect(classifyDirectPlay(h264Aac, "a.avi")).toBe(false);
    expect(classifyDirectPlay(h264Aac, "a.flv")).toBe(false);
    expect(classifyDirectPlay(h264Aac, "a.webm")).toBe(false);
    expect(classifyDirectPlay(h264Aac, "noext")).toBe(false);
  });

  test("ffprobe 不可用/失败时回退旧行为: mp4/m4v 直连, 其它转码", () => {
    expect(classifyDirectPlay(null, "a.mp4")).toBe(true);
    expect(classifyDirectPlay(null, "a.m4v")).toBe(true);
    expect(classifyDirectPlay(null, "a.mkv")).toBe(false);
    expect(classifyDirectPlay(null, "a.avi")).toBe(false);
    expect(classifyDirectPlay(null, "a.rmvb")).toBe(false);
  });

  test("parseFfprobeJson: 取主视频流(跳过 attached_pic)、音频流与时长", () => {
    const json = JSON.stringify({
      format: { duration: "600.123" },
      streams: [
        { codec_type: "video", codec_name: "mjpeg", width: 600, height: 800, disposition: { attached_pic: 1 } },
        { codec_type: "video", codec_name: "hevc", pix_fmt: "yuv420p10le", width: 1920, height: 1080 },
        { codec_type: "audio", codec_name: "AAC", channels: 2 },
      ],
    });
    const parsed = parseFfprobeJson(json);
    expect(parsed).toEqual({
      durationSec: 600.123,
      videoCodec: "hevc",
      pixFmt: "yuv420p10le",
      width: 1920,
      height: 1080,
      audioCodec: "aac",
      profile: null,
      level: null,
      audioProfile: null,
    });
    expect(classifyDirectPlay(parsed, "SNOS-503.mp4")).toBe(false);

    // 无音频流 / 时长缺失 / 非 JSON / 空对象
    const noAudio = parseFfprobeJson(
      JSON.stringify({ streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1280, height: 720 }] }),
    );
    expect(noAudio?.audioCodec).toBeNull();
    expect(noAudio?.durationSec).toBeNull();
    expect(classifyDirectPlay(noAudio, "a.mp4")).toBe(true);
    expect(parseFfprobeJson("not json")).toBeNull();
    expect(parseFfprobeJson("{}")).toBeNull();
    expect(parseFfprobeJson("[]")).toBeNull();
  });

  test("parseFfprobeJson: 读取 H.264 profile/level 与 AAC profile", () => {
    const parsed = parseFfprobeJson(
      JSON.stringify({
        format: { duration: "180.000000" },
        streams: [
          { codec_type: "video", codec_name: "h264", profile: "High", level: 41, pix_fmt: "yuv420p", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac", profile: "LC", channels: 2 },
        ],
      }),
    );
    expect(parsed).toEqual({
      durationSec: 180,
      videoCodec: "h264",
      pixFmt: "yuv420p",
      width: 1920,
      height: 1080,
      audioCodec: "aac",
      profile: "High",
      level: 41,
      audioProfile: "LC",
    });
  });
});

describe("按需转码: 直连 H.264/AAC 重封装 (mode=copy)", () => {
  const h264Aac: MediaProbeInfo = {
    durationSec: 600,
    videoCodec: "h264",
    pixFmt: "yuv420p",
    width: 1920,
    height: 1080,
    audioCodec: "aac",
    profile: "High",
    level: 40,
    audioProfile: "LC",
  };

  test("buildCopyCodecs: profile/level 与 AAC-LC 生成 MIME codecs 串", () => {
    expect(buildCopyCodecs(h264Aac, "a.mp4")).toBe("avc1.640028, mp4a.40.2");
    expect(buildCopyCodecs({ ...h264Aac, level: 41 }, "a.mp4")).toBe("avc1.640029, mp4a.40.2");
    expect(buildCopyCodecs({ ...h264Aac, profile: "Main", level: 41 }, "a.mp4")).toBe("avc1.4d0029, mp4a.40.2");
    expect(buildCopyCodecs({ ...h264Aac, profile: "Baseline", level: 31 }, "a.mp4")).toBe("avc1.42001f, mp4a.40.2");
    expect(buildCopyCodecs({ ...h264Aac, profile: "Constrained Baseline", level: 30 }, "a.mp4")).toBe(
      "avc1.42001e, mp4a.40.2",
    );
    // 无音频只含 avc1
    expect(buildCopyCodecs({ ...h264Aac, audioCodec: null, audioProfile: null }, "a.mp4")).toBe("avc1.640028");
    // mp3 虽可直连但不给 copy MSE (退回原生直连)
    expect(buildCopyCodecs({ ...h264Aac, audioCodec: "mp3" }, "a.mp4")).toBeNull();
  });

  test("buildCopyCodecs: 不支持组合/非直连/缺 profile-level 一律 null", () => {
    expect(buildCopyCodecs(null, "a.mp4")).toBeNull();
    expect(buildCopyCodecs(h264Aac, "a.mkv")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, videoCodec: "hevc" }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, pixFmt: "yuv420p10le" }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, profile: "High 10" }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, profile: null }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, level: null }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, level: 0 }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, level: 99 }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, audioProfile: "HE-AAC" }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, audioProfile: null }, "a.mp4")).toBeNull();
    expect(buildCopyCodecs({ ...h264Aac, audioCodec: "flac" }, "a.mp4")).toBeNull();
  });

  test("parseKeyframePtsCsv: 容忍尾逗号/空行/非法行, 升序去重", () => {
    expect(parseKeyframePtsCsv("0.000000,\n5.000000\n10.000000\n15.000000\n")).toEqual([0, 5, 10, 15]);
    expect(parseKeyframePtsCsv("10.0\r\n5.0\r\n\n  \nNaN\n-1\n10.0,")).toEqual([5, 10]);
    expect(parseKeyframePtsCsv("")).toEqual([]);
  });

  test("pickKeyframe: 精确命中/区间中/0/空/单多关键帧", () => {
    expect(pickKeyframe([0, 5, 10, 15, 170, 175], 152)).toBe(15);
    expect(pickKeyframe([0, 5, 10, 15, 150, 155, 170, 175], 152)).toBe(150);
    expect(pickKeyframe([0, 5, 10], 10)).toBe(10);
    expect(pickKeyframe([0, 5, 10], 12)).toBe(10);
    expect(pickKeyframe([0, 5, 10], 5)).toBe(5);
    expect(pickKeyframe([0, 5, 10], 0)).toBe(0);
    expect(pickKeyframe([0, 5, 10], -5)).toBe(0);
    expect(pickKeyframe([0, 5, 10], Number.NaN)).toBe(0);
    expect(pickKeyframe([], 12)).toBe(0);
    expect(pickKeyframe(null, 12)).toBe(0);
    expect(pickKeyframe(undefined, 12)).toBe(0);
    // 所有关键帧都在目标之后 / 首帧不是 0: 仍返回有效的 0 (从文件头开始)
    expect(pickKeyframe([5, 10], 4)).toBe(0);
    expect(pickKeyframe([5, 10], 5)).toBe(5);
    // 单个关键帧
    expect(pickKeyframe([0], 99)).toBe(0);
    expect(pickKeyframe([12], 12)).toBe(12);
    expect(pickKeyframe([12], 11.9)).toBe(0);
  });

  test("formatStreamOffset: 十进制秒最多 3 位小数", () => {
    expect(formatStreamOffset(0)).toBe("0");
    expect(formatStreamOffset(150)).toBe("150");
    expect(formatStreamOffset(10.5)).toBe("10.5");
    expect(formatStreamOffset(12.3456)).toBe("12.346");
    expect(formatStreamOffset(Number.NaN)).toBe("0");
    expect(formatStreamOffset(-1)).toBe("0");
  });

  test("parseLanStreamMode: 路由 query mode 解析", () => {
    expect(parseLanStreamMode(null)).toBe("transcode");
    expect(parseLanStreamMode("")).toBe("transcode");
    expect(parseLanStreamMode("transcode")).toBe("transcode");
    expect(parseLanStreamMode("copy")).toBe("copy");
    expect(parseLanStreamMode(" COPY ")).toBe("copy");
    expect(parseLanStreamMode("copy2")).toBe("invalid");
    expect(parseLanStreamMode("transcode&x=1")).toBe("invalid");
  });

  test("buildCopyArgs: 只重封装 -c copy, 无重编码/滤镜, -ss 在 -i 前", () => {
    const args = buildCopyArgs({ inputPath: "/movies/A B/CPY-001.mp4", startSec: 150 });
    expect(args).toEqual([
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-ss",
      "150.000",
      "-i",
      "/movies/A B/CPY-001.mp4",
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "copy",
      "-c:a",
      "copy",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      "pipe:1",
    ]);
    const joined = args.join(" ");
    expect(joined).not.toContain("libx264");
    expect(joined).not.toContain("-vf");
    expect(joined).not.toContain("aac");
    expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
    // 非法/负 start 当作 0
    expect(buildCopyArgs({ inputPath: "a.mp4", startSec: -3 })[args.indexOf("-ss") + 1]).toBe("0.000");
    expect(buildCopyArgs({ inputPath: "a.mp4", startSec: Number.NaN })[args.indexOf("-ss") + 1]).toBe("0.000");
    // 3 位小数起点
    expect(buildCopyArgs({ inputPath: "a.mp4", startSec: 12.5 })[args.indexOf("-ss") + 1]).toBe("12.500");
  });
});

describe("按需转码: start 解析与 ffmpeg 参数", () => {
  test("start 非负数字, 钳制到 [0, duration-0.5], 非法回退 0", () => {
    expect(clampTranscodeStart(null, 600)).toBe(0);
    expect(clampTranscodeStart("", 600)).toBe(0);
    expect(clampTranscodeStart("abc", 600)).toBe(0);
    expect(clampTranscodeStart("-5", 600)).toBe(0);
    expect(clampTranscodeStart("0", 600)).toBe(0);
    expect(clampTranscodeStart("NaN", 600)).toBe(0);
    expect(clampTranscodeStart("Infinity", 600)).toBe(0);
    expect(clampTranscodeStart("12.5", 600)).toBe(12.5);
    expect(clampTranscodeStart(30, 600)).toBe(30);
    expect(clampTranscodeStart("700", 600)).toBe(599.5);
    expect(clampTranscodeStart("1", 0.2)).toBe(0);
    // 服务端不知道时长时只拦一个离谱上界
    expect(clampTranscodeStart("999999", null)).toBe(24 * 3600);
    expect(clampTranscodeStart("12.345", null)).toBe(12.345);
  });

  test("buildTranscodeArgs: -ss 在 -i 前, 输出 fMP4 到 pipe:1", () => {
    const args = buildTranscodeArgs({ inputPath: "/movies/A B/SNOS-503.mp4", startSec: 12.5, width: 1920 });
    expect(Array.isArray(args)).toBe(true);
    // 数组传参: 带空格/引号的路径仍是单个 argv 元素, 不经 shell
    expect(args).toContain("/movies/A B/SNOS-503.mp4");
    const ssIndex = args.indexOf("-ss");
    const inputIndex = args.indexOf("-i");
    expect(ssIndex).toBeGreaterThan(-1);
    expect(inputIndex).toBeGreaterThan(ssIndex);
    expect(args[ssIndex + 1]).toBe("12.500");
    expect(args[inputIndex + 1]).toBe("/movies/A B/SNOS-503.mp4");

    const joined = args.join(" ");
    expect(joined).toContain("-hide_banner -loglevel error -nostdin");
    expect(joined).toContain("-map 0:v:0? -map 0:a:0?");
    expect(joined).toContain("-c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -profile:v high -level:v 4.2");
    expect(joined).toContain("-g 48 -keyint_min 48 -sc_threshold 0");
    expect(joined).toContain("-c:a aac -b:a 128k -ac 2");
    expect(joined).toContain("-movflags frag_keyframe+empty_moov+default_base_moof");
    expect(args.slice(-3)).toEqual(["-f", "mp4", "pipe:1"]);
    // 1080p 及以下不加缩放滤镜
    expect(args).not.toContain("-vf");
    expect(args[args.indexOf("-ss") + 1]).not.toContain("NaN");
  });

  test("start 为 0 输出 0.000; 4K 源降 1080p", () => {
    const args = buildTranscodeArgs({ inputPath: "a.mkv", startSec: 0, width: 3840 });
    expect(args[args.indexOf("-ss") + 1]).toBe("0.000");
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=1920:-2");
    // 非法 start 当作 0
    const bad = buildTranscodeArgs({ inputPath: "a.mkv", startSec: Number.NaN });
    expect(bad[bad.indexOf("-ss") + 1]).toBe("0.000");
    // 探测不到宽度时不加滤镜
    expect(buildTranscodeArgs({ inputPath: "a.mkv", startSec: 0 })).not.toContain("-vf");
  });

  test("转码响应头与 ffprobe 兄弟路径", () => {
    expect(LAN_TRANSCODE_HEADERS).toEqual({
      "Content-Type": "video/mp4",
      "Cache-Control": "no-store",
      "Accept-Ranges": "none",
    });
    expect(siblingProbeBinary("/usr/bin/ffmpeg")).toBe("/usr/bin/ffprobe");
    expect(siblingProbeBinary("/opt/ffmpeg/bin/ffmpeg.exe")).toBe("/opt/ffmpeg/bin/ffprobe.exe");
  });
});

describe("转码播放: 缓冲内秒跳", () => {
  test("目标落在已缓冲区间内返回相对秒", () => {
    const ranges = [{ start: 0, end: 30 }];
    // offset = 0 时相对秒 == 绝对秒
    expect(relativeSeekInBuffered(ranges, 0, 10)).toBe(10);
    expect(relativeSeekInBuffered(ranges, 0, 29.9)).toBe(29.9);
    // offset 非零: 返回相对本次转码起点的秒数 (MSE 时间轴相对 offset)
    expect(relativeSeekInBuffered(ranges, 100, 110)).toBe(10);
    expect(relativeSeekInBuffered(ranges, 100, 100.5)).toBe(0.5);
    expect(relativeSeekInBuffered(ranges, 100, 129.9)).toBeCloseTo(29.9, 6);
  });

  test("区间前/后/边界/空 ranges 一律返回 null", () => {
    const ranges = [{ start: 0, end: 30 }];
    // 区间前后
    expect(relativeSeekInBuffered(ranges, 100, 99.9)).toBeNull();
    expect(relativeSeekInBuffered(ranges, 100, 130.5)).toBeNull();
    // 边界容差 0.05: 刚入界算已缓冲, 贴着端点 0.05 内不算
    expect(relativeSeekInBuffered(ranges, 0, 0)).toBeNull();
    expect(relativeSeekInBuffered(ranges, 0, 0.04)).toBeNull();
    expect(relativeSeekInBuffered(ranges, 0, 0.05)).toBe(0.05);
    expect(relativeSeekInBuffered(ranges, 0, 29.96)).toBeNull();
    expect(relativeSeekInBuffered(ranges, 0, 29.95)).toBe(29.95);
    expect(relativeSeekInBuffered(ranges, 0, 30)).toBeNull();
    // 空 / 缺失 ranges
    expect(relativeSeekInBuffered([], 0, 10)).toBeNull();
    expect(relativeSeekInBuffered(null, 0, 10)).toBeNull();
    expect(relativeSeekInBuffered(undefined, 0, 10)).toBeNull();
    // 非法数字
    expect(relativeSeekInBuffered(ranges, 0, Number.NaN)).toBeNull();
    expect(relativeSeekInBuffered(ranges, Number.NaN, 10)).toBeNull();
    // 零长 / 倒序区间不可用
    expect(relativeSeekInBuffered([{ start: 10, end: 10 }], 0, 10)).toBeNull();
    expect(relativeSeekInBuffered([{ start: 10, end: 5 }], 0, 7)).toBeNull();
    // 窄于 2*tolerance 的区间视为不可用
    expect(relativeSeekInBuffered([{ start: 0, end: 0.1 }], 0, 0.05)).toBeNull();
    // 自定义容差
    expect(relativeSeekInBuffered(ranges, 0, 0.5, 0.5)).toBe(0.5);
    expect(relativeSeekInBuffered(ranges, 0, 0.4, 0.5)).toBeNull();
    expect(relativeSeekInBuffered(ranges, 0, 0.04, 0)).toBe(0.04);
  });

  test("多区间: 跨段目标落在哪个区间就用哪个, 都不在则 null", () => {
    const ranges = [{ start: 0, end: 10 }, { start: 20, end: 40 }, { start: 50, end: 60 }];
    expect(relativeSeekInBuffered(ranges, 100, 105)).toBe(5);
    expect(relativeSeekInBuffered(ranges, 100, 130)).toBe(30);
    expect(relativeSeekInBuffered(ranges, 100, 155)).toBe(55);
    // 区间之间的空隙 (未缓冲)
    expect(relativeSeekInBuffered(ranges, 100, 115)).toBeNull();
    expect(relativeSeekInBuffered(ranges, 100, 145)).toBeNull();
    expect(relativeSeekInBuffered(ranges, 100, 95)).toBeNull();
  });

  test("planQuotaEviction: 保留回看余量回收旧数据, 无足够旧数据返回 null", () => {
    // 默认保留 10s 回看: 播放到 60s、缓冲从 0 开始时删到 50s
    expect(planQuotaEviction(0, 60)).toBe(50);
    expect(planQuotaEviction(0, 60, TRANSCODE_KEEP_BACK_SEC)).toBe(50);
    // 自定义余量
    expect(planQuotaEviction(0, 60, 5)).toBe(55);
    expect(planQuotaEviction(10, 60, 10)).toBe(50);
    // 刚起播 / 播放点离起点不足 keepBack: 没有可回收旧数据
    expect(planQuotaEviction(0, 10)).toBeNull();
    expect(planQuotaEviction(0, 5)).toBeNull();
    expect(planQuotaEviction(0, 0)).toBeNull();
    // 已经回收过, 缓冲起点贴着 remove 终点 (跨度不足 1s): 不做无效 remove
    expect(planQuotaEviction(49.5, 60)).toBeNull();
    expect(planQuotaEviction(50, 60)).toBeNull();
    expect(planQuotaEviction(50.5, 60)).toBeNull();
    expect(planQuotaEviction(48.5, 60)).toBe(50);
    // 非法/缺失输入
    expect(planQuotaEviction(Number.NaN, 60)).toBeNull();
    expect(planQuotaEviction(0, Number.NaN)).toBeNull();
    expect(planQuotaEviction(0, 60, -1)).toBe(50);
    expect(planQuotaEviction(0, 60, Number.NaN)).toBe(50);
  });

  test("degradeBufferAhead: 每次至少砍 10s, 不高于当前领先-10s, 下限 20s", () => {
    expect(TRANSCODE_BUFFER_AHEAD_SEC).toBe(120);
    expect(TRANSCODE_MIN_BUFFER_AHEAD_SEC).toBe(20);
    // 120s 目标遇到配额不足 (当前领先 80s): 降到 70s
    expect(degradeBufferAhead(120, 80)).toBe(70);
    expect(degradeBufferAhead(120, 78)).toBe(68);
    // 当前领先很高时也要至少砍 10s
    expect(degradeBufferAhead(120, 118)).toBe(108);
    expect(degradeBufferAhead(120, 119)).toBe(109);
    // 当前领先很低也保底 20s
    expect(degradeBufferAhead(120, 5)).toBe(20);
    expect(degradeBufferAhead(120, 0)).toBe(20);
    // 逐次降级直到下限, 不会低于 20s
    expect(degradeBufferAhead(70, 69)).toBe(59);
    expect(degradeBufferAhead(21, 20)).toBe(20);
    expect(degradeBufferAhead(20, 19)).toBe(20);
    // 非法输入回退到安全值
    expect(degradeBufferAhead(Number.NaN, 80)).toBe(70);
    expect(degradeBufferAhead(120, Number.NaN)).toBe(20);
    expect(degradeBufferAhead(120, 80, 50)).toBe(70);
    expect(degradeBufferAhead(120, 30, 50)).toBe(50);
  });

  test("clampPlaybackTarget: [0, duration-0.1], 非法回 0", () => {
    expect(clampPlaybackTarget(-5, 600)).toBe(0);
    expect(clampPlaybackTarget(0, 600)).toBe(0);
    expect(clampPlaybackTarget(12.5, 600)).toBe(12.5);
    expect(clampPlaybackTarget(600, 600)).toBe(599.9);
    expect(clampPlaybackTarget(700, 600)).toBe(599.9);
    expect(clampPlaybackTarget(Number.NaN, 600)).toBe(0);
    expect(clampPlaybackTarget(10, 0)).toBe(0);
    expect(clampPlaybackTarget(10, Number.NaN)).toBe(0);
    // 极短时长不允许出现负上界
    expect(clampPlaybackTarget(1, 0.05)).toBe(0);
  });

  test("computeScrubTarget: 整屏覆盖 min(duration, 180)s, 再钳到 [0, duration-0.1]", () => {
    expect(LAN_SCRUB_SEEK_SPAN_SEC).toBe(180);
    expect(LAN_SCRUB_DRAG_THRESHOLD_PX).toBe(10);
    // 短片: 全屏宽 = 全片 (12s), 右拖半屏 = +6s
    expect(computeScrubTarget(0, 195, 390, 12)).toBeCloseTo(6, 6);
    // 短片拖到尾/头都被钳制
    expect(computeScrubTarget(0, 390, 390, 12)).toBe(11.9);
    expect(computeScrubTarget(6, -390, 390, 12)).toBe(0);
    // 中长片: 全屏宽 = 180s, 390px 屏上拖 100px ≈ +46.15s (便于手指精确拖 10 秒级)
    expect(computeScrubTarget(10, 100, 390, 600)).toBeCloseTo(10 + (100 / 390) * 180, 6);
    // 拖到尾/头钳制
    expect(computeScrubTarget(590, 390, 390, 600)).toBe(599.9);
    expect(computeScrubTarget(5, -390, 390, 600)).toBe(0);
    // 自定义 span
    expect(computeScrubTarget(10, 195, 390, 600, 60)).toBeCloseTo(40, 6);
    expect(computeScrubTarget(10, 195, 390, 600, 0)).toBeCloseTo(10 + (195 / 390) * 180, 6);
    // dx=0 保持起点
    expect(computeScrubTarget(42.5, 0, 390, 600)).toBe(42.5);
    // 非法输入: width/dx 非法回起点, duration 非法回 0, startAbs 非法回 0
    expect(computeScrubTarget(42.5, 50, 0, 600)).toBe(42.5);
    expect(computeScrubTarget(42.5, 50, Number.NaN, 600)).toBe(42.5);
    expect(computeScrubTarget(42.5, Number.NaN, 390, 600)).toBe(42.5);
    expect(computeScrubTarget(42.5, 50, 390, 0)).toBe(0);
    expect(computeScrubTarget(42.5, 50, 390, Number.NaN)).toBe(0);
    expect(computeScrubTarget(Number.NaN, 50, 390, 600)).toBe(0);
  });

  test("classifyDragAxis: 过阈值且 |dx|>|dy| 才横向 scrub, 垂直不误触", () => {
    expect(classifyDragAxis(0, 0)).toBe("none");
    expect(classifyDragAxis(8, 5)).toBe("none");
    expect(classifyDragAxis(10, 0)).toBe("none");
    expect(classifyDragAxis(0, -10)).toBe("none");
    expect(classifyDragAxis(11, 0)).toBe("horizontal");
    expect(classifyDragAxis(11, 10)).toBe("horizontal");
    expect(classifyDragAxis(-50, 5)).toBe("horizontal");
    expect(classifyDragAxis(-11, -10)).toBe("horizontal");
    expect(classifyDragAxis(10, 11)).toBe("vertical");
    expect(classifyDragAxis(5, 20)).toBe("vertical");
    expect(classifyDragAxis(0, -40)).toBe("vertical");
    expect(classifyDragAxis(30, 30)).toBe("vertical");
    expect(classifyDragAxis(20, 0, 25)).toBe("none");
    expect(classifyDragAxis(30, 0, 25)).toBe("horizontal");
    expect(classifyDragAxis(Number.NaN, Number.NaN)).toBe("none");
  });

  test("手势常量: 自动隐藏 3s / 单击延迟 280ms / HUD 淡出 250ms", () => {
    expect(LAN_CONTROLS_AUTOHIDE_MS).toBe(3000);
    expect(LAN_TAP_TOGGLE_DELAY_MS).toBe(280);
    expect(LAN_HUD_FADE_MS).toBe(250);
  });
});

describe("阶段 3: 连续 ±10s 合并、缓冲判定与 HLS 起点提示 (纯函数)", () => {
  test("连续 ±10s: 用预览目标累加并钳制, 反向修正落在最终位置", () => {
    expect(SEEK_COALESCE_MS).toBe(200);
    expect(SEEK_STEP_SEC).toBe(10);
    // 缓冲外: 从当前位置累加到预览目标
    expect(accumulateSeekTarget(null, 100, 10, 600)).toBe(110);
    expect(accumulateSeekTarget(110, 100, 10, 600)).toBe(120);
    expect(accumulateSeekTarget(120, 100, -10, 600)).toBe(110);
    // 尾部钳制后再反向, 基于钳制后的预览目标
    expect(accumulateSeekTarget(null, 595, 10, 600)).toBe(599.9);
    expect(accumulateSeekTarget(599.9, 595, 10, 600)).toBe(599.9);
    expect(accumulateSeekTarget(599.9, 595, -10, 600)).toBe(589.9);
    // 头部钳制
    expect(accumulateSeekTarget(0, 5, -10, 600)).toBe(0);
    // 非法输入安全回退
    expect(accumulateSeekTarget(null, 100, Number.NaN, 600)).toBe(100);
    expect(accumulateSeekTarget(null, 100, 10, 0)).toBe(0);
    expect(accumulateSeekTarget(Number.NaN, Number.NaN, 10, 600)).toBe(10);
  });

  test("Android/ExoPlayer 只认 [current, buffered] 正向缓冲, 不假定未知历史缓冲", () => {
    expect(isForwardTargetBuffered(100, 130, 110)).toBe(true);
    expect(isForwardTargetBuffered(100, 130, 129.9)).toBe(true);
    // 往回跳 (历史缓冲未知) 不能算已缓存
    expect(isForwardTargetBuffered(100, 130, 90)).toBe(false);
    expect(isForwardTargetBuffered(100, 130, 100)).toBe(true);
    // 贴缓冲前沿/超出前沿不算
    expect(isForwardTargetBuffered(100, 130, 130)).toBe(false);
    expect(isForwardTargetBuffered(100, 130, 140)).toBe(false);
    // 缓冲长度不足 2*tolerance / 非法值
    expect(isForwardTargetBuffered(100, 100.05, 100.02)).toBe(false);
    expect(isForwardTargetBuffered(Number.NaN, 130, 110)).toBe(false);
    expect(isForwardTargetBuffered(100, Number.NaN, 110)).toBe(false);
    expect(isForwardTargetBuffered(100, 130, Number.NaN)).toBe(false);
  });

  test("pickHlsStartSegmentIndex: 覆盖段边界/中间/长 GOP/超尾/非法", () => {
    const fixed = [
      { index: 0, startSec: 0, endSec: 4, durationSec: 4 },
      { index: 1, startSec: 4, endSec: 8, durationSec: 4 },
      { index: 2, startSec: 8, endSec: 12, durationSec: 4 },
    ];
    expect(pickHlsStartSegmentIndex(fixed, 0)).toBe(0);
    expect(pickHlsStartSegmentIndex(fixed, 3.9)).toBe(0);
    // 恰好落在段边界 → 下一段
    expect(pickHlsStartSegmentIndex(fixed, 4)).toBe(1);
    expect(pickHlsStartSegmentIndex(fixed, 8.0001)).toBe(2);
    expect(pickHlsStartSegmentIndex(fixed, 11.9)).toBe(2);
    // 超尾 → 最后一段 (不越界)
    expect(pickHlsStartSegmentIndex(fixed, 12)).toBe(2);
    expect(pickHlsStartSegmentIndex(fixed, 999)).toBe(2);
    // 负数/NaN → 第一段
    expect(pickHlsStartSegmentIndex(fixed, -5)).toBe(0);
    expect(pickHlsStartSegmentIndex(fixed, Number.NaN)).toBe(0);
    expect(pickHlsStartSegmentIndex([], 5)).toBe(0);
    // 长 GOP 可变段长: [0,10) + [10,17)
    const longGop = [
      { index: 0, startSec: 0, endSec: 10, durationSec: 10 },
      { index: 1, startSec: 10, endSec: 17, durationSec: 7 },
    ];
    expect(pickHlsStartSegmentIndex(longGop, 9.5)).toBe(0);
    expect(pickHlsStartSegmentIndex(longGop, 10)).toBe(1);
    expect(pickHlsStartSegmentIndex(longGop, 12.5)).toBe(1);
    expect(pickHlsStartSegmentIndex(longGop, 17)).toBe(1);
    expect(pickHlsStartSegmentIndex(longGop, 999)).toBe(1);
  });

  test("normalizeKeyframePts: 非零原始 PTS 归一化成从 0 起的时间轴", () => {
    expect(normalizeKeyframePts([0, 2, 4], 0)).toEqual([0, 2, 4]);
    expect(normalizeKeyframePts([10, 12, 14], 10)).toEqual([0, 2, 4]);
    expect(normalizeKeyframePts([9.978, 12.1], 9.978)).toEqual([0, 2.122]);
    // 负值/重复/非法过滤
    expect(normalizeKeyframePts([-1, 10, 10.0004, 12], 10)).toEqual([0, 2]);
    expect(normalizeKeyframePts([], 10)).toEqual([]);
    expect(normalizeKeyframePts([5, 7], Number.NaN)).toEqual([5, 7]);
    expect(normalizeKeyframePts([5, 7], null)).toEqual([5, 7]);
  });
});

describe("阶段 3: 网页连续 ±10s 合并与时间轴拖动 (从渲染页面提取生产函数)", () => {
  function extractFn(html: string, name: string): string {
    const start = html.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = html.indexOf("\n  }", start);
    expect(end).toBeGreaterThan(start);
    return html.slice(start, end + 4);
  }
  function buildHarness(html: string, opts: { mse: boolean; ranges: { start: number; end: number }[]; offset?: number }) {
    const code = [
      extractFn(html, "clampSeekTarget"),
      extractFn(html, "relativeSeekInBuffered"),
      extractFn(html, "accumulateSeekTarget"),
      extractFn(html, "cancelPendingSeek"),
      extractFn(html, "isTargetBufferedNow"),
      extractFn(html, "requestSeekBy"),
      extractFn(html, "flushPendingSeek"),
    ].join("\n");
    const calls: { target: number; wasPlaying: boolean | undefined }[] = [];
    const pendingSeek = { timer: 0, target: null as number | null, wasPlaying: false };
    const playerState = {
      hasSrc: true,
      scrubbing: false,
      duration: 600,
      offset: opts.offset ?? 0,
      dragging: false,
      mode: opts.mse ? "transcode" : "direct",
    };
    const player = {
      paused: false,
      ended: false,
      buffered: {
        length: opts.ranges.length,
        start: (i: number) => opts.ranges[i]!.start,
        end: (i: number) => opts.ranges[i]!.end,
      },
      currentTime: 0,
    };
    const current = { value: 100 };
    const factory = new Function(
      "pendingSeek", "playerState", "player", "seekTo", "showControls", "formatTime", "setTimeline",
      "computeBuffered", "timeCurrent", "SEEK_COALESCE_MS", "isMseMode", "absCurrentTime",
      code + "\nreturn { requestSeekBy, cancelPendingSeek, flushPendingSeek, pendingSeek };",
    );
    const api = factory(
      pendingSeek,
      playerState,
      player,
      (target: number, wasPlaying?: boolean) => { calls.push({ target, wasPlaying }); },
      () => {},
      (t: number) => String(t),
      () => {},
      () => 0,
      { textContent: "" },
      200,
      () => opts.mse,
      () => current.value,
    ) as {
      requestSeekBy: (delta: number) => void;
      cancelPendingSeek: () => void;
      flushPendingSeek: (was?: boolean) => boolean;
      pendingSeek: { timer: number; target: number | null; wasPlaying: boolean };
    };
    return { api, calls, player, playerState, current };
  }

  test("页面脚本: 缓冲外连按 ±10 累加并钳制, 200ms 后只提交一次; 反向修正落在最终位置", async () => {
    const html = renderLanPlayerPage("tok");
    expect(html).toContain("SEEK_COALESCE_MS = 200");
    expect(html).toContain("SEEK_STEP_SEC = 10");
    const h = buildHarness(html, { mse: true, ranges: [{ start: 0, end: 30 }] });
    h.current.value = 100;
    h.api.requestSeekBy(10);
    h.api.requestSeekBy(10);
    h.api.requestSeekBy(-10);
    expect(h.api.pendingSeek.target).toBe(110);
    expect(h.calls.length).toBe(0);
    await sleep(260);
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]!.target).toBe(110);
    expect(h.calls[0]!.wasPlaying).toBe(true);
  });

  test("页面脚本: 缓冲内立即跳 (不合并), 缓冲外多次快进只触发一次请求/重建", async () => {
    const html = renderLanPlayerPage("tok");
    // 缓冲内: target 110 在 [0,130] 内 → 立即一次
    const inside = buildHarness(html, { mse: true, ranges: [{ start: 0, end: 130 }] });
    inside.current.value = 100;
    inside.api.requestSeekBy(10);
    expect(inside.calls.length).toBe(1);
    expect(inside.calls[0]!.target).toBe(110);
    expect(inside.api.pendingSeek.target).toBeNull();

    // 缓冲外: 连按 3 次只提交 1 次 (生产路径里对应 1 次 MSE 重建/HTTP 请求)
    const outside = buildHarness(html, { mse: true, ranges: [{ start: 0, end: 30 }] });
    outside.current.value = 100;
    outside.api.requestSeekBy(10);
    outside.api.requestSeekBy(10);
    outside.api.requestSeekBy(10);
    await sleep(260);
    expect(outside.calls.length).toBe(1);
    expect(outside.calls[0]!.target).toBe(130);
    // 取消/暂停落定: 待提交目标可取消, 暂停时 flush 保持暂停意图
    const paused = buildHarness(html, { mse: true, ranges: [{ start: 0, end: 30 }] });
    paused.player.paused = true;
    paused.current.value = 100;
    paused.api.requestSeekBy(10);
    expect(paused.api.pendingSeek.wasPlaying).toBe(false);
    expect(paused.api.flushPendingSeek(false)).toBe(true);
    expect(paused.calls.length).toBe(1);
    expect(paused.calls[0]!.target).toBe(110);
    expect(paused.calls[0]!.wasPlaying).toBe(false);
    const canceled = buildHarness(html, { mse: true, ranges: [{ start: 0, end: 30 }] });
    canceled.current.value = 100;
    canceled.api.requestSeekBy(10);
    canceled.api.cancelPendingSeek();
    await sleep(260);
    expect(canceled.calls.length).toBe(0);
  });

  test("页面脚本: 时间轴拖动只预览, 松手提交一次, 取消零次; 无 80ms 实际 seek", () => {
    const html = renderLanPlayerPage("tok");
    expect(html).toContain("function endTimelineDrag(event, commit)");
    expect(html).toContain('timeline.addEventListener("pointerup", function (event) { endTimelineDrag(event, true); });');
    expect(html).toContain('timeline.addEventListener("pointercancel", function (event) { endTimelineDrag(event, false); });');
    expect(html).not.toContain("now - playerState.lastSeekAt > 80");
    // 程序内部切源/重建的 pause 不触发进度保存, 避免新 offset 与旧 currentTime 拼出错误进度
    expect(html).toContain("function pausePlayerForSwitch");
    expect(html).toContain("programmaticPausePending");
  });
});

describe("按需转码: 新路由的 token 鉴权", () => {
  test("authorizeLanRequest 覆盖 /api/capabilities 与 /transcode/:id", () => {
    const token = generateLanToken();
    expect(authorizeLanRequest(`/api/capabilities?token=${encodeURIComponent(token)}`, token)).toBe(true);
    expect(authorizeLanRequest("/api/capabilities", token)).toBe(false);
    expect(authorizeLanRequest("/api/capabilities?token=wrong", token)).toBe(false);
    expect(authorizeLanRequest(`/transcode/7?token=${encodeURIComponent(token)}&start=12`, token)).toBe(true);
    expect(authorizeLanRequest("/transcode/7?start=12", token)).toBe(false);
    expect(authorizeLanRequest("/transcode/7?token=wrong&start=12", token)).toBe(false);
  });

  test("无 token 的 /api/capabilities 与 /transcode/:id 先返回 404, 不泄露路由存在", async () => {
    const token = generateLanToken();
    // 这几个请求在鉴权阶段就被挡下, 不会碰 DB / ffmpeg, 所以用最小桩
    const rt = { db: { all: () => [], get: () => null } } as never;
    const info = await startLanServer(rt, { token, port: 48621, portAttempts: 1, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${info.port}`;
      const noTokenCaps = await fetch(`${base}/api/capabilities`);
      expect(noTokenCaps.status).toBe(404);
      const noTokenTranscode = await fetch(`${base}/transcode/1?start=10`);
      expect(noTokenTranscode.status).toBe(404);
      const caps = await fetch(`${base}/api/capabilities?token=${encodeURIComponent(token)}`);
      expect(caps.status).toBe(200);
      const body = (await caps.json()) as {
        ffmpeg: boolean;
        ffprobe: boolean;
        transcode: boolean;
        duration: boolean;
        hls: boolean;
      };
      expect(typeof body.ffmpeg).toBe("boolean");
      expect(typeof body.ffprobe).toBe("boolean");
      expect(typeof body.transcode).toBe("boolean");
      expect(body.transcode).toBe(body.ffmpeg);
      expect(typeof body.duration).toBe("boolean");
      expect(body.duration).toBe(body.ffprobe);
      expect(typeof body.hls).toBe("boolean");
      expect(body.hls).toBe(body.ffmpeg && body.ffprobe);
    } finally {
      await info.close();
    }
  });
});

describe("HLS 按需转码 (ADR 0016)", () => {
  test("buildHlsPlaylist: 默认 2s 分段 / EXTINF / token 编码 / ENDLIST / 最后段短", () => {
    const token = "ab+c/d= e";
    const playlist = buildHlsPlaylist(token, 5, 9);
    const lines = playlist.split("\n");
    expect(lines[0]).toBe("#EXTM3U");
    expect(lines).toContain("#EXT-X-VERSION:3");
    expect(lines).toContain("#EXT-X-TARGETDURATION:2");
    expect(lines).toContain("#EXT-X-MEDIA-SEQUENCE:0");
    expect(lines).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(playlist.endsWith("#EXT-X-ENDLIST\n")).toBe(true);
    // 前四段 2.000, 最后一段 9 - 8 = 1.000
    expect(lines.filter((l) => l.startsWith("#EXTINF:"))).toEqual([
      "#EXTINF:2.000,",
      "#EXTINF:2.000,",
      "#EXTINF:2.000,",
      "#EXTINF:2.000,",
      "#EXTINF:1.000,",
    ]);
    const encoded = encodeURIComponent(token);
    expect(encoded).not.toBe(token);
    const segments = lines.filter((l) => l.startsWith("seg/"));
    expect(segments).toEqual([
      `seg/0.ts?token=${encoded}`,
      `seg/1.ts?token=${encoded}`,
      `seg/2.ts?token=${encoded}`,
      `seg/3.ts?token=${encoded}`,
      `seg/4.ts?token=${encoded}`,
    ]);
    // 段数与 ENDLIST 位置: ENDLIST 在最后一个分片之后
    expect(lines.indexOf("#EXT-X-ENDLIST")).toBeGreaterThan(lines.indexOf(`seg/4.ts?token=${encoded}`));

    // 整段时长刚好是 seg 的倍数: 最后一段也是 2.000
    const exact = buildHlsPlaylist("t", 2, 4);
    expect(exact.split("\n").filter((l) => l.startsWith("#EXTINF:"))).toEqual(["#EXTINF:2.000,", "#EXTINF:2.000,"]);
    // 最后一段过短时钳到 0.1 (HLS 不允许 0 时长)
    const tiny = buildHlsPlaylist("t", 2, 2.02);
    expect(tiny.split("\n").filter((l) => l.startsWith("#EXTINF:"))).toEqual(["#EXTINF:2.000,", "#EXTINF:0.100,"]);
    // 段数至少 1; 非法输入不崩
    expect(buildHlsPlaylist("t", 0, 1.5).split("\n").filter((l) => l.startsWith("#EXTINF:"))).toEqual(["#EXTINF:1.500,"]);
    expect(buildHlsPlaylist("t", Number.NaN, Number.NaN)).toContain("#EXT-X-ENDLIST");
  });

  test("hlsSegmentCount: ceil(duration/2) 至少 1", () => {
    expect(hlsSegmentCount(0.5)).toBe(1);
    expect(hlsSegmentCount(2)).toBe(1);
    expect(hlsSegmentCount(2.01)).toBe(2);
    expect(hlsSegmentCount(4)).toBe(2);
    expect(hlsSegmentCount(5)).toBe(3);
    expect(hlsSegmentCount(3600)).toBe(1800);
    expect(hlsSegmentCount(10, 5)).toBe(2);
    expect(hlsSegmentCount(null)).toBe(1);
    expect(hlsSegmentCount(0)).toBe(1);
    expect(hlsSegmentCount(-5)).toBe(1);
    expect(hlsSegmentCount(Number.NaN)).toBe(1);
    expect(HLS_SEGMENT_SEC).toBe(2);
    expect(HLS_SEGMENT_CACHE_MAX_ENTRIES).toBe(48);
  });

  test("parseHlsSegmentIndex: 非负整数, 0 合法", () => {
    expect(parseHlsSegmentIndex(0)).toBe(0);
    expect(parseHlsSegmentIndex("0")).toBe(0);
    expect(parseHlsSegmentIndex("5")).toBe(5);
    expect(parseHlsSegmentIndex(" 12 ")).toBe(12);
    expect(parseHlsSegmentIndex("-1")).toBeNull();
    expect(parseHlsSegmentIndex("1.5")).toBeNull();
    expect(parseHlsSegmentIndex("abc")).toBeNull();
    expect(parseHlsSegmentIndex("01x")).toBeNull();
    expect(parseHlsSegmentIndex("")).toBeNull();
    expect(parseHlsSegmentIndex(null)).toBeNull();
    expect(parseHlsSegmentIndex("9999999999999999999999")).toBeNull();
  });

  test("classifyLanRoute: /hls/:id/index.m3u8 与 /hls/:id/seg/:index.ts", () => {
    expect(classifyLanRoute("/hls/123/index.m3u8")).toEqual({ name: "hls-playlist", id: 123 });
    expect(classifyLanRoute("/hls/abc/index.m3u8")).toEqual({ name: "hls-playlist", id: null });
    expect(classifyLanRoute("/hls/0/index.m3u8")).toEqual({ name: "hls-playlist", id: null });
    expect(classifyLanRoute("/hls/..%2F..%2Fetc/index.m3u8")).toEqual({ name: "hls-playlist", id: null });
    expect(classifyLanRoute("/hls/123/index.m3u8/extra")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/hls/123/other")).toEqual({ name: "not-found" });

    expect(classifyLanRoute("/hls/123/seg/0.ts")).toEqual({ name: "hls-segment", id: 123, index: 0 });
    expect(classifyLanRoute("/hls/123/seg/5.ts")).toEqual({ name: "hls-segment", id: 123, index: 5 });
    expect(classifyLanRoute("/hls/abc/seg/5.ts")).toEqual({ name: "hls-segment", id: null, index: 5 });
    expect(classifyLanRoute("/hls/123/seg/-1.ts")).toEqual({ name: "hls-segment", id: 123, index: null });
    expect(classifyLanRoute("/hls/123/seg/1.5.ts")).toEqual({ name: "hls-segment", id: 123, index: null });
    expect(classifyLanRoute("/hls/123/seg/abc.ts")).toEqual({ name: "hls-segment", id: 123, index: null });
    expect(classifyLanRoute("/hls/123/seg/5.m3u8")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/hls/123/seg/5.ts/extra")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/hls/123/seg/.ts")).toEqual({ name: "not-found" });
  });

  test("buildHlsSegmentArgs: 默认 2s 分片, 参数与网页转码对齐, 输出 MPEG-TS", () => {
    const args = buildHlsSegmentArgs({ inputPath: "/movies/A B/SNOS-503.mp4", index: 2 });
    expect(args).toContain("/movies/A B/SNOS-503.mp4");
    const ssIndex = args.indexOf("-ss");
    const inputIndex = args.indexOf("-i");
    expect(ssIndex).toBeGreaterThan(-1);
    expect(inputIndex).toBeGreaterThan(ssIndex);
    expect(args[ssIndex + 1]).toBe("4.000");
    expect(args[args.indexOf("-t") + 1]).toBe("2.000");
    const joined = args.join(" ");
    expect(joined).toContain("-hide_banner -loglevel error -nostdin");
    expect(joined).toContain("-map 0:v:0 -map 0:a:0?");
    expect(joined).toContain("-c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -profile:v high -level:v 4.2");
    expect(joined).toContain("-g 48 -keyint_min 48 -sc_threshold 0");
    expect(joined).toContain("-c:a aac -b:a 128k -ac 2");
    // MPEG-TS 不用 fMP4 的 -movflags
    expect(joined).not.toContain("-movflags");
    expect(args.slice(-3)).toEqual(["-f", "mpegts", "pipe:1"]);
    // 跨段时间戳连续: 输出侧 -output_ts_offset = 基准 + index*2, 放在 -f mpegts 之前
    const offsetIndex = args.indexOf("-output_ts_offset");
    expect(offsetIndex).toBeGreaterThan(inputIndex);
    expect(offsetIndex).toBeLessThan(args.indexOf("-f"));
    expect(args[offsetIndex + 1]).toBe("5.400");
    expect(joined).toContain("-muxdelay 0 -muxpreload 0");
    // 第 0 段从 0 开始 (但时间戳基准仍是 1.4s); 非法 index 当作 0
    expect(buildHlsSegmentArgs({ inputPath: "a.mkv", index: 0 })[ssIndex + 1]).toBe("0.000");
    expect(buildHlsSegmentArgs({ inputPath: "a.mkv", index: 0 })[offsetIndex + 1]).toBe("1.400");
    expect(buildHlsSegmentArgs({ inputPath: "a.mkv", index: Number.NaN })[ssIndex + 1]).toBe("0.000");
    expect(buildHlsSegmentArgs({ inputPath: "a.mkv", index: Number.NaN })[offsetIndex + 1]).toBe("1.400");
  });

  test("hlsSegmentTsOffset: 固定基准 + index*segSec, 段与段严格 +2s", () => {
    expect(HLS_TS_BASE_OFFSET_SEC).toBe(1.4);
    expect(hlsSegmentTsOffset(0)).toBeCloseTo(1.4, 6);
    expect(hlsSegmentTsOffset(1)).toBeCloseTo(3.4, 6);
    expect(hlsSegmentTsOffset(2)).toBeCloseTo(5.4, 6);
    expect(hlsSegmentTsOffset(10)).toBeCloseTo(21.4, 6);
    // 自定义段长 / 基准
    expect(hlsSegmentTsOffset(3, 6)).toBeCloseTo(1.4 + 18, 6);
    expect(hlsSegmentTsOffset(2, 4, 0.5)).toBeCloseTo(8.5, 6);
    // 非法输入回退到 0 段 / 默认段长
    expect(hlsSegmentTsOffset(-5)).toBeCloseTo(1.4, 6);
    expect(hlsSegmentTsOffset(Number.NaN)).toBeCloseTo(1.4, 6);
    expect(hlsSegmentTsOffset(1, Number.NaN)).toBeCloseTo(3.4, 6);
    // 相邻段差值恒为 segSec, 不会重叠/倒跳
    for (let i = 1; i < 6; i += 1) {
      expect(hlsSegmentTsOffset(i) - hlsSegmentTsOffset(i - 1)).toBeCloseTo(HLS_SEGMENT_SEC, 6);
    }
  });

  test("hlsPrefetchWindow / planHlsPrefetch: 窗口、顺序、跳过已缓存/在生成、includeStart", () => {
    expect(HLS_PREFETCH_AHEAD).toBe(16);
    expect(hlsPrefetchWindow(0, 20)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    // 不超过总段数
    expect(hlsPrefetchWindow(15, 18)).toEqual([16, 17]);
    expect(hlsPrefetchWindow(17, 18)).toEqual([]);
    expect(hlsPrefetchWindow(0, 3)).toEqual([1, 2]);
    expect(hlsPrefetchWindow(0, 1)).toEqual([]);
    expect(hlsPrefetchWindow(0, 0)).toEqual([]);
    expect(hlsPrefetchWindow(0, 10, 0)).toEqual([]);
    expect(hlsPrefetchWindow(-3, 10, 2)).toEqual([1, 2]);
    expect(hlsPrefetchWindow(Number.NaN, Number.NaN)).toEqual([]);

    // 已缓存/已在生成/已排队的段不重复排队, 顺序不变
    expect(planHlsPrefetch({ startIndex: 5, segmentCount: 20, available: [6, 8, 9] })).toEqual([
      7, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
    ]);
    // playlist 预取开头 8 段 (0..7, 约 16s)
    expect(HLS_PLAYLIST_PREFETCH_SEGMENTS).toBe(8);
    expect(
      planHlsPrefetch({ startIndex: 0, segmentCount: 20, ahead: HLS_PLAYLIST_PREFETCH_SEGMENTS - 1, includeStart: true }),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(
      planHlsPrefetch({ startIndex: 0, segmentCount: 2, ahead: 7, includeStart: true }),
    ).toEqual([0, 1]);
    expect(planHlsPrefetch({ startIndex: 0, segmentCount: 0, includeStart: true })).toEqual([]);
    expect(planHlsPrefetch({ startIndex: 0, segmentCount: 5, available: [0, 1, 2, 3], includeStart: true })).toEqual([4]);
  });

  test("pickHlsJobKind / selectHlsPreemptVictim: 前台优先、预取受限、抢占最远段", () => {
    const base = { active: 0, maxTotal: 4, runningPrefetch: 0, maxPrefetch: 2, hasForeground: false, hasPrefetch: false };
    expect(pickHlsJobKind(base)).toBeNull();
    expect(pickHlsJobKind({ ...base, hasPrefetch: true })).toBe("prefetch");
    // 前台永远优先于预取
    expect(pickHlsJobKind({ ...base, hasForeground: true, hasPrefetch: true })).toBe("foreground");
    // 预取并发满了就不开新预取
    expect(pickHlsJobKind({ ...base, hasPrefetch: true, runningPrefetch: 2 })).toBeNull();
    expect(pickHlsJobKind({ ...base, hasForeground: true, active: 4 })).toBeNull();
    expect(pickHlsJobKind({ ...base, hasPrefetch: true, active: 4 })).toBeNull();
    expect(pickHlsJobKind({ ...base, hasPrefetch: true, runningPrefetch: 1 })).toBe("prefetch");

    expect(selectHlsPreemptVictim([])).toBeNull();
    expect(selectHlsPreemptVictim([{ index: 3 }, { index: 9 }, { index: 5 }])).toEqual({ index: 9 });
    expect(selectHlsPreemptVictim([{ index: 0 }])).toEqual({ index: 0 });
  });

  test("HLS 响应头: playlist no-store, 分片 private + video/mp2t", () => {
    expect(LAN_HLS_PLAYLIST_HEADERS).toEqual({
      "Content-Type": "application/vnd.apple.mpegurl",
      "Cache-Control": "no-store",
    });
    expect(LAN_HLS_SEGMENT_HEADERS["Content-Type"]).toBe("video/mp2t");
    expect(LAN_HLS_SEGMENT_HEADERS["Cache-Control"]).toContain("private");
  });

  test("authorizeLanRequest 覆盖 /hls 路由", () => {
    const token = generateLanToken();
    expect(authorizeLanRequest(`/hls/7/index.m3u8?token=${encodeURIComponent(token)}`, token)).toBe(true);
    expect(authorizeLanRequest(`/hls/7/seg/0.ts?token=${encodeURIComponent(token)}`, token)).toBe(true);
    expect(authorizeLanRequest("/hls/7/index.m3u8", token)).toBe(false);
    expect(authorizeLanRequest("/hls/7/seg/0.ts?token=wrong", token)).toBe(false);
  });

  test("无 token 的 /hls 先返回 404; 非法分片序号 400", async () => {
    const token = generateLanToken();
    const rt = { db: { all: () => [], get: () => null } } as never;
    const info = await startLanServer(rt, { token, port: 48622, portAttempts: 1, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${info.port}`;
      const auth = `token=${encodeURIComponent(token)}`;
      expect((await fetch(`${base}/hls/1/index.m3u8`)).status).toBe(404);
      expect((await fetch(`${base}/hls/1/index.m3u8?token=wrong`)).status).toBe(404);
      expect((await fetch(`${base}/hls/1/seg/0.ts`)).status).toBe(404);
      expect((await fetch(`${base}/hls/1/seg/0.ts?token=wrong`)).status).toBe(404);
      // 非整数/负序号在路由层就是 null, 带合法 token 也直接 400 (不碰 DB/ffmpeg)
      expect((await fetch(`${base}/hls/1/seg/abc.ts?${auth}`)).status).toBe(400);
      expect((await fetch(`${base}/hls/1/seg/-1.ts?${auth}`)).status).toBe(400);
      // 未登记的 fileId 走白名单 404
      expect((await fetch(`${base}/hls/999999/index.m3u8?${auth}`)).status).toBe(404);
    } finally {
      await info.close();
    }
  });

  test("集成 (本机有 ffmpeg/ffprobe 时): playlist 段数/越界 404/LRU 命中/HEAD", async () => {
    const caps = transcodeCapabilities();
    if (!caps.ffmpeg || !caps.ffprobe) return; // 无 ffmpeg 的环境只跑纯函数单测
    const root = await mkdtemp(join(tmpdir(), "kura-lan-hls-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    let info: Awaited<ReturnType<typeof startLanServer>> | null = null;
    try {
      const movies = join(root, "movies");
      const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
      const videoPath = join(movies, "HLS-001", "HLS-001.mp4");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(movies, "HLS-001"), { recursive: true });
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
      if (made.status !== 0) return; // 环境里 ffmpeg 缺 libx264 等: 不把外部依赖失败算成用例失败
      rt.db.run("insert into items (number, content_type, title) values (?, 'censored', '片一')", ["HLS-001"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [videoPath, library.id, "HLS-001", 1024, 1],
      );
      const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'HLS-001'")!.id;
      const token = generateLanToken();
      info = await startLanServer(rt, { token, port: 48623, portAttempts: 1, host: "127.0.0.1" });
      const base = `http://127.0.0.1:${info.port}`;
      const auth = `token=${encodeURIComponent(token)}`;

      // playlist: 5s 源 (1s GOP) → 3 段 (2s + 2s + 1s), 默认分段已缩短为 2s
      const playlistRes = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}`);
      expect(playlistRes.status).toBe(200);
      expect(playlistRes.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
      expect(playlistRes.headers.get("cache-control")).toBe("no-store");
      const playlist = await playlistRes.text();
      expect(playlist).toContain("#EXTM3U");
      expect(playlist).toContain("#EXT-X-TARGETDURATION:2");
      expect(playlist).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
      expect(playlist).toContain("#EXT-X-ENDLIST");
      expect(playlist).toContain(`seg/0.ts?token=${encodeURIComponent(token)}`);
      expect(playlist).toContain(`seg/1.ts?token=${encodeURIComponent(token)}`);
      expect(playlist).toContain(`seg/2.ts?token=${encodeURIComponent(token)}`);
      expect(playlist).not.toContain("seg/3.ts");
      const extinf = playlist.split("\n").filter((l) => l.startsWith("#EXTINF:"));
      expect(extinf.length).toBe(3);
      expect(extinf[0]).toBe("#EXTINF:2.000,");
      expect(extinf[1]).toBe("#EXTINF:2.000,");
      expect(parseFloat(extinf[2]!.slice("#EXTINF:".length))).toBeCloseTo(1, 1);

      // 分片 0: video/mp2t, 首字节 0x47 (MPEG-TS sync)
      const seg0 = await fetch(`${base}/hls/${fileId}/seg/0.ts?${auth}`);
      expect(seg0.status).toBe(200);
      expect(seg0.headers.get("content-type")).toBe("video/mp2t");
      expect(seg0.headers.get("cache-control")).toContain("private");
      const bytes0 = Buffer.from(await seg0.arrayBuffer());
      expect(bytes0.byteLength).toBeGreaterThan(1024);
      expect(bytes0[0]).toBe(0x47);
      // LRU 命中: 二次请求字节完全一致
      const seg0Again = await fetch(`${base}/hls/${fileId}/seg/0.ts?${auth}`);
      expect(seg0Again.status).toBe(200);
      const bytes0Again = Buffer.from(await seg0Again.arrayBuffer());
      expect(bytes0Again.equals(bytes0)).toBe(true);

      // 越界序号 404; HEAD playlist 200 且无 body
      expect((await fetch(`${base}/hls/${fileId}/seg/3.ts?${auth}`)).status).toBe(404);
      const headPlaylist = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}`, { method: "HEAD" });
      expect(headPlaylist.status).toBe(200);
      expect((await headPlaylist.arrayBuffer()).byteLength).toBe(0);
    } finally {
      if (info) await info.close();
      resetLanTranscodeCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("集成: playlist 预取 0..3 / 单飞无重复 spawn / 预取窗口 / 空闲清理 / 跨段 PTS 连续", async () => {
    const caps = transcodeCapabilities();
    if (!caps.ffmpeg || !caps.ffprobe) return; // 无 ffmpeg 的环境只跑纯函数单测
    const root = await mkdtemp(join(tmpdir(), "kura-lan-hls-prefetch-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    let info: Awaited<ReturnType<typeof startLanServer>> | null = null;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      const movies = join(root, "movies");
      const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
      const videoPath = join(movies, "HLS-030", "HLS-030.mp4");
      const { mkdir, writeFile } = await import("node:fs/promises");
      await mkdir(join(movies, "HLS-030"), { recursive: true });
      // 30s (1s GOP) → 15 段 (2s * 15); 带音频, 验证视频/音频时间戳都逐段 +2s
      const made = spawnSync(
        "ffmpeg",
        [
          "-hide_banner", "-loglevel", "error", "-y",
          "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=30",
          "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24",
          "-c:a", "aac", "-b:a", "96k", "-ac", "2",
          videoPath,
        ],
        { encoding: "utf8" },
      );
      if (made.status !== 0) return; // 环境里 ffmpeg 缺 libx264 等: 不把外部依赖失败算成用例失败
      rt.db.run("insert into items (number, content_type, title) values (?, 'censored', '片一')", ["HLS-030"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [videoPath, library.id, "HLS-030", 1024, 1],
      );
      const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'HLS-030'")!.id;
      const token = generateLanToken();
      info = await startLanServer(rt, { token, port: 48624, portAttempts: 1, host: "127.0.0.1" });
      const base = `http://127.0.0.1:${info.port}`;
      const auth = `token=${encodeURIComponent(token)}`;
      const segUrl = (i: number) => `${base}/hls/${fileId}/seg/${i}.ts?${auth}`;

      // 1) playlist 一来就启动单个连续会话预取 0..7 (不是每段一个 ffmpeg)
      const playlistRes = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}`);
      expect(playlistRes.status).toBe(200);
      await playlistRes.text();
      const afterPlaylist = hlsSchedulerSnapshot();
      expect(afterPlaylist.active).toBe(1);
      expect(afterPlaylist.jobs.length).toBe(1);
      expect(afterPlaylist.jobs[0]!.index).toBe(0);
      expect(afterPlaylist.spawnedJobs).toBe(1);
      expect(afterPlaylist.active).toBeLessThanOrEqual(MAX_CONCURRENT_HLS_SEGMENTS);

      // 等 playlist 的 0..7 全部转完入库, 会话因背压暂停。
      // 素材很小, 极快机器上单会话可能在轮询前就把 15 段全产完并自然收尾(active=0),
      // 而不是停在 8 段背压: 两种都证明「单会话连续产出、无重复 spawn」, 都要接受;
      // 但若既没跑完整片(15 段)又没有活跃暂停会话, 则视为失败(不放过中途取消/失败)。
      let cached = hlsSchedulerSnapshot();
      for (let i = 0; i < 200; i += 1) {
        cached = hlsSchedulerSnapshot();
        if (cached.cachedEntries >= 15) break;
        if (cached.cachedEntries >= 8 && (cached.active === 0 || cached.sessions?.[0]?.paused === true)) break;
        await sleep(100);
      }
      expect(cached.spawnedJobs).toBe(1);
      if (cached.cachedEntries >= 15) {
        expect(cached.cachedEntries).toBe(15);
        if (cached.active === 0) expect(cached.sessions?.length ?? 0).toBe(0);
        else expect(cached.active).toBe(1);
      } else {
        expect(cached.cachedEntries).toBeGreaterThanOrEqual(8);
        expect(cached.active).toBe(1);
        expect(cached.sessions?.[0]?.paused).toBe(true);
      }

      // 2) 单飞: 同一未缓存段并发两个请求 → 复用同一连续会话, 不再 spawn, 字节一致
      const beforeSingle = hlsSchedulerSnapshot().spawnedJobs;
      const [c1, c2] = await Promise.all([
        fetch(segUrl(8)).then((r) => r.arrayBuffer().then((b) => ({ status: r.status, body: Buffer.from(b) }))),
        fetch(segUrl(8)).then((r) => r.arrayBuffer().then((b) => ({ status: r.status, body: Buffer.from(b) }))),
      ]);
      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      expect(c1.body.equals(c2.body)).toBe(true);
      expect(c1.body[0]).toBe(0x47);
      const afterSingle = hlsSchedulerSnapshot();
      expect(afterSingle.jobs.filter((job) => job.index === 8).length).toBeLessThanOrEqual(1);
      expect(afterSingle.spawnedJobs).toBe(beforeSingle);
      // 等连续会话把 15 段全产完并自然退出: 总 spawn 仍为 1 (没有任何重复 spawn)
      for (let i = 0; i < 200; i += 1) {
        if (hlsSchedulerSnapshot().cachedEntries >= 15 && hlsSchedulerSnapshot().active === 0) break;
        await sleep(100);
      }
      const settled = hlsSchedulerSnapshot();
      expect(settled.active).toBe(0);
      expect(settled.jobs.length).toBe(0);
      expect(settled.cachedEntries).toBe(15);
      expect(settled.spawnedJobs).toBe(1);
      // 回拖/重复请求全部缓存命中 (<20ms 级别, 这里只断言不发新 ffmpeg)
      const hitStart = Date.now();
      const hit = await fetch(segUrl(5));
      expect(hit.status).toBe(200);
      expect((await hit.arrayBuffer()).byteLength).toBeGreaterThan(1024);
      expect(Date.now() - hitStart).toBeLessThan(1500);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(1);

      // 3) 跨段 PTS 连续: seg0/1/2 视频起点 = 1.4 + i*2 (不再每段都从 ~0 重开)
      for (const i of [0, 1, 2]) {
        const segPath = join(root, `seg${i}.ts`);
        const segRes = await fetch(segUrl(i));
        expect(segRes.status).toBe(200);
        await writeFile(segPath, Buffer.from(await segRes.arrayBuffer()));
        const probed = spawnSync(
          "ffprobe",
          ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=start_time", "-of", "csv=p=0", segPath],
          { encoding: "utf8" },
        );
        const startLine = probed.stdout.split(/\r?\n/).map((l) => l.trim().replace(/,$/, "")).find((l) => l !== "") ?? "";
        const startTime = Number(startLine);
        expect(Number.isFinite(startTime)).toBe(true);
        expect(Math.abs(startTime - hlsSegmentTsOffset(i))).toBeLessThan(0.05);
      }

      // 4) 空闲清理: 短窗口下连续会话被子进程 kill 释放; 新请求可重新建会话
      resetLanTranscodeCache();
      configureHlsIdleCleanup(120);
      const playlist2 = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}`);
      await playlist2.text();
      expect(hlsSchedulerSnapshot().jobs.length).toBe(1);
      await sleep(500);
      const idleSnap = hlsSchedulerSnapshot();
      expect(idleSnap.jobs.length).toBe(0);
      expect(idleSnap.active).toBe(0);
      expect(idleSnap.runningPrefetch).toBe(0);
      configureHlsIdleCleanup(null);
      // 重新请求未缓存段 → 缓存已清, 重新建会话仍 200
      const reopenRes = await fetch(segUrl(5));
      expect(reopenRes.status).toBe(200);
      expect((await reopenRes.arrayBuffer()).byteLength).toBeGreaterThan(1024);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBeGreaterThanOrEqual(1);
    } finally {
      configureHlsIdleCleanup(null);
      if (info) await info.close();
      resetLanTranscodeCache();
      rt.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000); // 连续会话 + 跨段 ffprobe 在并发全量测试/慢机上留足余量
});

describe("局域网播放进度 POST /playback (ADR 0014)", () => {
  test("parseLanPlaybackPayload: 合法对象与非法输入", () => {
    expect(parseLanPlaybackPayload({ fileId: 7, positionSec: 8, durationSec: 30 })).toEqual({
      fileId: 7,
      positionSec: 8,
      durationSec: 30,
    });
    expect(parseLanPlaybackPayload({ fileId: "7", positionSec: 0, durationSec: 12.5, finished: true })).toEqual({
      fileId: 7,
      positionSec: 0,
      durationSec: 12.5,
      finished: true,
    });
    expect(parseLanPlaybackPayload({ fileId: 7, positionSec: 0, durationSec: 12, finished: false })?.finished).toBe(false);

    expect(parseLanPlaybackPayload(null)).toBeNull();
    expect(parseLanPlaybackPayload([])).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: 0, positionSec: 1, durationSec: 2 })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: -1, positionSec: 1, durationSec: 2 })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: 1.5, positionSec: 1, durationSec: 2 })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: "abc", positionSec: 1, durationSec: 2 })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: 1, positionSec: "1", durationSec: 2 })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: 1, positionSec: Number.NaN, durationSec: 2 })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: 1, positionSec: 1, durationSec: 0 })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: 1, positionSec: 1, durationSec: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseLanPlaybackPayload({ fileId: 1, positionSec: 1, durationSec: 2, finished: "true" })).toBeNull();
  });

  test("POST 保存进度 / method 规则 / 无 token 404 / 非法 body 与 fileId / 列表详情聚合", async () => {
    const token = generateLanToken();
    const root = await mkdtemp(join(tmpdir(), "kura-lan-playback-"));
    const rt = await openRuntime({ dataDir: join(root, "data") });
    const info = await startLanServer(rt, { token, port: 48625, portAttempts: 1, host: "127.0.0.1" });
    try {
      const library = createLibrary(rt.db, { name: "片库", root: join(root, "movies"), domain: "av" });
      rt.db.run("insert into items (number, content_type, title) values (?, 'censored', '片一')", ["ABC-001"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [join(root, "movies", "ABC-001", "ABC-001.mp4"), library.id, "ABC-001", 1024, 1],
      );
      const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = 'ABC-001'")!.id;
      const base = `http://127.0.0.1:${info.port}`;
      const auth = `token=${encodeURIComponent(token)}`;

      // 鉴权优先: 无/错 token 一律 404, 连 /playback 存在都看不出
      expect((await fetch(`${base}/playback`, { method: "POST", body: "{}" })).status).toBe(404);
      expect((await fetch(`${base}/playback?token=wrong`, { method: "POST", body: "{}" })).status).toBe(404);
      // /playback 只允许 POST
      const getPlayback = await fetch(`${base}/playback?${auth}`);
      expect(getPlayback.status).toBe(405);
      expect(getPlayback.headers.get("allow")).toBe("POST");
      const headPlayback = await fetch(`${base}/playback?${auth}`, { method: "HEAD" });
      expect(headPlayback.status).toBe(405);
      expect(headPlayback.headers.get("allow")).toBe("POST");
      // 其它路径 POST 仍 405 Allow GET, HEAD (不引入其它写权限)
      const postVideo = await fetch(`${base}/video/${fileId}?${auth}`, { method: "POST" });
      expect(postVideo.status).toBe(405);
      expect(postVideo.headers.get("allow")).toBe("GET, HEAD");
      const postApi = await fetch(`${base}/api/items?${auth}`, { method: "POST" });
      expect(postApi.status).toBe(405);

      // 非法 body / 参数 / 未知 fileId / 超大 body
      const postBody = (body: string, contentType = "application/json") =>
        fetch(`${base}/playback?${auth}`, { method: "POST", headers: { "Content-Type": contentType }, body });
      expect((await postBody("not json")).status).toBe(400);
      expect((await postBody("{}")).status).toBe(400);
      expect((await postBody(JSON.stringify({ fileId: "abc", positionSec: 1, durationSec: 30 }))).status).toBe(400);
      expect((await postBody(JSON.stringify({ fileId, positionSec: 1, durationSec: 0 }))).status).toBe(400);
      // JSON 里 1e400 解析出来是 Infinity, 必须当非法数字拒绝
      expect((await postBody(`{"fileId":${fileId},"positionSec":1e400,"durationSec":30}`)).status).toBe(400);
      expect((await postBody(JSON.stringify({ fileId: 999999, positionSec: 1, durationSec: 30 }))).status).toBe(404);
      expect((await postBody(JSON.stringify({ fileId, positionSec: 1, durationSec: 30 }), "text/plain")).status).toBe(200);
      const tooLarge = await postBody(JSON.stringify({ fileId, positionSec: 1, durationSec: 30, pad: "x".repeat(5000) }));
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.headers.get("cache-control")).toBe("no-store");

      // 正常保存: 200 JSON ok + progress, 不缓存
      const save = await postBody(JSON.stringify({ fileId, positionSec: 8, durationSec: 30 }));
      expect(save.status).toBe(200);
      expect(save.headers.get("cache-control")).toBe("no-store");
      const saved = (await save.json()) as {
        ok: boolean;
        progress: { fileId: number; positionSec: number; durationSec: number; finished: boolean; updatedAt: number };
      };
      expect(saved.ok).toBe(true);
      expect(saved.progress.fileId).toBe(fileId);
      expect(saved.progress.positionSec).toBe(8);
      expect(saved.progress.durationSec).toBe(30);
      expect(saved.progress.finished).toBe(false);
      expect(typeof saved.progress.updatedAt).toBe("number");

      // 详情 API: files[].progress + 顶层 watched/resume
      const detailRes = await fetch(`${base}/api/item?key=ABC-001&${auth}`);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        watched: boolean;
        resume: { fileId: number; positionSec: number; durationSec: number; updatedAt: number } | null;
        files: {
          id: number;
          copyCodecs: string | null;
          hls: boolean;
          hlsReason: string | null;
          media: Record<string, unknown> | null;
          progress: { positionSec: number; durationSec: number; finished: boolean; updatedAt: number } | null;
        }[];
      };
      expect(detail.watched).toBe(false);
      expect(detail.resume).toEqual({
        fileId,
        positionSec: 8,
        durationSec: 30,
        updatedAt: saved.progress.updatedAt,
      });
      // 库文件不存在/探测不到编码时 copyCodecs 必须为 null (退回原生直连)
      expect(detail.files[0]!.copyCodecs).toBeNull();
      // 新端增量字段: 即使探测不到也明确给出 hls=false + 原因, media=null; 旧客户端可忽略
      expect(detail.files[0]!.media).toBeNull();
      expect(detail.files[0]!.hls).toBe(false);
      expect(detail.files[0]!.hlsReason).toBe("duration-unknown");
      expect(detail.files[0]!.progress).toEqual({
        positionSec: 8,
        durationSec: 30,
        finished: false,
        updatedAt: saved.progress.updatedAt,
      });

      // 列表 API: 每个 summary 也带 watched/resume
      const listRes = await fetch(`${base}/api/items?limit=10&${auth}`);
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as {
        items: { key: string; watched: boolean; resume: { fileId: number; positionSec: number } | null }[];
      };
      expect(list.items[0]!.key).toBe("ABC-001");
      expect(list.items[0]!.watched).toBe(false);
      expect(list.items[0]!.resume?.fileId).toBe(fileId);
      expect(list.items[0]!.resume?.positionSec).toBe(8);

      // 位置超过 95% 自动 finished, watched 变 true、resume 变 null
      const finishRes = await postBody(JSON.stringify({ fileId, positionSec: 29, durationSec: 30 }));
      expect(finishRes.status).toBe(200);
      expect(((await finishRes.json()) as { progress: { finished: boolean } }).progress.finished).toBe(true);
      const watchedDetail = (await (await fetch(`${base}/api/item?key=ABC-001&${auth}`)).json()) as {
        watched: boolean;
        resume: unknown;
        files: { progress: { finished: boolean } | null }[];
      };
      expect(watchedDetail.watched).toBe(true);
      expect(watchedDetail.resume).toBeNull();
      expect(watchedDetail.files[0]!.progress?.finished).toBe(true);

      // 从头重播: 显式 finished=false 且位置 0 → 已看清除
      const replayRes = await postBody(JSON.stringify({ fileId, positionSec: 0, durationSec: 30, finished: false }));
      expect(replayRes.status).toBe(200);
      expect(((await replayRes.json()) as { progress: { finished: boolean } }).progress.finished).toBe(false);
      const replayDetail = (await (await fetch(`${base}/api/item?key=ABC-001&${auth}`)).json()) as {
        watched: boolean;
        files: { progress: { finished: boolean; positionSec: number } | null }[];
      };
      expect(replayDetail.watched).toBe(false);
      expect(replayDetail.files[0]!.progress?.finished).toBe(false);
    } finally {
      await info.close();
      rt.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("远程播放页: 标记已看/未看 (条目级与单文件级)", () => {
  test("页面包含条目级与文件级切换按钮、文案、样式与 POST /playback 调用", () => {
    const html = renderLanPlayerPage("tok");
    // 条目级按钮挂在 watch-actions 里, 文件级按钮在 file-actions 里
    expect(html).toContain('toggleBtn.id = "watch-toggle-btn";');
    expect(html).toContain("file-watch-btn");
    expect(html).toContain("btn btn-ghost btn-compact");
    expect(html).toContain(".btn-compact {");
    expect(html).toContain(".watch-toggle-btn.is-on");
    expect(html).toContain(".file-watch-btn.is-on");
    // 文案: 单文件/多文件, 已看/未看
    expect(html).toContain("全部标记已看");
    expect(html).toContain("全部标记未看");
    expect(html).toContain("标记已看");
    expect(html).toContain("标记未看");
    // 实现函数与状态同步
    expect(html).toContain("function markPlaybackDuration(file)");
    expect(html).toContain("function markPlaybackState(file, watched)");
    expect(html).toContain("function itemWatchToggleLabel(files, watched)");
    expect(html).toContain("function fileWatchToggleLabel(file)");
    expect(html).toContain("function markPlaybackFile(file, watched)");
    expect(html).toContain("function toggleFileWatched(file, watched)");
    expect(html).toContain("function toggleItemWatched(watched)");
    expect(html).toContain("Promise.all(detailInfo.files.slice().map(function (file)");
    expect(html).toContain("updateDetailPlaybackUi();");
    // 文件级按钮刷新: 文案 + 按下态
    expect(html).toContain('row.querySelector(".file-watch-btn")');
    expect(html).toContain("fileWatchToggleLabel(file)");
    // 主播放按钮仍在最前: watch-actions 里 toggle 在 copy 之前, 且 toggle 不抢在首个播放按钮前
    const watchStart = html.indexOf("function renderWatchActions()");
    const watchEnd = html.indexOf("function renderFileRow(file)", watchStart);
    const watchCode = html.slice(watchStart, watchEnd);
    expect(watchCode.indexOf("box.appendChild(toggleBtn)")).toBeGreaterThan(watchCode.indexOf("box.appendChild(actionButton"));
    expect(watchCode.indexOf("box.appendChild(copyAllBtn)")).toBeGreaterThan(watchCode.indexOf("box.appendChild(toggleBtn)"));
    // 文件行操作区顺序: 播放 -> 标记 -> 复制直链
    const rowStart = html.indexOf("function renderFileRow(file)");
    const rowCode = html.slice(rowStart, html.indexOf("function renderDetail(item, files)", rowStart));
    expect(rowCode.indexOf("actions.appendChild(playBtn)")).toBeLessThan(rowCode.indexOf("actions.appendChild(watchBtn)"));
    expect(rowCode.indexOf("actions.appendChild(watchBtn)")).toBeLessThan(rowCode.indexOf("actions.appendChild(copyBtn)"));
    // 当前播放文件标记时同步节流基线, 避免旧 seek/保存定时器覆盖
    expect(html).toContain("if (playbackState.file && Number(playbackState.file.id) === Number(file.id))");
    expect(html).toContain("playbackState.lastSavedFinished = state.finished;");
    // 页面不引外网资源
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  test("markPlaybackState 纯逻辑: 时长优先级/未知回退 1/已看未看 payload", () => {
    const html = renderLanPlayerPage("tok");
    const start = html.indexOf("  function markPlaybackDuration(file) {");
    const end = html.indexOf("  function markPlaybackFile(file, watched) {", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const code = html.slice(start, end);
    const factory = new Function(
      code +
        "\nreturn { markPlaybackDuration, markPlaybackState, itemWatchToggleLabel, fileWatchToggleLabel };",
    );
    const api = factory() as {
      markPlaybackDuration: (file: unknown) => number;
      markPlaybackState: (file: unknown, watched: boolean) => { positionSec: number; durationSec: number; finished: boolean };
      itemWatchToggleLabel: (files: unknown[], watched: boolean) => string;
      fileWatchToggleLabel: (file: unknown) => string;
    };

    // 优先 file.durationSec (即使已有 progress.durationSec)
    expect(api.markPlaybackDuration({ id: 1, durationSec: 30, progress: { durationSec: 20 } })).toBe(30);
    // 没有 file.durationSec 用 progress.durationSec
    expect(api.markPlaybackDuration({ id: 1, durationSec: null, progress: { durationSec: 12 } })).toBe(12);
    // 都没有/非法时回退 1 (>0), 保证 buildPlaybackPayload 合法
    expect(api.markPlaybackDuration({ id: 1, durationSec: null, progress: null })).toBe(1);
    expect(api.markPlaybackDuration({ id: 1, durationSec: 0, progress: { durationSec: -3 } })).toBe(1);
    expect(api.markPlaybackDuration({ id: 1, durationSec: "abc", progress: { durationSec: Number.NaN } })).toBe(1);

    // 标记已看: position=duration, finished=true
    expect(api.markPlaybackState({ id: 1, durationSec: 30 }, true)).toEqual({
      positionSec: 30,
      durationSec: 30,
      finished: true,
    });
    // 未知时长: 仍发合法 durationSec=1, 位置=1
    expect(api.markPlaybackState({ id: 1, durationSec: null, progress: null }, true)).toEqual({
      positionSec: 1,
      durationSec: 1,
      finished: true,
    });
    // 标记未看: position=0, finished=false
    expect(api.markPlaybackState({ id: 1, durationSec: 30 }, false)).toEqual({
      positionSec: 0,
      durationSec: 30,
      finished: false,
    });

    // 条目级文案: 单文件不带「全部」, 多文件带「全部」
    expect(api.itemWatchToggleLabel([{ id: 1 }], false)).toBe("标记已看");
    expect(api.itemWatchToggleLabel([{ id: 1 }], true)).toBe("标记未看");
    expect(api.itemWatchToggleLabel([{ id: 1 }, { id: 2 }], false)).toBe("全部标记已看");
    expect(api.itemWatchToggleLabel([{ id: 1 }, { id: 2 }], true)).toBe("全部标记未看");
    // 文件级文案按该文件自己的 finished 状态
    expect(api.fileWatchToggleLabel({ id: 1, progress: null })).toBe("标记已看");
    expect(api.fileWatchToggleLabel({ id: 1, progress: { finished: false } })).toBe("标记已看");
    expect(api.fileWatchToggleLabel({ id: 1, progress: { finished: true } })).toBe("标记未看");
  });
});

describe("安卓选源增量字段 (阶段 1): buildFilePlaybackMeta", () => {
  const probe = parseFfprobeJson(
    JSON.stringify({
      format: { duration: "123.456" },
      streams: [
        {
          codec_type: "video",
          codec_name: "hevc",
          pix_fmt: "yuv420p10le",
          width: 1920,
          height: 1080,
          profile: "Main 10",
          level: 153,
        },
        { codec_type: "audio", codec_name: "aac", profile: "LC" },
      ],
    }),
  );
  const caps = { ffmpeg: true, ffprobe: true, transcode: true, duration: true, hls: true };

  test("从已有 probe 派生 media 与 hls, 不额外探测", () => {
    const meta = buildFilePlaybackMeta(probe, true, caps);
    expect(meta.hls).toBe(true);
    expect(meta.hlsReason).toBeNull();
    expect(meta.media).toEqual({
      videoCodec: "hevc",
      pixFmt: "yuv420p10le",
      width: 1920,
      height: 1080,
      audioCodec: "aac",
      profile: "Main 10",
      level: 153,
      audioProfile: "LC",
    });
  });

  test("HLS 不可用原因区分 ffmpeg / ffprobe / 文件丢失 / 时长未知", () => {
    const noFfmpeg = buildFilePlaybackMeta(probe, true, { ...caps, ffmpeg: false, hls: false });
    expect(noFfmpeg).toMatchObject({
      hls: false,
      hlsReason: "ffmpeg-missing",
    });
    // 已有 probe 时即使不能转码也保留真实编码, 让客户端按设备能力选原画
    expect(noFfmpeg.media?.videoCodec).toBe("hevc");
    expect(buildFilePlaybackMeta(probe, true, { ...caps, ffmpeg: true, ffprobe: false, duration: false, hls: false })).toMatchObject({
      hls: false,
      hlsReason: "ffprobe-missing",
    });
    // ffmpeg 可用但 ffprobe 不可用: transcode 仍 true, hls 必须 false
    expect(caps.transcode).toBe(true);
    const onlyFfmpeg = { ffmpeg: true, ffprobe: false, transcode: true, duration: false, hls: false };
    expect(buildFilePlaybackMeta(null, true, onlyFfmpeg).hlsReason).toBe("ffprobe-missing");
    expect(buildFilePlaybackMeta(probe, false, caps).hlsReason).toBe("file-missing");
    expect(buildFilePlaybackMeta(null, true, caps).hlsReason).toBe("duration-unknown");
  });

  test("media 为 null 时仍保留明确 hls 布尔 (旧端缺字段只能由 Android 区分)", () => {
    const meta = buildFilePlaybackMeta(null, true, caps);
    expect(meta.media).toBeNull();
    expect(meta.hls).toBe(false);
    expect(meta.hlsReason).toBe("duration-unknown");
  });
});

describe("PWA: 图标、manifest 与公开静态路由", () => {
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  test("buildLanManifest 字段齐全, start_url 带编码后的 token", () => {
    const token = generateLanToken();
    const manifest = buildLanManifest(token);
    expect(manifest.name).toBe("Kura");
    expect(manifest.short_name).toBe("Kura");
    expect(manifest.description).toBe("Kura 局域网远程播放");
    expect(manifest.lang).toBe("zh-CN");
    expect(manifest.dir).toBe("ltr");
    expect(manifest.start_url).toBe(`/?token=${encodeURIComponent(token)}`);
    expect(manifest.scope).toBe("/");
    expect(manifest.id).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.display_override).toEqual(["standalone", "minimal-ui"]);
    expect(manifest.background_color).toBe("#090B0F");
    expect(manifest.theme_color).toBe("#090B0F");
    expect(manifest.orientation).toBe("any");
    expect(manifest.icons).toEqual([
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ]);
    // 含特殊字符的 token 也必须编码, 且整个 manifest 可 JSON 序列化
    const odd = "a b&c=d/é";
    expect(buildLanManifest(odd).start_url).toBe(`/?token=${encodeURIComponent(odd)}`);
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest);
    expect(lanManifestHref(odd)).toBe(`/manifest.webmanifest?token=${encodeURIComponent(odd)}`);
  });

  test("图标是合法 PNG, 尺寸与体积合理", () => {
    const check = (icon: LanPwaIcon, size: number) => {
      const body = icon.body;
      expect(body.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      // PNG IHDR: 偏移 16 是 width, 20 是 height (大端)
      expect(body.readUInt32BE(16)).toBe(size);
      expect(body.readUInt32BE(20)).toBe(size);
      expect(body.byteLength).toBeGreaterThan(500);
      expect(body.byteLength).toBeLessThan(50 * 1024);
      expect(icon.contentType).toBe("image/png");
    };
    check(LAN_PWA_ICON_192, 192);
    check(LAN_PWA_ICON_512, 512);
    check(LAN_PWA_ICON_MASKABLE_512, 512);
    check(LAN_PWA_APPLE_TOUCH_ICON, 180);

    expect(findLanPublicAsset(LAN_ICON_192_PATH)?.body).toBe(LAN_PWA_ICON_192.body);
    expect(findLanPublicAsset(LAN_ICON_512_PATH)?.body).toBe(LAN_PWA_ICON_512.body);
    expect(findLanPublicAsset(LAN_ICON_MASKABLE_512_PATH)?.body).toBe(LAN_PWA_ICON_MASKABLE_512.body);
    expect(findLanPublicAsset(LAN_APPLE_TOUCH_ICON_PATH)?.body).toBe(LAN_PWA_APPLE_TOUCH_ICON.body);
    expect(findLanPublicAsset(LAN_SW_PATH)?.body.toString("utf8")).toBe(LAN_SW_JS);
  });

  test("公开静态资产只认精确常量路径, 不做前缀开放", () => {
    for (const path of [LAN_ICON_192_PATH, LAN_ICON_512_PATH, LAN_ICON_MASKABLE_512_PATH, LAN_APPLE_TOUCH_ICON_PATH]) {
      const asset = findLanPublicAsset(path);
      expect(asset?.contentType).toBe("image/png");
      expect(asset?.cacheControl).toBe(LAN_PWA_ICON_CACHE_CONTROL);
    }
    const sw = findLanPublicAsset(LAN_SW_PATH);
    expect(sw?.contentType).toBe("application/javascript; charset=utf-8");
    expect(sw?.cacheControl).toBe(LAN_SW_CACHE_CONTROL);
    // sw 不缓存任何东西
    expect(LAN_SW_JS).toContain("skipWaiting");
    expect(LAN_SW_JS).toContain("clients.claim");
    expect(LAN_SW_JS).not.toContain("caches.open");
    expect(LAN_SW_JS).not.toContain("cache.put");

    expect(findLanPublicAsset("/icons/")).toBeNull();
    expect(findLanPublicAsset("/icons/icon-192.png/")).toBeNull();
    expect(findLanPublicAsset("/icons/icon-192.png/extra")).toBeNull();
    expect(findLanPublicAsset("/icons/other.png")).toBeNull();
    expect(findLanPublicAsset("/sw.js/")).toBeNull();
    expect(findLanPublicAsset("/sw.js?x=1")).toBeNull();
    expect(findLanPublicAsset("/manifest.webmanifest")).toBeNull();
    expect(findLanPublicAsset("/constructor")).toBeNull();
    expect(findLanPublicAsset("/api/items")).toBeNull();
    expect(classifyLanRoute("/manifest.webmanifest")).toEqual({ name: "manifest" });
    expect(classifyLanRoute("/sw.js")).toEqual({ name: "not-found" });
    expect(classifyLanRoute("/icons/icon-192.png")).toEqual({ name: "not-found" });
  });

  test("服务端宿主页面用服务端口径说明; 桌面内嵌保持电脑端原文", () => {
    const desktop = renderLanPlayerPage("tok");
    expect(desktop).toContain("只读访问电脑端 Kura 媒体库，退出电脑端即断开。");

    const server = renderLanPlayerPage("tok", "server");
    expect(server).toContain("只读访问 Kura 媒体库，服务端关闭即断开。");
    expect(server).not.toContain("电脑端");
    expect(server).not.toContain("__MANIFEST_HREF__");
    expect(server).toContain(`<link rel="manifest" href="/manifest.webmanifest?token=tok">`);
  });

  test("页头含 manifest/meta/图标, 且只在安全上下文注册 Service Worker", () => {
    const token = generateLanToken();
    const html = renderLanPlayerPage(token);
    expect(html).not.toContain("__MANIFEST_HREF__");
    expect(html).toContain(`<link rel="manifest" href="/manifest.webmanifest?token=${encodeURIComponent(token)}">`);
    expect(html).toContain('<meta name="theme-color" content="#090B0F">');
    expect(html).toContain('<meta name="application-name" content="Kura">');
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes">');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Kura">');
    expect(html).toContain('<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">');
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png">');
    // 品牌块用现有 Kura 图标 (桌面 rail 与移动 m-brand 两处), 不再用字母 K 占位
    expect((html.match(/class="brand-mark"/g) ?? []).length).toBe(2);
    expect(html).toContain('<img class="brand-mark" src="/icons/icon-192.png" width="40" height="40" alt="" aria-hidden="true">');
    expect(html).toContain('<img class="brand-mark" src="/icons/icon-192.png" width="36" height="36" alt="" aria-hidden="true">');
    expect(html).not.toContain('<span class="brand-mark"');
    expect(html).not.toContain('>K</span>');
    // 图标来自公开 PWA 资产 (无外网资源)
    expect(html).toContain(".m-brand .brand-mark { width: 36px; height: 36px; border-radius: 10px; }");
    // 没有旧的空 data: icon 占位
    expect(html).not.toContain('rel="icon" href="data:,"');
    // standalone 样式与安全上下文判断
    expect(html).toContain("@media (display-mode: standalone)");
    expect(html).toContain('navigator.serviceWorker.register("/sw.js")');
    expect(html).toContain('location.protocol === "https:"');
    // token 里的特殊字符会被 HTML 转义, 不会打破属性
    const escaped = renderLanPlayerPage('a"b&c');
    expect(escaped).toContain('href="/manifest.webmanifest?token=a%22b%26c"');
  });

  test("手机播放器含横屏按钮与提示胶囊, 桌面隐藏、手机显示", () => {
    const html = renderLanPlayerPage("tok");
    expect(html).toContain('id="landscape-btn"');
    expect(html).toContain('aria-label="横屏播放"');
    expect(html).toContain('id="fs-btn"');
    expect(html).toContain('id="player-hint"');
    // 桌面默认隐藏, 900px 以下以 inline-flex 出现
    expect(html).toContain("#landscape-btn { display: none; }");
    expect(html).toContain("#landscape-btn { display: inline-flex; }");
    // 全屏与横屏提示逻辑: 锁定失败有提示、退出全屏解锁
    expect(html).toContain("LANDSCAPE_HINT");
    expect(html).toContain("screen.orientation.unlock");
    expect(html).toContain("fullscreenchange");
    expect(html).toContain("webkitfullscreenchange");
    expect(html).toContain("env(safe-area-inset-bottom)");
  });

  test("手机播放器含手势层与沉浸式控制层 (VidHub 风格)", () => {
    const html = renderLanPlayerPage("tok");
    // 手势层在 video 之后、stage-top 之前 (video 之上、控件之下)
    expect(html).toContain('id="gesture-layer"');
    expect(html).toContain('.gesture-layer {');
    expect(html).toContain("touch-action: none");
    expect(html.indexOf('id="gesture-layer"')).toBeGreaterThan(html.indexOf('id="player"'));
    expect(html.indexOf('id="gesture-layer"')).toBeLessThan(html.indexOf('class="stage-top"'));
    // HUD 标记与样式
    expect(html).toContain('id="seek-hud"');
    expect(html).toContain('id="seek-hud-time"');
    expect(html).toContain('id="seek-hud-total"');
    expect(html).toContain('id="seek-hud-delta"');
    expect(html).toContain(".seek-hud.is-fading");
    expect(html).toContain("font-variant-numeric: tabular-nums");
    // 自动隐藏类与过渡
    expect(html).toContain(".stage.controls-hidden .stage-top");
    expect(html).toContain(".stage.controls-hidden .controls");
    expect(html).toContain("pointer-events: none;");
    // 画面单击不再直接绑视频点击暂停, 改由手势层统一
    expect(html).not.toContain('player.addEventListener("click", togglePlay)');
    // 手势实现与常量标记
    expect(html).toContain("CONTROLS_AUTOHIDE_MS = 3000");
    expect(html).toContain("TAP_TOGGLE_DELAY_MS = 280");
    expect(html).toContain("SCRUB_SEEK_SPAN_SEC = 180");
    expect(html).toContain("SCRUB_DRAG_THRESHOLD_PX = 10");
    expect(html).toContain("HUD_FADE_MS = 250");
    expect(html).toContain("function computeScrubTarget");
    expect(html).toContain("function classifyDragAxis");
    expect(html).toContain("resetStageGestures");
    expect(html).toContain("onStageTap");
    expect(html).toContain("finishGestureScrub");
    // 横拖在缓冲内仍复用既有 seekTo; 不引入外网资源
    expect(html).toContain("seekTo(target, wasPlaying)");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  test("本地 HTTP 静态资产无 token 可达, manifest 与其它路由仍要求 token", async () => {
    const token = generateLanToken();
    // 这些请求要么只碰固定常量, 要么在鉴权阶段被挡下, 不会碰 DB, 用最小桩即可
    const rt = { db: { all: () => [], get: () => null } } as never;
    const info = await startLanServer(rt, { token, port: 48626, portAttempts: 1, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${info.port}`;

      for (const [path, size] of [
        [LAN_ICON_192_PATH, 192],
        [LAN_ICON_512_PATH, 512],
        [LAN_ICON_MASKABLE_512_PATH, 512],
        [LAN_APPLE_TOUCH_ICON_PATH, 180],
      ] as const) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/png");
        expect(res.headers.get("cache-control")).toBe(LAN_PWA_ICON_CACHE_CONTROL);
        const body = Buffer.from(await res.arrayBuffer());
        expect(body.byteLength).toBe(Number(res.headers.get("content-length")));
        expect(body.byteLength).toBeGreaterThan(500);
        expect(body.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
        expect(body.readUInt32BE(16)).toBe(size);
        expect(body.readUInt32BE(20)).toBe(size);

        const headRes = await fetch(`${base}${path}`, { method: "HEAD" });
        expect(headRes.status).toBe(200);
        expect(headRes.headers.get("content-length")).toBe(String(body.byteLength));
        expect((await headRes.arrayBuffer()).byteLength).toBe(0);

        const postRes = await fetch(`${base}${path}`, { method: "POST" });
        expect(postRes.status).toBe(405);
      }

      const sw = await fetch(`${base}${LAN_SW_PATH}`);
      expect(sw.status).toBe(200);
      expect(sw.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      expect(sw.headers.get("cache-control")).toBe(LAN_SW_CACHE_CONTROL);
      expect(await sw.text()).toBe(LAN_SW_JS);
      const swHead = await fetch(`${base}${LAN_SW_PATH}`, { method: "HEAD" });
      expect(swHead.status).toBe(200);
      expect(swHead.headers.get("content-length")).toBe(String(Buffer.byteLength(LAN_SW_JS, "utf8")));
      expect((await swHead.arrayBuffer()).byteLength).toBe(0);
      expect((await fetch(`${base}${LAN_SW_PATH}`, { method: "POST" })).status).toBe(405);

      // 未列出的路径不能因为「在公开静态分流附近」被放开
      expect((await fetch(`${base}/icons/other.png`)).status).toBe(404);
      expect((await fetch(`${base}/icons/icon-192.png/extra`)).status).toBe(404);
      expect((await fetch(`${base}${LAN_SW_PATH}/x`)).status).toBe(404);

      // manifest 带 token: 无 / 错 token 一律 404, 正确 token 才给合法 JSON
      expect((await fetch(`${base}/manifest.webmanifest`)).status).toBe(404);
      expect((await fetch(`${base}/manifest.webmanifest?token=wrong`)).status).toBe(404);
      const manifestRes = await fetch(`${base}/manifest.webmanifest?token=${encodeURIComponent(token)}`);
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("content-type")).toBe(LAN_MANIFEST_CONTENT_TYPE);
      expect(manifestRes.headers.get("cache-control")).toBe(LAN_MANIFEST_CACHE_CONTROL);
      const manifest = (await manifestRes.json()) as LanWebManifest;
      expect(manifest.name).toBe("Kura");
      expect(manifest.display).toBe("standalone");
      expect(manifest.start_url).toBe(`/?token=${encodeURIComponent(token)}`);
      expect(manifest.icons.map((icon) => icon.src)).toEqual([
        LAN_ICON_192_PATH,
        LAN_ICON_512_PATH,
        LAN_ICON_MASKABLE_512_PATH,
      ]);
      const manifestHead = await fetch(`${base}/manifest.webmanifest?token=${encodeURIComponent(token)}`, {
        method: "HEAD",
      });
      expect(manifestHead.status).toBe(200);
      expect(Number(manifestHead.headers.get("content-length"))).toBeGreaterThan(0);
      expect((await manifestHead.arrayBuffer()).byteLength).toBe(0);

      // 其它 API 无 token 仍 404, 路由存在性不泄漏
      expect((await fetch(`${base}/api/items`)).status).toBe(404);
      expect((await fetch(`${base}/api/libraries`)).status).toBe(404);
      expect((await fetch(`${base}/api/item?key=ABC-123`)).status).toBe(404);
      expect((await fetch(`${base}/api/facets`)).status).toBe(404);
      expect((await fetch(`${base}/api/capabilities`)).status).toBe(404);

      // 页面本身仍要 token; 带 token 时 manifest 链接里有当前 token
      expect((await fetch(`${base}/`)).status).toBe(404);
      const page = await fetch(`${base}/?token=${encodeURIComponent(token)}`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain(`<link rel="manifest" href="/manifest.webmanifest?token=${encodeURIComponent(token)}">`);
      expect(html).not.toContain("__MANIFEST_HREF__");
      // CSP 不能把 /sw.js 的注册挡掉
      expect(page.headers.get("content-security-policy")).toContain("worker-src 'self'");
    } finally {
      await info.close();
    }
  });
});

/* ---------------- 真实 LAN 路由集成 (本机 ffmpeg/ffprobe) ---------------- */

const hasTools = (() => {
  const caps = transcodeCapabilities();
  return caps.ffmpeg && caps.ffprobe;
})();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeVideo(outPath: string, args: string[]): boolean {
  const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, outPath], {
    encoding: "utf8",
  });
  return made.status === 0;
}

async function writeBuffer(path: string, body: Buffer): Promise<void> {
  await writeFile(path, body);
}

function ffprobeJson(path: string, args: string[]): any {
  const out = spawnSync("ffprobe", ["-v", "error", ...args, "-of", "json", path], { encoding: "utf8" });
  if (out.status !== 0) return null;
  try {
    return JSON.parse(out.stdout);
  } catch {
    return null;
  }
}

function audioPackets(path: string): { pts: number; dts: number; dur: number }[] {
  const out = spawnSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "a:0", "-show_entries", "packet=pts_time,dts_time,duration_time", "-of", "csv=p=0", path],
    { encoding: "utf8" },
  );
  const rows: { pts: number; dts: number; dur: number }[] = [];
  for (const line of out.stdout.split(/\r?\n/)) {
    const parts = line.split(",");
    if (parts.length < 3) continue;
    const pts = Number(parts[0]);
    const dts = Number(parts[1]);
    const dur = Number(parts[2]);
    if (!Number.isFinite(pts) || !Number.isFinite(dts) || !Number.isFinite(dur)) continue;
    rows.push({ pts, dts, dur });
  }
  return rows;
}

function videoDtsRegressions(path: string): number {
  const out = spawnSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=dts_time", "-of", "csv=p=0", path],
    { encoding: "utf8" },
  );
  const dts: number[] = [];
  for (const line of out.stdout.split(/\r?\n/)) {
    const first = line.split(",")[0]?.trim() ?? "";
    if (!first) continue;
    const n = Number(first);
    if (Number.isFinite(n)) dts.push(n);
  }
  let regressions = 0;
  for (let i = 1; i < dts.length; i += 1) {
    if (dts[i]! < dts[i - 1]! - 1e-6) regressions += 1;
  }
  return regressions;
}

function audioBoundaryMetrics(path: string): { packets: number; dtsRegressions: number; maxOverlap: number; maxGap: number } {
  const packets = audioPackets(path);
  let dtsRegressions = 0;
  let maxOverlap = 0;
  let maxGap = 0;
  for (let i = 1; i < packets.length; i += 1) {
    const prev = packets[i - 1]!;
    const cur = packets[i]!;
    if (cur.dts < prev.dts - 1e-6) dtsRegressions += 1;
    const prevEnd = prev.dts + prev.dur;
    const overlap = prevEnd - cur.dts;
    if (overlap > maxOverlap) maxOverlap = overlap;
    const gap = cur.dts - prevEnd;
    if (gap > maxGap) maxGap = gap;
  }
  return { packets: packets.length, dtsRegressions, maxOverlap, maxGap };
}

async function setupOne(root: string, number: string, ffmpegArgs: string[], ext = "mp4") {
  const rt = await openRuntime({ dataDir: join(root, "data") });
  const movies = join(root, "movies");
  const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
  const dir = join(movies, number);
  await mkdir(dir, { recursive: true });
  const videoPath = join(dir, `${number}.${ext}`);
  const ok = makeVideo(videoPath, ffmpegArgs);
  if (!ok) {
    rt.close();
    return null;
  }
  rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, "片一"]);
  rt.db.run(
    "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
    [videoPath, library.id, number, 1024, 1],
  );
  const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", [number])!.id;
  const token = generateLanToken();
  const info = await startLanServer(rt, { token, port: 48627, portAttempts: 1, host: "127.0.0.1" });
  return { rt, info, base: `http://127.0.0.1:${info.port}`, auth: `token=${encodeURIComponent(token)}`, fileId };
}

async function fetchSegment(base: string, fileId: number, auth: string, index: number, init?: RequestInit) {
  const started = Date.now();
  const res = await fetch(`${base}/hls/${fileId}/seg/${index}.ts?${auth}`, init);
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, body, ms: Date.now() - started };
}

describe("连续 HLS 集成 (真实 LAN 路由)", () => {
  let root: string | null = null;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-hls-continuous-"));
  });

  afterEach(async () => {
    configureHlsIdleCleanup(null);
    resetLanTranscodeCache();
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  test("回归: 24000/1001 + 48kHz AAC 连续取段音频 DTS 无倒退/无重叠, 单会话 spawn=1, 实际 EXTINF/尾段", async () => {
    if (!hasTools) return;
    const setup = await setupOne(root!, "HLS-240", [
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24000/1001:duration=20",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=20",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
      "-c:a", "aac", "-b:a", "128k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      const playlistRes = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}`);
      expect(playlistRes.status).toBe(200);
      const playlist = await playlistRes.text();
      expect(playlist).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
      expect(playlist).toContain("#EXT-X-ENDLIST");
      expect(playlist).toContain("#EXT-X-TARGETDURATION:2");
      const extinfs = playlist.split("\n").filter((l) => l.startsWith("#EXTINF:"));
      expect(extinfs.length).toBe(10);
      for (const line of extinfs) expect(Number(line.slice(8, -1))).toBeCloseTo(2.002, 3);

      const bodies: Buffer[] = [];
      const times: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const seg = await fetchSegment(base, fileId, auth, i);
        expect(seg.status).toBe(200);
        expect(seg.body[0]).toBe(0x47);
        bodies.push(seg.body);
        times.push(seg.ms);
        await writeBuffer(join(root!, `seg${i}.ts`), seg.body);
      }
      // 顺序播放只复用 1 个 ffmpeg 编码会话 (改前逐段 spawn), 且后段命中缓存很快
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(1);
      expect(times[1]!).toBeLessThan(1000);
      const all = Buffer.concat(bodies);
      await writeBuffer(join(root!, "all.ts"), all);
      const metrics = audioBoundaryMetrics(join(root!, "all.ts"));
      expect(metrics.packets).toBeGreaterThan(900);
      // 改前逐段独立编码: 音频 DTS 倒退 5 次、最大重叠 ~32ms; 连续单会话后应为 0/≈0
      expect(metrics.dtsRegressions).toBe(0);
      expect(metrics.maxOverlap).toBeLessThan(0.002);
      expect(metrics.maxGap).toBeLessThan(0.002);
      expect(videoDtsRegressions(join(root!, "all.ts"))).toBe(0);

      // 每段视频起点落在绝对时间轴 1.4 + i*2.002, 音视频起点偏差有界, 尾段可播且有画面
      for (let i = 0; i < 10; i += 1) {
        const segPath = join(root!, `seg${i}.ts`);
        const streams = ffprobeJson(segPath, ["-show_entries", "stream=codec_type,start_time"]);
        const video = streams.streams.find((s: any) => s.codec_type === "video");
        const audio = streams.streams.find((s: any) => s.codec_type === "audio");
        expect(video).toBeTruthy();
        expect(audio).toBeTruthy();
        expect(Math.abs(Number(video.start_time) - (HLS_TS_BASE_OFFSET_SEC + i * 2.002))).toBeLessThan(0.08);
        expect(Math.abs(Number(audio.start_time) - Number(video.start_time))).toBeLessThan(0.15);
        const vPackets = ffprobeJson(segPath, ["-select_streams", "v:0", "-show_entries", "packet=pts_time"]);
        expect(vPackets.packets.length).toBeGreaterThan(30);
      }
      // 拼接后整体视频帧数完整 (20s * 23.976 ≈ 480 帧)
      const allVideo = ffprobeJson(join(root!, "all.ts"), ["-select_streams", "v:0", "-show_entries", "packet=pts_time"]);
      expect(allVideo.packets.length).toBe(480);
      const tail = ffprobeJson(join(root!, "seg9.ts"), ["-show_entries", "format=duration"]);
      expect(Number(tail.format.duration)).toBeGreaterThan(1.8);
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 30_000);

  test("重封装/仅转音频/无音轨/长 GOP: 实际关键帧与时间轴, 保留可播降级", async () => {
    if (!hasTools) return;
    const rt = await openRuntime({ dataDir: join(root!, "data") });
    const movies = join(root!, "movies");
    const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
    const token = generateLanToken();
    const info = await startLanServer(rt, { token, port: 48628, portAttempts: 1, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${info.port}`;
    const auth = `token=${encodeURIComponent(token)}`;
    const add = async (number: string, args: string[]): Promise<number | null> => {
      const dir = join(movies, number);
      await mkdir(dir, { recursive: true });
      const videoPath = join(dir, `${number}.mp4`);
      if (!makeVideo(videoPath, args)) return null;
      rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, "片一"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [videoPath, library.id, number, 1024, 1],
      );
      return rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", [number])!.id;
    };
    try {
      // 1) remux: H.264/AAC, 1s GOP → 按关键帧分组 ~2s 段, 不重编码
      const remuxId = await add("HLS-REMUX", [
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=10",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24",
        "-c:a", "aac", "-b:a", "96k", "-ac", "2",
      ]);
      if (remuxId !== null) {
        const pl = await (await fetch(`${base}/hls/${remuxId}/index.m3u8?${auth}`)).text();
        expect(pl).toContain("#EXT-X-TARGETDURATION:2");
        const extinfs = pl.split("\n").filter((l) => l.startsWith("#EXTINF:"));
        expect(extinfs.length).toBe(5); // 2 * 5
        for (const line of extinfs) expect(Number(line.slice(8, -1))).toBeCloseTo(2, 1);
        const segs: Buffer[] = [];
        for (let i = 0; i < 5; i += 1) {
          const seg = await fetchSegment(base, remuxId, auth, i);
          expect(seg.status).toBe(200);
          segs.push(seg.body);
          await writeBuffer(join(root!, `remux${i}.ts`), seg.body);
        }
        expect(hlsSchedulerSnapshot().spawnedJobs).toBe(1);
        await writeBuffer(join(root!, "remux-all.ts"), Buffer.concat(segs));
        const metrics = audioBoundaryMetrics(join(root!, "remux-all.ts"));
        expect(metrics.packets).toBeGreaterThan(100);
        expect(metrics.dtsRegressions).toBe(0);
        expect(metrics.maxOverlap).toBeLessThan(0.002);
        const codecs = ffprobeJson(join(root!, "remux0.ts"), ["-show_entries", "stream=codec_name"]);
        expect(codecs.streams.map((s: any) => s.codec_name).sort()).toEqual(["aac", "h264"]);
      }

      // 2) audio-only: H.264 + AC3 → 视频复制, 音频转 AAC
      const audioId = await add("HLS-AUDIO", [
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=8",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24",
        "-c:a", "ac3", "-b:a", "128k", "-ac", "2",
      ]);
      if (audioId !== null) {
        const pl = await (await fetch(`${base}/hls/${audioId}/index.m3u8?${auth}`)).text();
        expect(pl.split("\n").filter((l) => l.startsWith("#EXTINF:")).length).toBe(4);
        const seg0 = await fetchSegment(base, audioId, auth, 0);
        expect(seg0.status).toBe(200);
        await writeBuffer(join(root!, "audio0.ts"), seg0.body);
        const codecs = ffprobeJson(join(root!, "audio0.ts"), ["-show_entries", "stream=codec_name"]);
        expect(codecs.streams.map((s: any) => s.codec_name).sort()).toEqual(["aac", "h264"]);
        const metrics = audioBoundaryMetrics(join(root!, "audio0.ts"));
        expect(metrics.dtsRegressions).toBe(0);
      }

      // 3) 无音轨: 视频可播, 不因缺音频流失败
      const silentId = await add("HLS-SILENT", [
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=8",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48",
      ]);
      if (silentId !== null) {
        const pl = await (await fetch(`${base}/hls/${silentId}/index.m3u8?${auth}`)).text();
        const count = pl.split("\n").filter((l) => l.startsWith("#EXTINF:")).length;
        expect(count).toBe(4);
        const s0 = await fetchSegment(base, silentId, auth, 0);
        const s1 = await fetchSegment(base, silentId, auth, 1);
        expect(s0.status).toBe(200);
        expect(s1.status).toBe(200);
        await writeBuffer(join(root!, "silent1.ts"), s1.body);
        const streams = ffprobeJson(join(root!, "silent1.ts"), ["-show_entries", "stream=codec_type"]);
        expect(streams.streams.filter((s: any) => s.codec_type === "audio").length).toBe(0);
        const vp = ffprobeJson(join(root!, "silent1.ts"), ["-select_streams", "v:0", "-show_entries", "packet=pts_time"]);
        expect(vp.packets.length).toBeGreaterThan(40);
      }

      // 4) 长 GOP (10s): 复制单段 10s 超过 4s 上限 → 回退 2s 全转码 (可播且跳转粒度一致)
      const longGopId = await add("HLS-LONGGOP", [
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=17",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=17",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "240", "-keyint_min", "240", "-sc_threshold", "0",
        "-c:a", "aac", "-b:a", "96k", "-ac", "2",
      ]);
      if (longGopId !== null) {
        const pl = await (await fetch(`${base}/hls/${longGopId}/index.m3u8?${auth}`)).text();
        expect(pl).toContain("#EXT-X-TARGETDURATION:2");
        const extinfs = pl.split("\n").filter((l) => l.startsWith("#EXTINF:"));
        expect(extinfs.length).toBe(9);
        for (let i = 0; i < 8; i += 1) expect(Number(extinfs[i]!.slice(8, -1))).toBeCloseTo(2, 1);
        expect(Number(extinfs[8]!.slice(8, -1))).toBeCloseTo(1, 1);
        const s0 = await fetchSegment(base, longGopId, auth, 0);
        const s1 = await fetchSegment(base, longGopId, auth, 1);
        expect(s0.status).toBe(200);
        expect(s1.status).toBe(200);
        await writeBuffer(join(root!, "long1.ts"), s1.body);
        const streams = ffprobeJson(join(root!, "long1.ts"), ["-show_entries", "stream=codec_type,start_time"]);
        const video = streams.streams.find((s: any) => s.codec_type === "video");
        expect(Math.abs(Number(video.start_time) - (HLS_TS_BASE_OFFSET_SEC + 2))).toBeLessThan(0.05);
        const vp = ffprobeJson(join(root!, "long1.ts"), ["-select_streams", "v:0", "-show_entries", "packet=pts_time"]);
        expect(vp.packets.length).toBeGreaterThan(40);
      }
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 40_000);

  test("跳转/暂停重建/取消: 非零起点绝对时间轴不偏移, 断连立即释放, 缓存不混用", async () => {
    if (!hasTools) return;
    const setup = await setupOne(root!, "HLS-SEEK", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24000/1001:duration=30",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=30",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      const pl = await (await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}`)).text();
      const count = pl.split("\n").filter((l) => l.startsWith("#EXTINF:")).length;
      expect(count).toBe(15); // 30.03s / 2.002 ≈ 15 段
      const seg0 = await fetchSegment(base, fileId, auth, 0);
      expect(seg0.status).toBe(200);
      // 直接跳到第 5 段 (非零起点重建/续写): TS 视频起点必须是全局绝对时间 1.4 + 5*2.002
      const beforeJump = hlsSchedulerSnapshot().spawnedJobs;
      const seg5 = await fetchSegment(base, fileId, auth, 5);
      expect(seg5.status).toBe(200);
      await writeBuffer(join(root!, "seek5.ts"), seg5.body);
      const streams = ffprobeJson(join(root!, "seek5.ts"), ["-show_entries", "stream=codec_type,start_time"]);
      const video = streams.streams.find((s: any) => s.codec_type === "video");
      expect(Math.abs(Number(video.start_time) - (HLS_TS_BASE_OFFSET_SEC + 5 * 2.002))).toBeLessThan(0.1);
      expect(seg5.body.equals(seg0.body)).toBe(false);

      // 同段重复请求命中缓存, 不 spawn 新会话
      const spawnAfter5 = hlsSchedulerSnapshot().spawnedJobs;
      const seg5Again = await fetchSegment(base, fileId, auth, 5);
      expect(seg5Again.body.equals(seg5.body)).toBe(true);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(spawnAfter5);
      expect(spawnAfter5).toBeGreaterThanOrEqual(beforeJump);

      // 暂停/空闲后重建: reset 清缓存/会话, 请求第 2 段重新建会话, 仍是绝对时间轴
      resetLanTranscodeCache();
      const seg2 = await fetchSegment(base, fileId, auth, 2);
      expect(seg2.status).toBe(200);
      await writeBuffer(join(root!, "seek2.ts"), seg2.body);
      const streams2 = ffprobeJson(join(root!, "seek2.ts"), ["-show_entries", "stream=codec_type,start_time"]);
      const video2 = streams2.streams.find((s: any) => s.codec_type === "video");
      expect(Math.abs(Number(video2.start_time) - (HLS_TS_BASE_OFFSET_SEC + 2 * 2.002))).toBeLessThan(0.1);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(1);

      // 取消等待中的分片请求: 断连立即 stop 子进程并释放等待者, 不挂起
      resetLanTranscodeCache();
      const controller = new AbortController();
      const aborted = fetchSegment(base, fileId, auth, 4, { signal: controller.signal }).catch((err) => ({
        status: 0,
        body: Buffer.alloc(0),
        ms: 0,
        aborted: String(err?.name ?? err),
      }));
      controller.abort();
      const result = await aborted;
      expect(result.status === 0 || result.status === 503).toBe(true);
      await sleep(250);
      const snap = hlsSchedulerSnapshot();
      expect(snap.active).toBe(0);
      expect(snap.sessions?.every((s) => s.waiting === 0) ?? true).toBe(true);
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 40_000);

  test("跨预取/缓存窗口: 50 段顺序取段 spawn 仍为 1, LRU<=48, 淘汰后按绝对时间轴重建", async () => {
    if (!hasTools) return;
    const setup = await setupOne(root!, "HLS-WINDOW", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10:duration=100",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=100",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "40",
      "-c:a", "aac", "-b:a", "64k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      const pl = await (await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}`)).text();
      const count = pl.split("\n").filter((l) => l.startsWith("#EXTINF:")).length;
      expect(count).toBe(50);
      for (let i = 0; i < count; i += 1) {
        const seg = await fetchSegment(base, fileId, auth, i);
        expect(seg.status).toBe(200);
        expect(seg.body[0]).toBe(0x47);
        const snap = hlsSchedulerSnapshot();
        expect(snap.cachedEntries).toBeLessThanOrEqual(HLS_SEGMENT_CACHE_MAX_ENTRIES);
        expect(snap.cachedBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
        expect(snap.active).toBeLessThanOrEqual(MAX_CONCURRENT_HLS_SEGMENTS);
      }
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(1);
      // 第 0 段已被 LRU 淘汰: 回拖需要重建会话, 但绝对时间轴仍从 1.4 开始 (不混用/不偏移)
      const before = hlsSchedulerSnapshot().spawnedJobs;
      const seg0 = await fetchSegment(base, fileId, auth, 0);
      expect(seg0.status).toBe(200);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(before + 1);
      await writeBuffer(join(root!, "window0.ts"), seg0.body);
      const streams = ffprobeJson(join(root!, "window0.ts"), ["-show_entries", "stream=codec_type,start_time"]);
      const video = streams.streams.find((s: any) => s.codec_type === "video");
      expect(Math.abs(Number(video.start_time) - HLS_TS_BASE_OFFSET_SEC)).toBeLessThan(0.1);
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 60_000);

  test("并发有界/关服释放: 活动会话<=4, 关服后等待者与进程全回收; HEAD 不启动转码", async () => {
    if (!hasTools) return;
    const rt = await openRuntime({ dataDir: join(root!, "data") });
    const movies = join(root!, "movies");
    const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
    const token = generateLanToken();
    const info = await startLanServer(rt, { token, port: 48629, portAttempts: 1, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${info.port}`;
    const auth = `token=${encodeURIComponent(token)}`;
    const ids: number[] = [];
    try {
      const template = join(root!, "template.mp4");
      const made = makeVideo(template, [
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=8",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
        "-c:a", "aac", "-b:a", "64k", "-ac", "2",
      ]);
      if (!made) return;
      const bytes = await readFile(template);
      for (let i = 0; i < 5; i += 1) {
        const number = `HLS-CONC-${i}`;
        const dir = join(movies, number);
        await mkdir(dir, { recursive: true });
        const videoPath = join(dir, `${number}.mp4`);
        await writeFile(videoPath, bytes);
        rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, "片一"]);
        rt.db.run(
          "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
          [videoPath, library.id, number, 1024, 1],
        );
        ids.push(rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", [number])!.id);
      }
      // HEAD playlist / HEAD segment 都不启动转码
      expect((await fetch(`${base}/hls/${ids[0]}/index.m3u8?${auth}`, { method: "HEAD" })).status).toBe(200);
      expect((await fetch(`${base}/hls/${ids[0]}/seg/0.ts?${auth}`, { method: "HEAD" })).status).toBe(200);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(0);
      expect(hlsSchedulerSnapshot().active).toBe(0);

      // 5 个文件同时请求首段: 活动会话绝不超过上限 4; 超出者要么排队复用要么 503 不挂起
      let peakActive = 0;
      const poll = setInterval(() => {
        peakActive = Math.max(peakActive, hlsSchedulerSnapshot().active);
      }, 5);
      const results = await Promise.all(ids.map((id) => fetchSegment(base, id, auth, 0)));
      clearInterval(poll);
      expect(peakActive).toBeLessThanOrEqual(MAX_CONCURRENT_HLS_SEGMENTS);
      for (const r of results) expect([200, 503]).toContain(r.status);
      // 失败的并发请求在名额释放后重试可成功
      for (let i = 0; i < ids.length; i += 1) {
        if (results[i]!.status === 503) {
          const retry = await fetchSegment(base, ids[i]!, auth, 0);
          expect(retry.status).toBe(200);
        }
      }
      // 关服: 等待者/会话/定时器全部释放, 不留下挂起的 promise
      const body = await fetch(`${base}/hls/${ids[0]}/index.m3u8?${auth}`);
      await body.text();
      expect(hlsSchedulerSnapshot().active).toBeGreaterThanOrEqual(1);
      await info.close();
      const snap = hlsSchedulerSnapshot();
      expect(snap.active).toBe(0);
      expect(snap.jobs.length).toBe(0);
    } finally {
      await info.close().catch(() => {});
      resetLanTranscodeCache();
      rt.close();
    }
  }, 40_000);
});


describe("阶段 3: HLS 续播起点提示与网页 copy 冷启动 (真实 LAN 路由)", () => {
  let root: string | null = null;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-stage3-"));
  });

  afterEach(async () => {
    delete process.env.KURA_FFMPEG;
    delete process.env.KURA_TOOL_LOG;
    resetLanTranscodeCache();
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  test("HLS playlist start 提示: 从覆盖目标的段开始预取, 不预取片头/不缩短 VOD/不额外起进程", async () => {
    if (!hasTools) return;
    const setup = await setupOne(root!, "HLS-HINT", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24000/1001:duration=30",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=30",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      const expectedExtinf = 15; // 30.03s / 2.002 ≈ 15 段
      // 13s 落在第 6 段 (2.002*6=12.012 .. 14.014)
      const plRes = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&start=13`);
      expect(plRes.status).toBe(200);
      const playlist = await plRes.text();
      // 播放列表仍是完整 VOD 时间轴 (不缩短/不加偏移)
      expect(playlist).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
      expect(playlist).toContain("#EXT-X-MEDIA-SEQUENCE:0");
      expect(playlist.split("\n").filter((l) => l.startsWith("#EXTINF:")).length).toBe(expectedExtinf);
      expect(playlist).toContain(`seg/0.ts?token=${encodeURIComponent(plRes.url ? new URL(plRes.url).searchParams.get("token") ?? "" : "")}`);
      expect(playlist).toContain("seg/14.ts");
      // 只起 1 个会话, 从第 6 段开始 (不是 0), 预取 6..13 (8 段)
      const snap = hlsSchedulerSnapshot();
      expect(snap.spawnedJobs).toBe(1);
      expect(snap.jobs.length).toBe(1);
      expect(snap.jobs[0]!.index).toBe(6);
      expect(snap.sessions?.[0]?.startIndex).toBe(6);
      for (let i = 0; i < 200; i += 1) {
        if (hlsSchedulerSnapshot().cachedEntries >= 8) break;
        await sleep(100);
      }
      const cached = hlsSchedulerSnapshot();
      expect(cached.cachedEntries).toBeGreaterThanOrEqual(8);
      // 片头 0..5 没有被预取 (最多只可能有 6..13 八段)
      expect(cached.cachedEntries).toBeLessThan(expectedExtinf);
      expect(cached.spawnedJobs).toBe(1);
      // 取第 6 段: 绝对时间轴仍是 1.4 + 6*2.002
      const seg6 = await fetchSegment(base, fileId, auth, 6);
      expect(seg6.status).toBe(200);
      await writeBuffer(join(root!, "hint6.ts"), seg6.body);
      const streams = ffprobeJson(join(root!, "hint6.ts"), ["-show_entries", "stream=codec_type,start_time"]);
      const video = streams.streams.find((s: any) => s.codec_type === "video");
      expect(Math.abs(Number(video.start_time) - (HLS_TS_BASE_OFFSET_SEC + 6 * 2.002))).toBeLessThan(0.1);
      // 片头段 0 没有被预取: 请求它需要新起会话 (缓存里没有)
      const before0 = hlsSchedulerSnapshot().spawnedJobs;
      const seg0 = await fetchSegment(base, fileId, auth, 0);
      expect(seg0.status).toBe(200);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBeGreaterThan(before0);
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 45_000);

  test("HLS start 提示: 长 GOP 回退全转码/可变 GOP 边界/超尾/非法与 HEAD 不转码", async () => {
    if (!hasTools) return;
    // 长 GOP (10s) 超过复制单段上限 → 回退 2s 全转码 (9 段: 8×2 + 1)
    const setup = await setupOne(root!, "HLS-HINT-LONG", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=17",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=17",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "240", "-keyint_min", "240", "-sc_threshold", "0",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      const cases: { start: string; expectIndex: number }[] = [
        { start: "9.5", expectIndex: 4 },
        { start: "10", expectIndex: 5 },
        { start: "12.5", expectIndex: 6 },
        { start: "999", expectIndex: 8 },
        { start: "abc", expectIndex: 0 },
        { start: "-5", expectIndex: 0 },
      ];
      for (const item of cases) {
        resetLanTranscodeCache();
        const res = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&start=${item.start}`);
        expect(res.status).toBe(200);
        const pl = await res.text();
        // 完整 VOD 时间轴: 8×2s + 1s
        const extinfs = pl.split("\n").filter((l) => l.startsWith("#EXTINF:"));
        expect(extinfs.length).toBe(9);
        for (let i = 0; i < 8; i += 1) expect(extinfs[i]).toBe("#EXTINF:2.000,");
        expect(extinfs[8]).toBe("#EXTINF:1.000,");
        const snap = hlsSchedulerSnapshot();
        expect(snap.spawnedJobs).toBe(1);
        expect(snap.sessions?.[0]?.startIndex).toBe(item.expectIndex);
      }

      // 可变段长重封装 (3s GOP, 单段 3s ≤ 4s 上限): 3s + 3s + 3s + 2s, 按实际段边界定位
      const movies = join(root!, "movies");
      const libraryId = rt.db.get<{ id: number }>("select id from libraries limit 1")!.id;
      const varDir = join(movies, "HLS-HINT-VAR");
      await mkdir(varDir, { recursive: true });
      const varPath = join(varDir, "HLS-HINT-VAR.mp4");
      const varMade = makeVideo(varPath, [
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=11",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=11",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "72", "-keyint_min", "72", "-sc_threshold", "0",
        "-c:a", "aac", "-b:a", "96k", "-ac", "2",
      ]);
      if (varMade) {
        rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", ["HLS-HINT-VAR", "片一"]);
        rt.db.run(
          "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
          [varPath, libraryId, "HLS-HINT-VAR", 1024, 1],
        );
        const varId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", ["HLS-HINT-VAR"])!.id;
        const varCases: { start: string; expectIndex: number }[] = [
          { start: "2.5", expectIndex: 0 },
          { start: "3", expectIndex: 1 },
          { start: "4", expectIndex: 1 },
          { start: "8.5", expectIndex: 2 },
          { start: "10", expectIndex: 3 },
          { start: "999", expectIndex: 3 },
          { start: "abc", expectIndex: 0 },
        ];
        for (const item of varCases) {
          resetLanTranscodeCache();
          const res = await fetch(`${base}/hls/${varId}/index.m3u8?${auth}&start=${item.start}`);
          expect(res.status).toBe(200);
          const pl = await res.text();
          expect(pl).toContain("#EXT-X-TARGETDURATION:3");
          expect(pl.split("\n").filter((l) => l.startsWith("#EXTINF:"))).toEqual([
            "#EXTINF:3.000,",
            "#EXTINF:3.000,",
            "#EXTINF:3.000,",
            "#EXTINF:2.000,",
          ]);
          const snap = hlsSchedulerSnapshot();
          expect(snap.spawnedJobs).toBe(1);
          expect(snap.sessions?.[0]?.startIndex).toBe(item.expectIndex);
        }
      }

      // HEAD 即使带 start 提示也不启动转码会话
      resetLanTranscodeCache();
      const head = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&start=10`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      expect(hlsSchedulerSnapshot().spawnedJobs).toBe(0);
      expect(hlsSchedulerSnapshot().active).toBe(0);
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 45_000);

  test("网页 copy 从头播: 零关键帧扫描/响应偏移 0/非零 PTS 归一化/seek 精度/缓存", async () => {
    if (!hasTools) return;
    // 包装 ffprobe 统计 -skip_frame nokey 调用次数 (真实 LAN 路由, 合成素材)
    const binDir = join(root!, "bin");
    await mkdir(binDir, { recursive: true });
    const logPath = join(root!, "tools.log");
    const ffmpegWrap = join(binDir, "ffmpeg");
    const ffprobeWrap = join(binDir, "ffprobe");
    await writeFile(ffmpegWrap, `#!/bin/sh\necho "ffmpeg $*" >> "$KURA_TOOL_LOG"\nexec /usr/bin/ffmpeg "$@"\n`, { mode: 0o755 });
    await writeFile(ffprobeWrap, `#!/bin/sh\necho "ffprobe $*" >> "$KURA_TOOL_LOG"\nexec /usr/bin/ffprobe "$@"\n`, { mode: 0o755 });
    process.env.KURA_FFMPEG = ffmpegWrap;
    process.env.KURA_TOOL_LOG = logPath;
    resetLanTranscodeCache();

    const setup = await setupOne(root!, "CPY-NONZERO", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
      "-vf", "setpts=PTS+10/TB",
      "-af", "asetpts=PTS+10/TB",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    const countKeyframeScans = async (): Promise<number> => {
      try {
        const text = await readFile(logPath, "utf8");
        return text.split("\n").filter((l) => l.includes("-skip_frame nokey")).length;
      } catch {
        return 0;
      }
    };
    try {
      // 1) 从头播 (start=0): 非零原始 PTS 源也不等待关键帧扫描, 偏移 0, 输出首帧从 0 开始
      const t0 = Date.now();
      const zeroRes = await fetch(`${base}/transcode/${fileId}?mode=copy&start=0&${auth}`);
      const zeroHeadersMs = Date.now() - t0;
      expect(zeroRes.status).toBe(200);
      expect(zeroRes.headers.get("x-kura-stream-offset")).toBe("0");
      const zeroBody = Buffer.from(await zeroRes.arrayBuffer());
      expect(zeroBody.byteLength).toBeGreaterThan(1024);
      expect(await countKeyframeScans()).toBe(0);
      expect(zeroHeadersMs).toBeLessThan(3000);
      await writeBuffer(join(root!, "copy-zero.mp4"), zeroBody);
      const zeroProbe = ffprobeJson(join(root!, "copy-zero.mp4"), [
        "-select_streams", "v:0", "-show_entries", "packet=pts_time",
      ]);
      const firstZeroPts = Number(zeroProbe.packets[0]?.pts_time);
      expect(Math.abs(firstZeroPts)).toBeLessThan(0.05);
      const zeroDur = Number(ffprobeJson(join(root!, "copy-zero.mp4"), ["-show_entries", "format=duration"]).format.duration);
      expect(zeroDur).toBeGreaterThan(5.8);

      // 2) 非零续播/seek (3s): 扫描一次关键帧并把非零 PTS 归一化, 关键帧 2s → 响应偏移 2
      const seekRes = await fetch(`${base}/transcode/${fileId}?mode=copy&start=3&${auth}`);
      expect(seekRes.status).toBe(200);
      // 非零 PTS 源 format start_time=9.978: 2s 关键帧在相对时间轴 2.022s
      const seekOffset = Number(seekRes.headers.get("x-kura-stream-offset"));
      expect(seekOffset).toBeGreaterThan(1.9);
      expect(seekOffset).toBeLessThan(2.2);
      const seekBody = Buffer.from(await seekRes.arrayBuffer());
      expect(await countKeyframeScans()).toBe(1);
      await writeBuffer(join(root!, "copy-seek.mp4"), seekBody);
      const seekDur = Number(ffprobeJson(join(root!, "copy-seek.mp4"), ["-show_entries", "format=duration"]).format.duration);
      expect(seekDur).toBeGreaterThan(3.7);
      expect(seekDur).toBeLessThan(4.4);
      const seekProbe = ffprobeJson(join(root!, "copy-seek.mp4"), [
        "-select_streams", "v:0", "-show_entries", "packet=pts_time",
      ]);
      expect(Math.abs(Number(seekProbe.packets[0]?.pts_time))).toBeLessThan(0.05);

      // 3) 关键帧索引缓存命中: 第二次非零定位不再扫描
      const seek2Res = await fetch(`${base}/transcode/${fileId}?mode=copy&start=3.5&${auth}`);
      expect(seek2Res.status).toBe(200);
      expect(Number(seek2Res.headers.get("x-kura-stream-offset"))).toBeCloseTo(seekOffset, 3);
      await seek2Res.arrayBuffer();
      expect(await countKeyframeScans()).toBe(1);
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 45_000);

  test("网页 copy: 关键帧扫描失败时非零定位 415 回退原文件, 从头播仍可起播", async () => {
    if (!hasTools) return;
    const binDir = join(root!, "bin-fail");
    await mkdir(binDir, { recursive: true });
    const ffmpegWrap = join(binDir, "ffmpeg");
    const ffprobeWrap = join(binDir, "ffprobe");
    await writeFile(ffmpegWrap, `#!/bin/sh\nexec /usr/bin/ffmpeg "$@"\n`, { mode: 0o755 });
    // 仅让关键帧扫描失败, 普通 probe 正常
    await writeFile(
      ffprobeWrap,
      `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "nokey" ]; then exit 1; fi; done\nexec /usr/bin/ffprobe "$@"\n`,
      { mode: 0o755 },
    );
    process.env.KURA_FFMPEG = ffmpegWrap;
    resetLanTranscodeCache();
    const setup = await setupOne(root!, "CPY-FAIL", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      const failSeek = await fetch(`${base}/transcode/${fileId}?mode=copy&start=5&${auth}`);
      expect(failSeek.status).toBe(415);
      await failSeek.text();
      // 从头播不依赖关键帧扫描: 仍返回 200 + 偏移 0
      const okZero = await fetch(`${base}/transcode/${fileId}?mode=copy&start=0&${auth}`);
      expect(okZero.status).toBe(200);
      expect(okZero.headers.get("x-kura-stream-offset")).toBe("0");
      await okZero.arrayBuffer();
      // 原文件直链仍可降级
      const original = await fetch(`${base}/video/${fileId}?${auth}`, { headers: { Range: "bytes=0-1023" } });
      expect(original.status).toBe(206);
      await original.arrayBuffer();
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 45_000);
});

/* ---------------- 阶段 4: 可选硬件转码与播放诊断 ---------------- */

async function makeFakeHardwareFfmpeg(
  root: string,
  mode: "success" | "probe-fail" | "qsv-slow" | "false-positive" | "partial-fail",
  partialBytes = 4096,
): Promise<{ wrapperPath: string; logPath: string }> {
  const binDir = join(root, "fakebin");
  await mkdir(binDir, { recursive: true });
  const realFfmpeg = (spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout ?? "").trim() || "/usr/bin/ffmpeg";
  const logPath = join(root, "hw-tool.log");
  const wrapperPath = join(binDir, "ffmpeg");
  const lines = [
    "#!/usr/bin/env bun",
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    "const hw = args.find((a) => a === 'h264_nvenc' || a === 'h264_qsv' || a === 'h264_amf') || null;",
    "const probe = args.some((a) => a.includes('testsrc2=size=1920x1080:rate=24:duration=2'));",
    "const logPath = process.env.KURA_HW_LOG || '';",
    "if (logPath) fs.appendFileSync(logPath, JSON.stringify({ args, hw, probe }) + '\\n');",
    "const mode = process.env.KURA_FAKE_HW_MODE || 'success';",
    // 诊断日志: 记录每次 spawn 的模式/是否硬件/退出码, CI 失败时可直接定位 (KURA_HW_DEBUG_LOG)
    "const dbg = process.env.KURA_HW_DEBUG_LOG || '';",
    "function dbgLog(obj) { if (dbg) fs.appendFileSync(dbg, JSON.stringify(obj) + '\\n'); }",
    "if (probe) {",
    "  // 模拟同机软件基线与硬编候选的代表性探测耗时与输出; 120ms 基线 / 0ms NVENC / 20ms QSV",
    "  let delay = 0;",
    "  let ok = true;",
    "  if (mode === 'probe-fail') {",
    "    if (hw === null) delay = 120; else ok = false;",
    "  } else if (mode === 'qsv-slow') {",
    "    if (hw === null) delay = 120;",
    "    else if (hw === 'h264_qsv') delay = 1300;",
    "    else ok = false;",
    "  } else {",
    "    if (hw === null) delay = 120;",
    "    else if (hw === 'h264_nvenc') delay = 0;",
    "    else if (hw === 'h264_qsv') delay = 20;",
    "    else ok = false;",
    "  }",
    "  if (!ok) process.exit(1);",
    "  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);",
    "  const ts = Buffer.alloc(376, 0xff);",
    "  ts[0] = 0x47; ts[188] = 0x47;",
    "  process.stdout.write(ts);",
    "  process.exit(0);",
    "}",
    "const real = process.env.KURA_REAL_FFMPEG || '/usr/bin/ffmpeg';",
    "function toSoftware(input) {",
    "  const out = [...input];",
    "  const cidx = out.indexOf('-c:v');",
    "  const pidx = cidx >= 0 ? out.indexOf('-pix_fmt', cidx) : -1;",
    "  if (cidx >= 0 && pidx > cidx) out.splice(cidx, pidx - cidx, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23');",
    "  return out;",
    "}",
    "function delegate(useSoftware) {",
    "  const c = spawn(real, useSoftware ? toSoftware(args) : args, { stdio: 'inherit' });",
    "  c.on('error', (e) => { dbgLog({ delegate: useSoftware, err: String(e) }); process.exit(1); });",
    "  c.on('exit', (code) => { dbgLog({ delegate: useSoftware, exit: code }); process.exit(code == null ? 1 : code); });",
    "}",
    "if (!hw) { delegate(false); } else if (mode === 'false-positive' || mode === 'qsv-slow') {",
    "  process.stderr.write('fake hardware init failed\\n');",
    "  process.exit(1);",
    "} else if (mode === 'partial-fail') {",
    "  const sw = toSoftware(args);",
    "  const limit = Number(process.env.KURA_PARTIAL_BYTES || '4096');",
    "  const c = spawn(real, sw, { stdio: ['ignore', 'pipe', 'ignore'] });",
    "  let sent = 0; let done = false; let held = false;",
    "  const finish = (code) => { if (done) return; done = true; dbgLog({ partial: true, code, sent, limit }); try { c.kill('SIGKILL'); } catch (_) {} process.exit(code); };",
    "  c.stdout.on('data', (chunk) => {",
    "    if (done) return;",
    "    if (sent < limit) {",
    "      const slice = chunk.subarray(0, limit - sent);",
    "      if (slice.length > 0) { sent += slice.length; process.stdout.write(slice); }",
    "      // 到量后 hold 一段时间再失败: 给等待中的下一段请求制造「会话正在失败」的窗口 (重建软件会话就是为它准备的)",
    "      if (sent >= limit) { const hold = Number(process.env.KURA_PARTIAL_HOLD_MS || '0'); if (hold > 0) { held = true; setTimeout(() => finish(1), hold); } else finish(1); }",
    "    }",
    "  });",
    "  c.on('error', () => finish(1));",
    // 子进程先于 hold 计时器自然结束 (编码器够快时, 如 ffmpeg 8 能在 600ms 内跑完整个文件) 也会丢失模拟失败:",
    // 已经到量进入 hold 的话, close 到达时直接按失败退出, 不等计时器, 与编码速度无关
    "  c.on('close', (code) => { if (held) finish(1); else finish(code == null ? 1 : code); });",
    "} else {",
    "  delegate(true);",
    "}",
  ];
  await writeFile(wrapperPath, lines.join("\n") + "\n", { mode: 0o755 });
  process.env.KURA_FFMPEG = wrapperPath;
  process.env.KURA_HW_LOG = logPath;
  process.env.KURA_REAL_FFMPEG = realFfmpeg;
  process.env.KURA_FAKE_HW_MODE = mode;
  process.env.KURA_PARTIAL_BYTES = String(partialBytes);
  return { wrapperPath, logPath };
}

async function readHwLog(logPath: string): Promise<{ args: string[]; hw: string | null; probe: boolean }[]> {
  try {
    const text = await readFile(logPath, "utf8");
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { args: string[]; hw: string | null; probe: boolean });
  } catch {
    return [];
  }
}

function clearHwLog(logPath: string): Promise<void> {
  return writeFile(logPath, "");
}

describe("阶段 4: 播放诊断纯函数与配置 (可选硬件转码)", () => {
  test("配置默认软件编码, 持久化偏好且脱敏输出不泄漏 token", async () => {
    const root = await mkdtemp(join(tmpdir(), "kura-lan-hw-cfg-"));
    const paths: Paths = { dataDir: root, dbFile: join(root, "kura.db"), logDir: join(root, "logs") };
    try {
      const initial = loadSettings(paths);
      expect(initial.lanHardwareTranscode).toBe(false);
      saveSettings(paths, { lanHardwareTranscode: true, lanToken: "tok-secret-value" });
      const loaded = loadSettings(paths);
      expect(loaded.lanHardwareTranscode).toBe(true);
      expect(loaded.lanToken).toBe("tok-secret-value");
      const masked = maskSettings(loaded);
      expect(masked.lanHardwareTranscode).toBe(true);
      expect(JSON.stringify(masked)).not.toContain("tok-secret-value");
      // 其它设置保存不覆盖硬件偏好
      saveSettings(paths, { proxy: "127.0.0.1:7890" });
      expect(loadSettings(paths).lanHardwareTranscode).toBe(true);
      saveSettings(paths, { lanHardwareTranscode: false });
      expect(loadSettings(paths).lanHardwareTranscode).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("硬件编码参数只替换视频编码器, 保留 profile/level/pix_fmt/GOP/音频/容器; 探测用代表性 1080p 负载", () => {
    expect(HARDWARE_PROBE_WIDTH).toBe(1920);
    expect(HARDWARE_PROBE_HEIGHT).toBe(1080);
    expect(HARDWARE_PROBE_DURATION_SEC).toBeGreaterThanOrEqual(1);
    expect(HARDWARE_PROBE_DURATION_SEC).toBeLessThanOrEqual(2);
    expect(HARDWARE_PROBE_MAX_SPEED_RATIO).toBe(0.8);
    expect(DEFAULT_HARDWARE_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(2000);
    expect(DEFAULT_HARDWARE_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(5000);
    const softwareProbe = buildSoftwareBaselineProbeArgs().join(" ");
    expect(softwareProbe).toContain(HARDWARE_PROBE_SOURCE);
    expect(softwareProbe).toContain("-c:v libx264 -preset veryfast -crf 23");
    expect(softwareProbe).toContain("-pix_fmt yuv420p -profile:v high -level:v 4.2");
    expect(softwareProbe).toContain("-g 48 -keyint_min 48 -sc_threshold 0");
    expect(softwareProbe).toContain("-force_key_frames expr:gte(t,n_forced*2.000000)");
    expect(softwareProbe).toContain("-c:a aac -b:a 128k -ac 2");
    expect(softwareProbe).toContain("-f mpegts pipe:1");
    expect(softwareProbe).not.toContain("h264_nvenc");
    expect(softwareProbe).not.toContain("h264_qsv");
    expect(softwareProbe).not.toContain("h264_amf");
    expect(softwareProbe).not.toContain("-encoders");
    for (const encoder of HARDWARE_ENCODERS) {
      const args = hardwareVideoEncodeArgs(encoder);
      expect(args[0]).toBe("-c:v");
      expect(args[1]).toBe(encoder.codec);
      const probeArgs = buildHardwareProbeArgs(encoder).join(" ");
      expect(probeArgs).toContain(HARDWARE_PROBE_SOURCE);
      expect(probeArgs).toContain(`-c:v ${encoder.codec}`);
      expect(probeArgs).toContain("-pix_fmt yuv420p -profile:v high -level:v 4.2");
      expect(probeArgs).toContain("-g 48 -keyint_min 48 -sc_threshold 0");
      expect(probeArgs).toContain("-force_key_frames expr:gte(t,n_forced*2.000000)");
      expect(probeArgs).toContain("-c:a aac -b:a 128k -ac 2");
      expect(probeArgs).toContain("-f mpegts pipe:1");
      expect(probeArgs).not.toContain("-f null -");
      expect(probeArgs).not.toContain("-encoders");
    }
    const nvenc = buildTranscodeArgs({
      inputPath: "/movies/A B/x.mkv",
      startSec: 0,
      width: 3840,
      hardware: HARDWARE_ENCODERS[0]!,
    }).join(" ");
    expect(nvenc).toContain("-c:v h264_nvenc");
    expect(nvenc).not.toContain("libx264");
    expect(nvenc).toContain("-vf scale=1920:-2");
    expect(nvenc).toContain("-pix_fmt yuv420p -profile:v high -level:v 4.2 -g 48 -keyint_min 48 -sc_threshold 0");
    expect(nvenc).toContain("-c:a aac -b:a 128k -ac 2");
    expect(nvenc).toContain("-movflags frag_keyframe+empty_moov+default_base_moof -f mp4 pipe:1");
    // 默认/显式 null 仍保持软件
    expect(buildTranscodeArgs({ inputPath: "a.mkv", startSec: 0 }).join(" ")).toContain("-c:v libx264");
    expect(buildTranscodeArgs({ inputPath: "a.mkv", startSec: 0, hardware: null }).join(" ")).toContain("-c:v libx264");
    // copy 模式不受硬件参数影响 (没有 hardware 参数入口)
    expect(buildCopyArgs({ inputPath: "a.mp4", startSec: 0 }).join(" ")).not.toContain("h264_");
  });

  test("playback output 信息按模式给出, 4K 全转码输出 1080p H.264/AAC", () => {
    const probe = {
      durationSec: 20,
      videoCodec: "hevc",
      pixFmt: "yuv420p10le",
      width: 3840,
      height: 2160,
      audioCodec: "ac3",
      profile: "Main 10",
      level: 153,
      audioProfile: null,
    } as MediaProbeInfo;
    const trans = buildPlaybackOutputInfo(probe, "transcode", HARDWARE_ENCODERS[0]!);
    expect(trans).toMatchObject({
      videoCodec: "h264",
      pixFmt: "yuv420p",
      width: 1920,
      height: 1080,
      audioCodec: "aac",
      profile: "High",
      level: 42,
      audioProfile: "LC",
      audioChannels: 2,
    });
    expect(buildPlaybackOutputInfo(probe, "remux")).toMatchObject({
      videoCodec: "hevc",
      width: 3840,
      height: 2160,
      audioCodec: "ac3",
    });
    expect(buildPlaybackOutputInfo(probe, "audio-only")).toMatchObject({
      videoCodec: "hevc",
      width: 3840,
      height: 2160,
      audioCodec: "aac",
      audioProfile: "LC",
      audioChannels: 2,
    });
    expect(buildPlaybackOutputInfo(probe, "copy")).toMatchObject({
      videoCodec: "hevc",
      audioCodec: "ac3",
    });
    // 源未知时全转码输出仍能给出规范编码, 分辨率未知
    expect(buildPlaybackOutputInfo(null, "transcode")).toMatchObject({
      videoCodec: "h264",
      width: null,
      height: null,
      audioCodec: "aac",
    });
  });

  test("会话 id 只接受短字母数字下划线连字符", () => {
    expect(parseLanSessionId("abc_123-XYZ")).toBe("abc_123-XYZ");
    expect(parseLanSessionId("  abc  ")).toBe("abc");
    expect(parseLanSessionId("")).toBeNull();
    expect(parseLanSessionId("a b")).toBeNull();
    expect(parseLanSessionId("x".repeat(65))).toBeNull();
    expect(parseLanSessionId("../etc")).toBeNull();
    expect(parseLanSessionId(null)).toBeNull();
  });

  test("探测结果分类与超时/输出校验 (纯函数)", () => {
    const validHead = Buffer.alloc(376, 0);
    validHead[0] = 0x47;
    validHead[188] = 0x47;
    expect(isValidHardwareProbeOutput(376, validHead)).toBe(true);
    expect(isValidHardwareProbeOutput(187, validHead)).toBe(false);
    expect(isValidHardwareProbeOutput(376, Buffer.alloc(376, 0))).toBe(false);
    const badSecond = Buffer.from(validHead);
    badSecond[188] = 0;
    expect(isValidHardwareProbeOutput(376, badSecond)).toBe(false);
    expect(isValidHardwareProbeOutput(0, Buffer.alloc(0))).toBe(false);

    expect(
      classifyHardwareProbeOutcome({
        exitCode: 0,
        outputBytes: 376,
        outputHead: validHead,
        elapsedMs: 100,
        timeoutMs: 1000,
      }),
    ).toBe("ok");
    expect(
      classifyHardwareProbeOutcome({
        exitCode: 0,
        outputBytes: 376,
        outputHead: validHead,
        elapsedMs: 100,
        timeoutMs: 1000,
        timedOut: true,
      }),
    ).toBe("timeout");
    expect(
      classifyHardwareProbeOutcome({
        exitCode: 0,
        outputBytes: 376,
        outputHead: validHead,
        elapsedMs: 1001,
        timeoutMs: 1000,
      }),
    ).toBe("timeout");
    expect(
      classifyHardwareProbeOutcome({
        exitCode: 1,
        outputBytes: 376,
        outputHead: validHead,
        elapsedMs: 100,
        timeoutMs: 1000,
      }),
    ).toBe("failed");
    expect(
      classifyHardwareProbeOutcome({
        spawnError: true,
        exitCode: null,
        outputBytes: 0,
        outputHead: Buffer.alloc(0),
        elapsedMs: 10,
        timeoutMs: 1000,
      }),
    ).toBe("failed");
    expect(
      classifyHardwareProbeOutcome({
        exitCode: 0,
        outputBytes: 0,
        outputHead: Buffer.alloc(0),
        elapsedMs: 100,
        timeoutMs: 1000,
      }),
    ).toBe("invalid-output");
    expect(
      classifyHardwareProbeOutcome({
        exitCode: 0,
        outputBytes: 376,
        outputHead: badSecond,
        elapsedMs: 100,
        timeoutMs: 1000,
      }),
    ).toBe("invalid-output");
    expect(
      classifyHardwareProbeOutcome({
        exitCode: 0,
        signal: "SIGKILL",
        outputBytes: 376,
        outputHead: validHead,
        elapsedMs: 100,
        timeoutMs: 1000,
      }),
    ).toBe("failed");
    // 候选超时随同机软件基线放松但有界: 软件 0.4s -> 1s; 慢机 1.8s -> 3s; 总超时更小时不越界
    expect(computeHardwareCandidateTimeoutMs(400, 3000)).toBe(1000);
    expect(computeHardwareCandidateTimeoutMs(1800, 3000)).toBe(3000);
    expect(computeHardwareCandidateTimeoutMs(250, 500)).toBe(500);
  });

  test("探测速度判定: 必须成功且 <= 0.8×同机软件基线, 多个合格时选最快", () => {
    const baseline = { outcome: "ok" as const, durationMs: 400 };
    const nvenc = HARDWARE_ENCODERS[0]!;
    const qsv = HARDWARE_ENCODERS[1]!;
    const amf = HARDWARE_ENCODERS[2]!;
    expect(isHardwareProbeQualified(baseline, { encoder: nvenc, outcome: "ok", durationMs: 320 })).toBe(true);
    expect(isHardwareProbeQualified(baseline, { encoder: nvenc, outcome: "ok", durationMs: 321 })).toBe(false);
    expect(isHardwareProbeQualified(baseline, { encoder: nvenc, outcome: "timeout", durationMs: 100 })).toBe(false);
    expect(isHardwareProbeQualified(baseline, { encoder: nvenc, outcome: "failed", durationMs: 100 })).toBe(false);
    expect(isHardwareProbeQualified(baseline, { encoder: nvenc, outcome: "invalid-output", durationMs: 100 })).toBe(false);
    expect(isHardwareProbeQualified(baseline, { encoder: nvenc, outcome: "ok", durationMs: 0 })).toBe(false);
    expect(isHardwareProbeQualified(null, { encoder: nvenc, outcome: "ok", durationMs: 100 })).toBe(false);
    expect(isHardwareProbeQualified({ outcome: "failed", durationMs: 400 }, {
      encoder: nvenc,
      outcome: "ok",
      durationMs: 100,
    })).toBe(false);
    expect(
      isHardwareProbeQualified(baseline, { encoder: nvenc, outcome: "ok", durationMs: 200 }, { maxSpeedRatio: 0.5 }),
    ).toBe(true);
    expect(
      selectQualifiedHardwareEncoder(baseline, [
        { encoder: nvenc, outcome: "failed", durationMs: 50 },
        { encoder: qsv, outcome: "ok", durationMs: 500 },
        { encoder: amf, outcome: "ok", durationMs: 250 },
      ])?.id,
    ).toBe("amf");
    // 同为最快时按固定优先级 (NVENC -> QSV -> AMF) 稳定选择
    expect(
      selectQualifiedHardwareEncoder(baseline, [
        { encoder: nvenc, outcome: "ok", durationMs: 200 },
        { encoder: qsv, outcome: "ok", durationMs: 200 },
      ])?.id,
    ).toBe("nvenc");
    expect(
      selectQualifiedHardwareEncoder(baseline, [
        { encoder: nvenc, outcome: "timeout", durationMs: 400 },
        { encoder: qsv, outcome: "ok", durationMs: 500 },
        { encoder: amf, outcome: "invalid-output", durationMs: 10 },
      ]),
    ).toBeNull();
  });

  test("探测计划 (可注入 run/clock): Windows QSV 2.2s 慢于软件 0.4s 被超时/拒绝并回退 libx264; 快则选最快合格硬件", async () => {
    let now = 0;
    const clock = () => now;
    const seen: { target: string; args: string[]; timeoutMs: number }[] = [];
    const makeRun = (table: Record<string, number | "failed" | "timeout" | "invalid-output">) => {
      return async (request: { target: "software" | HardwareEncoder; args: string[]; timeoutMs: number }) => {
        const target = request.target === "software" ? "software" : request.target.codec;
        seen.push({ target, args: request.args, timeoutMs: request.timeoutMs });
        const spec = table[target] ?? "failed";
        if (typeof spec === "number") {
          if (spec > request.timeoutMs) {
            now += request.timeoutMs;
            return "timeout" as const;
          }
          now += spec;
          return "ok" as const;
        }
        now += Math.min(10, request.timeoutMs);
        return spec;
      };
    };

    // Windows 实测复现: 软件基线 400ms, QSV 2200ms; 候选超时推导为 1000ms -> QSV 超时被拒
    let plan = await runHardwareProbePlan({
      run: makeRun({ software: 400, "h264_nvenc": "failed", "h264_qsv": 2200, "h264_amf": "failed" }),
      clock,
    });
    expect(plan.baseline).toMatchObject({ outcome: "ok", durationMs: 400 });
    expect(plan.selected).toBeNull();
    expect(seen.map((entry) => entry.target)).toEqual(["software", "h264_nvenc", "h264_qsv", "h264_amf"]);
    expect(seen[0]!.timeoutMs).toBe(DEFAULT_HARDWARE_PROBE_TIMEOUT_MS);
    expect(seen[0]!.args.join(" ")).toContain("testsrc2=size=1920x1080:rate=24:duration=2");
    expect(seen[0]!.args.join(" ")).toContain("-c:v libx264 -preset veryfast -crf 23");
    expect(seen[0]!.args.join(" ")).toContain("-force_key_frames expr:gte(t,n_forced*2.000000)");
    expect(seen.slice(1).every((entry) => entry.timeoutMs === 1000)).toBe(true);
    expect(seen[2]!.args.join(" ")).toContain("-c:v h264_qsv");
    expect(plan.candidates.find((c) => c.encoder.id === "qsv")).toMatchObject({
      outcome: "timeout",
      durationMs: 1000,
    });

    // 未超时但只比软件慢一点 (500ms > 0.8×400ms) 同样被速度阈值拒绝
    seen.length = 0;
    plan = await runHardwareProbePlan({
      run: makeRun({ software: 400, "h264_nvenc": 450, "h264_qsv": 500, "h264_amf": 300 }),
      clock,
    });
    expect(plan.selected?.id).toBe("amf");

    // 候选都合格时选最快 (不是按优先级第一个成功)
    seen.length = 0;
    plan = await runHardwareProbePlan({
      run: makeRun({ software: 400, "h264_nvenc": 260, "h264_qsv": 200, "h264_amf": 300 }),
      clock,
    });
    expect(plan.selected?.id).toBe("qsv");

    // 失败/输出异常全部回退
    seen.length = 0;
    plan = await runHardwareProbePlan({
      run: makeRun({ software: 400, "h264_nvenc": "failed", "h264_qsv": "invalid-output", "h264_amf": "timeout" }),
      clock,
    });
    expect(plan.selected).toBeNull();

    // 软件基线自己失败/超时: 不再测候选, 直接软件
    seen.length = 0;
    plan = await runHardwareProbePlan({
      run: makeRun({ software: "timeout", "h264_nvenc": 10 }),
      clock,
    });
    expect(plan.selected).toBeNull();
    expect(plan.candidates).toEqual([]);
    expect(seen.map((entry) => entry.target)).toEqual(["software"]);
  });

  test("探测子进程生命周期: 并发去重/缓存/负缓存/输出异常回退/超时杀进程", async () => {
    const { EventEmitter } = await import("node:events");
    const validHead = Buffer.alloc(376, 0);
    validHead[0] = 0x47;
    validHead[188] = 0x47;
    resetHardwareEncoderProbe();
    let now = 0;
    const calls: string[] = [];
    const makeChild = (codec: string) => {
      const child = new EventEmitter() as any;
      const stdout = new EventEmitter();
      child.stdout = stdout;
      child.stderr = new EventEmitter();
      child.kill = () => {};
      return { child, stdout, codec };
    };
    const spawnImpl = ((_cmd: string, args: string[]) => {
      const codec = args[args.indexOf("-c:v") + 1] ?? "unknown";
      const target = codec === "libx264" ? "software" : codec;
      calls.push(target);
      const { child, stdout } = makeChild(codec);
      const duration = target === "software" ? 400 : target === "h264_nvenc" ? 260 : target === "h264_qsv" ? 200 : 900;
      setImmediate(() => {
        stdout.emit("data", validHead);
        now += duration;
        child.emit("close", 0, null);
      });
      return child;
    }) as unknown as typeof spawn;
    try {
      const [a, b] = await Promise.all([
        startHardwareEncoderProbe("fake-ffmpeg-hw-test", { spawnImpl, clock: () => now, timeoutMs: 3000 }),
        startHardwareEncoderProbe("fake-ffmpeg-hw-test", { spawnImpl, clock: () => now, timeoutMs: 3000 }),
      ]);
      expect(a).toBe(b);
      expect(calls).toEqual(["software", "h264_nvenc", "h264_qsv", "h264_amf"]);
      expect(a?.id).toBe("qsv");
      expect(isHardwareProbeSettled("fake-ffmpeg-hw-test")).toBe(true);
      expect(cachedHardwareEncoder("fake-ffmpeg-hw-test")?.id).toBe("qsv");
      // 已缓存后不再 spawn
      await startHardwareEncoderProbe("fake-ffmpeg-hw-test", { spawnImpl, clock: () => now, timeoutMs: 3000 });
      expect(calls.length).toBe(4);
      // 运行期失败标记: 立刻回退软件且不再探测
      markHardwareEncoderFailed("fake-ffmpeg-hw-test");
      expect(cachedHardwareEncoder("fake-ffmpeg-hw-test")).toBeNull();
      expect(await startHardwareEncoderProbe("fake-ffmpeg-hw-test", { spawnImpl, clock: () => now, timeoutMs: 3000 })).toBeNull();
      expect(calls.length).toBe(4);
    } finally {
      resetHardwareEncoderProbe();
    }

    // 输出异常 (退出码 0 但没有合法 MPEG-TS 输出) 必须被弃用, 继续选后面的合格候选
    resetHardwareEncoderProbe();
    now = 0;
    const badOutputCalls: string[] = [];
    const badOutputSpawn = ((_cmd: string, args: string[]) => {
      const codec = args[args.indexOf("-c:v") + 1] ?? "unknown";
      const target = codec === "libx264" ? "software" : codec;
      badOutputCalls.push(target);
      const { child, stdout } = makeChild(codec);
      setImmediate(() => {
        if (target === "software") {
          stdout.emit("data", validHead);
          now += 400;
          child.emit("close", 0, null);
        } else if (target === "h264_nvenc") {
          // 假成功: 退出 0 但一个字节都没产出
          now += 10;
          child.emit("close", 0, null);
        } else if (target === "h264_qsv") {
          stdout.emit("data", validHead);
          now += 200;
          child.emit("close", 0, null);
        } else {
          now += 10;
          child.emit("close", 1, null);
        }
      });
      return child;
    }) as unknown as typeof spawn;
    try {
      const selected = await startHardwareEncoderProbe("fake-ffmpeg-bad-output", {
        spawnImpl: badOutputSpawn,
        clock: () => now,
        timeoutMs: 3000,
      });
      expect(selected?.id).toBe("qsv");
      expect(badOutputCalls).toEqual(["software", "h264_nvenc", "h264_qsv", "h264_amf"]);
    } finally {
      resetHardwareEncoderProbe();
    }

    // 探测超时必须有界并杀子进程 (基线成功, 3 个硬件候选都挂起)
    resetHardwareEncoderProbe();
    now = 0;
    let killed = 0;
    const hungSpawn = ((_cmd: string, args: string[]) => {
      const codec = args[args.indexOf("-c:v") + 1] ?? "unknown";
      const { child, stdout } = makeChild(codec);
      child.kill = () => {
        killed += 1;
      };
      if (codec === "libx264") {
        setImmediate(() => {
          stdout.emit("data", validHead);
          now += 50;
          child.emit("close", 0, null);
        });
      }
      return child;
    }) as unknown as typeof spawn;
    const started = Date.now();
    const none = await startHardwareEncoderProbe("fake-ffmpeg-hung", {
      spawnImpl: hungSpawn,
      clock: () => now,
      timeoutMs: 100,
    });
    expect(none).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(killed).toBe(3);
    resetHardwareEncoderProbe();
  });

  test("播放信息路由与鉴权: GET 需 token, 非 GET/HEAD 405, 不泄漏路径/token", async () => {
    const token = generateLanToken();
    const route = classifyLanRoute("/api/playback-info");
    expect(route).toEqual({ name: "api-playback-info" });
    expect(authorizeLanRequest(`/api/playback-info?fileId=1&token=${encodeURIComponent(token)}`, token)).toBe(true);
    expect(authorizeLanRequest("/api/playback-info?fileId=1", token)).toBe(false);
    const rt = { db: { all: () => [], get: () => null }, settings: {} } as never;
    const info = await startLanServer(rt, { token, port: 48630, portAttempts: 1, host: "127.0.0.1" });
    try {
      const base = `http://127.0.0.1:${info.port}`;
      const auth = `token=${encodeURIComponent(token)}`;
      expect((await fetch(`${base}/api/playback-info?fileId=1`)).status).toBe(404);
      expect((await fetch(`${base}/api/playback-info?fileId=abc&${auth}`)).status).toBe(400);
      expect((await fetch(`${base}/api/playback-info?fileId=1&${auth}`)).status).toBe(404);
      const post = await fetch(`${base}/api/playback-info?fileId=1&${auth}`, { method: "POST" });
      expect(post.status).toBe(405);
    } finally {
      await info.close();
    }
  });
});

describe("阶段 4: 可选硬件转码真实 LAN 路由 (合成素材 + 受控假 ffmpeg)", () => {
  let root: string | null = null;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-hw-lan-"));
    for (const key of [
      "KURA_FFMPEG",
      "KURA_HW_LOG",
      "KURA_REAL_FFMPEG",
      "KURA_FAKE_HW_MODE",
      "KURA_PARTIAL_BYTES",
      "KURA_PARTIAL_HOLD_MS",
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetLanTranscodeCache();
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetLanTranscodeCache();
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  async function addItemVideo(
    rt: Awaited<ReturnType<typeof openRuntime>>,
    movies: string,
    libraryId: number,
    number: string,
    args: string[],
  ): Promise<{ fileId: number; videoPath: string } | null> {
    const dir = join(movies, number);
    await mkdir(dir, { recursive: true });
    const videoPath = join(dir, `${number}.mp4`);
    if (!makeVideo(videoPath, args)) return null;
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, "片一"]);
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [videoPath, libraryId, number, 1024, 1],
    );
    const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", [number])!.id;
    return { fileId, videoPath };
  }

  test("硬编成功路径: HLS 全转码与网页 fMP4 实际使用 NVENC; 跨段绝对时间轴不变; 诊断返回实际编码器", async () => {
    if (!hasTools) return;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "success");
    const setup = await setupOne(root!, "HW-OK", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24000/1001:duration=12",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      rt.settings = { ...rt.settings, lanHardwareTranscode: true };
      process.env.KURA_FAKE_HW_MODE = "success";
      const probed = await startHardwareEncoderProbe(wrapperPath);
      expect(probed?.id).toBe("nvenc");
      await clearHwLog(logPath);

      // 1) HLS 全转码 + 跨段绝对时间轴
      const plRes = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&session=hw-sess`);
      expect(plRes.status).toBe(200);
      await plRes.text();
      const seg0 = await fetchSegment(base, fileId, auth, 0);
      expect(seg0.status).toBe(200);
      expect(seg0.body[0]).toBe(0x47);
      await writeBuffer(join(root!, "hw-seg0.ts"), seg0.body);
      const streams = ffprobeJson(join(root!, "hw-seg0.ts"), ["-show_entries", "stream=codec_type,start_time"]);
      const video = streams.streams.find((s: any) => s.codec_type === "video");
      expect(Math.abs(Number(video.start_time) - HLS_TS_BASE_OFFSET_SEC)).toBeLessThan(0.1);
      const callsAfterHls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(callsAfterHls.length).toBeGreaterThan(0);
      expect(callsAfterHls.every((entry) => entry.hw === "h264_nvenc")).toBe(true);
      expect(callsAfterHls.some((entry) => entry.args.some((a) => a.includes("force_key_frames")))).toBe(true);

      // 诊断: 会话实际使用硬编 (不是仅“可用”)
      const diagRes = await fetch(`${base}/api/playback-info?fileId=${fileId}&session=hw-sess&${auth}`);
      expect(diagRes.status).toBe(200);
      const diag = (await diagRes.json()) as any;
      expect(diag.mode).toBe("transcode");
      expect(diag.encoder).toMatchObject({ codec: "h264_nvenc", hardware: true, label: "NVIDIA NVENC" });
      expect(diag.output).toMatchObject({ videoCodec: "h264", audioCodec: "aac", width: 160, height: 120 });
      expect(diag.source).toMatchObject({ videoCodec: "h264", pixFmt: "yuv444p", width: 160, height: 120 });
      const diagText = JSON.stringify(diag);
      expect(diagText).not.toContain("HW-OK.mp4");
      expect(diagText).not.toContain(root!);
      expect(diagText).not.toContain(auth);

      // 2) 网页 fMP4 全转码也使用硬编 (参数保留 fMP4 与音频)
      await clearHwLog(logPath);
      const webRes = await fetch(`${base}/transcode/${fileId}?start=0&session=hw-web&${auth}`);
      expect(webRes.status).toBe(200);
      const webBody = Buffer.from(await webRes.arrayBuffer());
      expect(webBody.byteLength).toBeGreaterThan(1024);
      const webCalls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(webCalls.length).toBeGreaterThan(0);
      expect(webCalls.every((entry) => entry.hw === "h264_nvenc")).toBe(true);
      const webArgs = webCalls[0]!.args.join(" ");
      expect(webArgs).toContain("-movflags frag_keyframe+empty_moov+default_base_moof");
      expect(webArgs).toContain("-c:a aac -b:a 128k -ac 2");
      const webDiag = (await (await fetch(
        `${base}/api/playback-info?fileId=${fileId}&session=hw-web&${auth}`,
      )).json()) as any;
      expect(webDiag.encoder).toMatchObject({ codec: "h264_nvenc", hardware: true });
      expect(webDiag.mode).toBe("transcode");
      // 未知会话只回源信息, 不谎报编码器
      const unknownDiag = (await (await fetch(
        `${base}/api/playback-info?fileId=${fileId}&session=missing&${auth}`,
      )).json()) as any;
      expect(unknownDiag.mode).toBeNull();
      expect(unknownDiag.encoder).toBeNull();
      expect(unknownDiag.output).toBeNull();
      expect(unknownDiag.source?.videoCodec).toBe("h264");
    } finally {
      await info.close();
      expect(hlsSchedulerSnapshot().active).toBe(0);
      rt.close();
    }
  }, 45_000);

  test("重封装/仅转音频/网页 copy 不受硬件转码设置影响", async () => {
    if (!hasTools) return;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "success");
    const setup = await setupOne(root!, "HW-COPY", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=8",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-profile:v", "high", "-level:v", "4.0",
      "-g", "24", "-keyint_min", "24", "-sc_threshold", "0",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId: remuxId } = setup;
    try {
      process.env.KURA_FAKE_HW_MODE = "success";
      const probed = await startHardwareEncoderProbe(wrapperPath);
      expect(probed?.id).toBe("nvenc");
      rt.settings = { ...rt.settings, lanHardwareTranscode: true };
      const libraryId = rt.db.get<{ id: number }>("select id from libraries limit 1")!.id;
      const movies = join(root!, "movies");
      const audioOnly = await addItemVideo(rt, movies, libraryId, "HW-AUD", [
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=8",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-profile:v", "high", "-level:v", "4.0",
        "-g", "24", "-keyint_min", "24", "-sc_threshold", "0",
        "-c:a", "ac3", "-b:a", "192k", "-ac", "2",
      ]);
      if (!audioOnly) return;
      await clearHwLog(logPath);

      // 重封装 HLS
      const remuxPl = await fetch(`${base}/hls/${remuxId}/index.m3u8?${auth}&session=remux1`);
      expect(remuxPl.status).toBe(200);
      await remuxPl.text();
      const remuxSeg = await fetchSegment(base, remuxId, auth, 0);
      expect(remuxSeg.status).toBe(200);
      const remuxDiag = (await (await fetch(
        `${base}/api/playback-info?fileId=${remuxId}&session=remux1&${auth}`,
      )).json()) as any;
      expect(remuxDiag.mode).toBe("remux");
      expect(remuxDiag.encoder).toBeNull();
      expect(remuxDiag.output).toMatchObject({ videoCodec: "h264", audioCodec: "aac" });

      // 仅转音频 HLS
      const audPl = await fetch(`${base}/hls/${audioOnly.fileId}/index.m3u8?${auth}&session=aud1`);
      expect(audPl.status).toBe(200);
      await audPl.text();
      const audSeg = await fetchSegment(base, audioOnly.fileId, auth, 0);
      expect(audSeg.status).toBe(200);
      const audDiag = (await (await fetch(
        `${base}/api/playback-info?fileId=${audioOnly.fileId}&session=aud1&${auth}`,
      )).json()) as any;
      expect(audDiag.mode).toBe("audio-only");
      expect(audDiag.encoder).toBeNull();
      expect(audDiag.output).toMatchObject({ videoCodec: "h264", audioCodec: "aac", audioChannels: 2 });

      // 网页 copy 重封装
      const copyRes = await fetch(`${base}/transcode/${remuxId}?mode=copy&start=0&session=copy1&${auth}`);
      expect(copyRes.status).toBe(200);
      expect(copyRes.headers.get("x-kura-stream-offset")).toBe("0");
      expect((await copyRes.arrayBuffer()).byteLength).toBeGreaterThan(1024);
      const copyDiag = (await (await fetch(
        `${base}/api/playback-info?fileId=${remuxId}&session=copy1&${auth}`,
      )).json()) as any;
      expect(copyDiag.mode).toBe("copy");
      expect(copyDiag.encoder).toBeNull();
      expect(copyDiag.output).toMatchObject({ videoCodec: "h264", audioCodec: "aac" });

      // 这些路径一次硬编都没调用
      const calls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.filter((entry) => entry.hw !== null)).toEqual([]);
      const allArgs = calls.map((entry) => entry.args.join(" ")).join(" ");
      expect(allArgs).not.toContain("h264_nvenc");
      expect(allArgs).not.toContain("h264_qsv");
      expect(allArgs).not.toContain("h264_amf");
    } finally {
      await info.close();
      resetLanTranscodeCache();
      rt.close();
    }
  }, 45_000);

  test("探测假阳性 + 初始化失败: HLS 内部安全重建软件会话, 后续段不再尝试硬编", async () => {
    if (!hasTools) return;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "false-positive");
    const setup = await setupOne(root!, "HW-FP", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24000/1001:duration=10",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      rt.settings = { ...rt.settings, lanHardwareTranscode: true };
      // 假 ffmpeg 让探测看似可用 (假阳性), 真正转码请求 h264_nvenc 失败
      const probed = await startHardwareEncoderProbe(wrapperPath);
      expect(probed?.id).toBe("nvenc");
      await clearHwLog(logPath);

      const pl = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&session=fp1`);
      expect(pl.status).toBe(200);
      await pl.text();
      const seg0 = await fetchSegment(base, fileId, auth, 0);
      expect(seg0.status).toBe(200);
      expect(seg0.body.byteLength).toBeGreaterThan(1024);
      // 内部 fallback 从同位置用软件重建, 不返回半成品
      const seg1 = await fetchSegment(base, fileId, auth, 1);
      expect(seg1.status).toBe(200);
      expect(seg1.body[0]).toBe(0x47);
      const calls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(calls.filter((entry) => entry.hw === "h264_nvenc").length).toBe(1);
      expect(calls.filter((entry) => entry.hw === null).length).toBeGreaterThanOrEqual(1);

      // 再开新会话/新段也只走软件, 不反复试硬编
      const pl2 = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&session=fp2`);
      expect(pl2.status).toBe(200);
      await pl2.text();
      const segAgain = await fetchSegment(base, fileId, auth, 0);
      expect(segAgain.status).toBe(200);
      const callsAfter = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(callsAfter.filter((entry) => entry.hw === "h264_nvenc").length).toBe(1);
      // 诊断反映实际回退后的软件编码器
      const diag = (await (await fetch(
        `${base}/api/playback-info?fileId=${fileId}&session=fp1&${auth}`,
      )).json()) as any;
      expect(diag.mode).toBe("transcode");
      expect(diag.encoder).toMatchObject({ codec: "libx264", hardware: false, label: "libx264" });
    } finally {
      await info.close();
      expect(hlsSchedulerSnapshot().active).toBe(0);
      rt.close();
    }
  }, 45_000);

  test("网页 fMP4 假阳性/初始化失败: 同请求未发数据前回退软件, 并发名额释放, 后续不再试硬编", async () => {
    if (!hasTools) return;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "false-positive");
    const setup = await setupOne(root!, "HW-WEB", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      rt.settings = { ...rt.settings, lanHardwareTranscode: true };
      const probed = await startHardwareEncoderProbe(wrapperPath);
      expect(probed?.id).toBe("nvenc");
      await clearHwLog(logPath);

      // 首次请求: 硬编失败 -> 同请求软件重试成功
      const first = await fetch(`${base}/transcode/${fileId}?start=0&session=w1&${auth}`);
      expect(first.status).toBe(200);
      const firstBody = Buffer.from(await first.arrayBuffer());
      expect(firstBody.byteLength).toBeGreaterThan(1024);
      const firstCalls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(firstCalls.filter((entry) => entry.hw === "h264_nvenc").length).toBe(1);
      expect(firstCalls.filter((entry) => entry.hw === null).length).toBe(1);
      // 连续 4 次 (> MAX_CONCURRENT_TRANSCODES=3) 都必须 200, 证明失败重试没有泄漏并发名额
      for (let i = 2; i <= 4; i += 1) {
        const res = await fetch(`${base}/transcode/${fileId}?start=0&session=w${i}&${auth}`);
        expect(res.status).toBe(200);
        expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1024);
      }
      const allCalls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(allCalls.filter((entry) => entry.hw === "h264_nvenc").length).toBe(1);
      expect(allCalls.filter((entry) => entry.hw === null).length).toBe(4);
      const diag = (await (await fetch(
        `${base}/api/playback-info?fileId=${fileId}&session=w4&${auth}`,
      )).json()) as any;
      expect(diag.encoder).toMatchObject({ codec: "libx264", hardware: false });
    } finally {
      await info.close();
      rt.close();
    }
  }, 45_000);

  test("网页已发出部分硬编内容后失败: 不在半截流上拼软件, 下次请求用软件安全重建", async () => {
    if (!hasTools) return;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "partial-fail", 4096);
    const setup = await setupOne(root!, "HW-PART", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      rt.settings = { ...rt.settings, lanHardwareTranscode: true };
      const probed = await startHardwareEncoderProbe(wrapperPath);
      expect(probed?.id).toBe("nvenc");
      await clearHwLog(logPath);

      const partial = await fetch(`${base}/transcode/${fileId}?start=0&session=part1&${auth}`);
      expect(partial.status).toBe(200);
      const partialBody = Buffer.from(await partial.arrayBuffer());
      expect(partialBody.byteLength).toBe(4096);
      const callsAfterPartial = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      // 只尝试了硬编一次; 没有把软件输出追加进同一个响应
      expect(callsAfterPartial.filter((entry) => entry.hw === "h264_nvenc").length).toBe(1);
      expect(callsAfterPartial.filter((entry) => entry.hw === null).length).toBe(0);

      // 新请求从同一位置安全重建软件会话
      const retry = await fetch(`${base}/transcode/${fileId}?start=0&session=part2&${auth}`);
      expect(retry.status).toBe(200);
      const retryBody = Buffer.from(await retry.arrayBuffer());
      expect(retryBody.byteLength).toBeGreaterThan(4096);
      const callsAfterRetry = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(callsAfterRetry.filter((entry) => entry.hw === "h264_nvenc").length).toBe(1);
      expect(callsAfterRetry.filter((entry) => entry.hw === null).length).toBe(1);
      const diag = (await (await fetch(
        `${base}/api/playback-info?fileId=${fileId}&session=part2&${auth}`,
      )).json()) as any;
      expect(diag.encoder).toMatchObject({ codec: "libx264", hardware: false });
    } finally {
      await info.close();
      rt.close();
    }
  }, 45_000);

  test("HLS 已发出完整段后硬编失败: 不在旧会话上续拼, 同一段序号重建软件会话且缓存隔离", async () => {
    if (!hasTools) return;
    const dbgPath = join(root!, "hw-debug.log");
    process.env.KURA_HW_DEBUG_LOG = dbgPath;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "partial-fail", 300000);
    process.env.KURA_PARTIAL_HOLD_MS = "600";
    const setup = await setupOne(root!, "HW-HPART", [
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24000/1001:duration=12",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      rt.settings = { ...rt.settings, lanHardwareTranscode: true };
      const probed = await startHardwareEncoderProbe(wrapperPath);
      expect(probed?.id).toBe("nvenc");
      await clearHwLog(logPath);

      const pl = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&session=hpart`);
      expect(pl.status).toBe(200);
      await pl.text();
      // 600ms 后硬编在已产出至少一段后失败; 等待中的第 2 段请求应被安全重建的软件会话满足
      const seg2 = await fetchSegment(base, fileId, auth, 2);
      // 非 200 时把响应正文与 wrapper 诊断日志带进断言, 方便在 CI 日志里直接定位
      const dbgDump = seg2.status === 200 ? "" : ` | dbg: ${(await readFile(dbgPath, "utf8").catch(() => "")).slice(-1500)}`;
      expect(seg2.status, `seg2 body: ${seg2.body.toString("utf8").slice(0, 300)}${dbgDump}`).toBe(200);
      expect(seg2.body[0]).toBe(0x47);
      expect(seg2.body.byteLength).toBeGreaterThan(1024);
      await writeBuffer(join(root!, "hpart-seg2.ts"), seg2.body);
      const probeSeg = ffprobeJson(join(root!, "hpart-seg2.ts"), ["-show_entries", "stream=codec_type,start_time"]);
      const video = probeSeg.streams.find((s: any) => s.codec_type === "video");
      expect(Math.abs(Number(video.start_time) - (HLS_TS_BASE_OFFSET_SEC + 2 * 2.002))).toBeLessThan(0.1);
      const calls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(calls.filter((entry) => entry.hw === "h264_nvenc").length).toBe(1);
      expect(calls.filter((entry) => entry.hw === null).length).toBeGreaterThanOrEqual(1);
      const diag = (await (await fetch(
        `${base}/api/playback-info?fileId=${fileId}&session=hpart&${auth}`,
      )).json()) as any;
      expect(diag.encoder).toMatchObject({ codec: "libx264", hardware: false });
      expect(diag.mode).toBe("transcode");
    } finally {
      await info.close();
      expect(hlsSchedulerSnapshot().active).toBe(0);
      rt.close();
    }
  }, 45_000);

  test("关闭硬件转码配置直接软件, 不触发任何硬件探测 (网页转码与 HLS 全转码)", async () => {
    if (!hasTools) return;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "success");
    const setup = await setupOne(root!, "HW-OFF", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=4",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      rt.settings = { ...rt.settings, lanHardwareTranscode: false };
      await clearHwLog(logPath);
      const web = await fetch(`${base}/transcode/${fileId}?start=0&session=offweb&${auth}`);
      expect(web.status).toBe(200);
      expect((await web.arrayBuffer()).byteLength).toBeGreaterThan(1024);
      const pl = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&session=offhls`);
      expect(pl.status).toBe(200);
      await pl.text();
      const seg = await fetchSegment(base, fileId, auth, 0);
      expect(seg.status).toBe(200);
      expect(seg.body[0]).toBe(0x47);
      const log = await readHwLog(logPath);
      expect(log.length).toBeGreaterThan(0);
      expect(log.some((entry) => entry.probe)).toBe(false);
      expect(log.filter((entry) => entry.hw !== null)).toEqual([]);
      expect(cachedHardwareEncoder(wrapperPath)).toBeNull();
      expect(isHardwareProbeSettled(wrapperPath)).toBe(false);
    } finally {
      await info.close();
      expect(hlsSchedulerSnapshot().active).toBe(0);
      resetLanTranscodeCache();
      rt.close();
    }
  }, 45_000);

  test("QSV 比同机软件慢 (Windows 2.2s vs 0.4s 等价模拟): 探测超时/拒绝并缓存软件, 转码只用 libx264", async () => {
    if (!hasTools) return;
    const { wrapperPath, logPath } = await makeFakeHardwareFfmpeg(root!, "qsv-slow");
    const setup = await setupOne(root!, "HW-QSV-SLOW", [
      "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
      "-c:a", "aac", "-b:a", "96k", "-ac", "2",
    ]);
    if (!setup) return;
    const { rt, info, base, auth, fileId } = setup;
    try {
      rt.settings = { ...rt.settings, lanHardwareTranscode: true };
      const started = Date.now();
      const probed = await startHardwareEncoderProbe(wrapperPath);
      expect(probed).toBeNull();
      expect(Date.now() - started).toBeLessThan(3000);
      expect(cachedHardwareEncoder(wrapperPath)).toBeNull();
      expect(isHardwareProbeSettled(wrapperPath)).toBe(true);
      const probeLog = (await readHwLog(logPath)).filter((entry) => entry.probe);
      expect(probeLog.some((entry) => entry.hw === null)).toBe(true);
      expect(probeLog.some((entry) => entry.hw === "h264_nvenc")).toBe(true);
      expect(probeLog.some((entry) => entry.hw === "h264_qsv")).toBe(true);
      expect(probeLog.some((entry) => entry.hw === "h264_amf")).toBe(true);
      await clearHwLog(logPath);
      const pl = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}&session=qsvslow`);
      expect(pl.status).toBe(200);
      await pl.text();
      const seg0 = await fetchSegment(base, fileId, auth, 0);
      expect(seg0.status).toBe(200);
      expect(seg0.body[0]).toBe(0x47);
      const calls = (await readHwLog(logPath)).filter((entry) => !entry.probe);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((entry) => entry.hw === null)).toBe(true);
      const diag = (await (await fetch(
        `${base}/api/playback-info?fileId=${fileId}&session=qsvslow&${auth}`,
      )).json()) as any;
      expect(diag.mode).toBe("transcode");
      expect(diag.encoder).toMatchObject({ codec: "libx264", hardware: false, label: "libx264" });
    } finally {
      await info.close();
      expect(hlsSchedulerSnapshot().active).toBe(0);
      resetLanTranscodeCache();
      rt.close();
    }
  }, 45_000);
});

describe("阶段 4: 手机/网页播放信息面板与失败安全重建 (页面脚本)", () => {
  test("页面包含播放信息入口、暗色面板、44px 触控与低频轮询/清理挂钩", () => {
    const html = renderLanPlayerPage("tok-secret");
    expect(html).toContain('id="info-btn"');
    expect(html).toContain('aria-label="播放信息"');
    expect(html).toContain('id="info-panel"');
    expect(html).toContain('id="info-close"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain(".info-btn {");
    expect(html).toContain("width: 44px;");
    expect(html).toContain("height: 44px;");
    expect(html).toContain(".info-panel {");
    expect(html).toContain("background: rgba(17, 21, 28, 0.95);");
    expect(html).toContain(".stage.controls-hidden .info-btn { pointer-events: none; }");
    expect(html).toContain("@media (max-width: 900px)");
    expect(html).toContain("function openPlaybackInfo()");
    expect(html).toContain("function closePlaybackInfo()");
    expect(html).toContain("function renderInfoPanel()");
    expect(html).toContain("function fetchPlaybackInfo()");
    expect(html).toContain("/api/playback-info?fileId=");
    // 只在面板打开时 2 秒拉一次只读诊断, 不在后台轮询
    expect(html).toContain("if (infoOpen) fetchPlaybackInfo(); }, 2000);");
    expect(html).toContain("if (!infoPanel || infoPanel.hidden) return Promise.resolve(null);");
    // 关闭/换片/清理会停计时器并清服务端信息
    expect(html).toContain("function stopInfoPolling()");
    expect(html).toContain("function cleanupPlayer() {\n    closePlaybackInfo();\n    resetPlaybackDiagnostics(\"p\");");
    expect(html).toContain("function playFile(file, startSec) {\n    if (!file) return;\n    closePlaybackInfo();");
    expect(html).toContain("playbackInfo.server = null;");
    // 转码会话带 session 关联键; 旧端忽略未知 query
    expect(html).toContain('path += "&session=" + encodeURIComponent(diagnosticsState.sessionId);');
    // 部分内容失败后同位置重建一次
    expect(html).toContain("transcodeRecovery.attempted");
    expect(html).toContain("startTranscode(recoveryFile, recoveryPos, recoveryPlaying);");
    expect(html).toContain("if (name === \"waiting\" && playerState.hasSrc && diagnosticsState.hasStarted");
    // 页面不引入外网资源
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  test("页面诊断文案: 实际路径/源与输出/实际编码器/未知项, 不把可用当使用", () => {
    const html = renderLanPlayerPage("tok");
    const start = html.indexOf("  function codecDisplay(codec) {");
    const end = html.indexOf("  function renderInfoPanel() {", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const code = html.slice(start, end);
    const playerState: any = { hasSrc: true, mode: "direct", lastFile: { media: null } };
    const playbackInfo: any = { server: null };
    const diagnosticsState: any = { receiveBytes: 0, receiveReadMs: 0 };
    const player: any = { paused: false, ended: false };
    const factory = new Function(
      "playerState", "playbackInfo", "diagnosticsState", "player", "isMseMode",
      code + "\nreturn { mediaSummary, playbackPathLabel, playbackOutputLabel, playbackEncoderLabel, playbackClientDecoderLabel, playbackDroppedLabel, playbackThroughputLabel };",
    );
    const api = factory(playerState, playbackInfo, diagnosticsState, player, () => false) as any;

    // 直连: 输出同源, 编码器不适用; 浏览器不公开解码器时明确未知
    expect(api.playbackPathLabel()).toBe("原画直连");
    expect(api.playbackEncoderLabel("原画直连")).toBe("不适用（原文件直通）");
    expect(api.playbackClientDecoderLabel()).toContain("未知（浏览器未公开");
    expect(api.mediaSummary({
      videoCodec: "hevc", profile: "Main 10", width: 1920, height: 1080, pixFmt: "yuv420p10le", audioCodec: "ac3",
    })).toContain("HEVC Main 10 1920×1080");
    expect(api.playbackDroppedLabel()).toBe("未知（浏览器未提供）");
    expect(api.playbackThroughputLabel()).toBe("");

    // HLS 新版: remux/audio-only/transcode 区分; 编码器只认会话返回
    playerState.mode = "transcode";
    expect(api.playbackPathLabel()).toBe("兼容转码（旧版电脑端未细分）");
    expect(api.playbackEncoderLabel("兼容转码（旧版电脑端未细分）")).toContain("未知");
    playbackInfo.server = { mode: "remux" };
    expect(api.playbackPathLabel()).toBe("无损重封装");
    expect(api.playbackEncoderLabel("无损重封装")).toBe("不适用（视频直通）");
    playbackInfo.server = { mode: "audio-only" };
    expect(api.playbackPathLabel()).toBe("仅转音频");
    expect(api.playbackEncoderLabel("仅转音频")).toBe("不适用（视频直通）");
    playbackInfo.server = {
      mode: "transcode",
      encoder: { codec: "libx264", hardware: false, label: "libx264" },
      output: { videoCodec: "h264", profile: "High", width: 1920, height: 1080, pixFmt: "yuv420p", audioCodec: "aac", audioProfile: "LC", audioChannels: 2 },
    };
    expect(api.playbackPathLabel()).toBe("全转码");
    expect(api.playbackEncoderLabel("全转码")).toBe("libx264（软件）");
    expect(api.playbackOutputLabel("全转码", null)).toContain("H.264 High 1920×1080");
    expect(api.playbackOutputLabel("全转码", null)).toContain("AAC LC 2 声道");
    playbackInfo.server.encoder = { codec: "h264_nvenc", hardware: true, label: "NVIDIA NVENC" };
    expect(api.playbackEncoderLabel("全转码")).toBe("NVIDIA NVENC（硬件）");

    // 掉帧/吞吐只在可可靠获取时显示
    player.getVideoPlaybackQuality = () => ({ droppedVideoFrames: 7 });
    expect(api.playbackDroppedLabel()).toBe("7 帧");
    diagnosticsState.receiveBytes = 1_000_000;
    diagnosticsState.receiveReadMs = 500;
    expect(api.playbackThroughputLabel()).toBe("16.00 Mbps（接收估计）");
  });
});
