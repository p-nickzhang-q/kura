import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { openRuntime, type Runtime } from "../src/runtime";
import { countItems, countMissingPoster, listItemKeys, listItems } from "../src/tasks/scrape";

/**
 * 「缺封面」筛选。
 *
 * 语义是**缓存里没有海报**, 不是"来源没给 url" —— 用户报的问题是"刮削后个别条目
 * 没有封面", 他要的是能一键补图的那批人。判据是 `resources` 表里有没有这条 url
 * (或它裁出来的封面), 全程查库, 不碰文件系统: 逐条 stat 在 2 万条目上会把列表拖死。
 */
let root: string;
let rt: Runtime;
let libraryId: number;

interface Seed {
  number: string;
  poster?: string[];
  cover?: string[];
}

function addItem(library: number, seed: Seed): void {
  const { number } = seed;
  rt.db.run(
    `insert into items (number, content_type, title, plot, field_sources, domain, poster_urls, cover_urls)
     values (?, 'av', ?, '简介', '{}', 'av', ?, ?)`,
    [number, `标题 ${number}`, JSON.stringify(seed.poster ?? []), JSON.stringify(seed.cover ?? [])],
  );
  rt.db.run(`insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, 1, 1)`, [
    `/m/${number}.mp4`,
    library,
    number,
  ]);
}

function addCache(url: string): void {
  rt.db.run(`insert into resources (url, path, content_type, size, fetched_at) values (?, ?, 'image/jpeg', 1, 1)`, [
    url,
    `/cache/${url.replace(/[^a-z0-9]/gi, "_")}.jpg`,
  ]);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-missing-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
  libraryId = createLibrary(rt.db, { name: "库", root: join(root, "media") }).id;
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("跨页全选要的那份 key 清单", () => {
  test("不分页: 一页只取 2 条, 清单仍然是全部 5 条", () => {
    for (const number of ["SSIS-001", "SSIS-002", "SSIS-003", "SSIS-004", "SSIS-005"]) {
      addItem(libraryId, { number });
    }
    // 列表一页只回 2 条
    expect(listItems(rt, { limit: 2, offset: 0 }).length).toBe(2);
    // 全选要的是全部: 少一条就会漏掉那条没下载图片的
    const keys = listItemKeys(rt, {});
    expect(keys.length).toBe(5);
    expect([...keys].sort()).toEqual(["SSIS-001", "SSIS-002", "SSIS-003", "SSIS-004", "SSIS-005"]);
  });

  test("筛选条件与列表同口径", () => {
    addItem(libraryId, { number: "SSIS-001" });
    addItem(libraryId, { number: "SSIS-002", poster: ["https://x/2.jpg"] });
    addCache("https://x/2.jpg");
    // 只看缺封面的 → 只剩第一条
    expect(listItemKeys(rt, { missing: "poster" })).toEqual(["SSIS-001"]);
    expect(listItemKeys(rt, {})).toHaveLength(2);
    // 库过滤一样生效
    const other = createLibrary(rt.db, { name: "别的库", root: join(root, "other") }).id;
    expect(listItemKeys(rt, { libraryId: other })).toEqual([]);
  });

  test("条数与 countItems 一致 (界面上的「全选全部 N 条」不能和实际选出条数对不上)", () => {
    for (let i = 0; i < 12; i++) addItem(libraryId, { number: `ABP-${String(i).padStart(3, "0")}` });
    expect(listItemKeys(rt, {}).length).toBe(countItems(rt, {}));
  });
});

describe("缺封面筛选", () => {
  test("有 url 但还没下到图, 算缺封面", () => {
    addItem(libraryId, { number: "SSIS-001", poster: ["https://x/1.jpg"] });
    expect(listItems(rt, { missing: "poster" }).map((item) => item.key)).toEqual(["SSIS-001"]);
    expect(countMissingPoster(rt)).toBe(1);
  });

  test("原图已缓存就不算", () => {
    addItem(libraryId, { number: "SSIS-001", poster: ["https://x/1.jpg"] });
    addCache("https://x/1.jpg");
    expect(listItems(rt, { missing: "poster" })).toEqual([]);
    expect(countMissingPoster(rt)).toBe(0);
  });

  test("只缓存了裁出来的封面也算 —— 展开图下过就够了", () => {
    addItem(libraryId, { number: "SSIS-001", poster: ["https://x/wrap.jpg"] });
    addCache("https://x/wrap.jpg#cover");
    expect(listItems(rt, { missing: "poster" })).toEqual([]);
  });

  test("封面在左的片子缓存的是 #cover-left, 同样算有", () => {
    addItem(libraryId, { number: "SONE-682", poster: ["https://x/wrap.jpg"] });
    addCache("https://x/wrap.jpg#cover-left");
    expect(countMissingPoster(rt)).toBe(0);
  });

  test("cover_urls 里的图也能顶替 poster", () => {
    addItem(libraryId, { number: "SSIS-001", cover: ["https://x/c.jpg"] });
    addCache("https://x/c.jpg");
    expect(countMissingPoster(rt)).toBe(0);
  });

  test("一条 url 都没有 (本地 ugc) 也算缺 —— 它确实没封面", () => {
    addItem(libraryId, { number: "MY-001" });
    expect(countMissingPoster(rt)).toBe(1);
  });

  test("计数与列表同口径, 且按库限定", async () => {
    const other = createLibrary(rt.db, { name: "另一个库", root: join(root, "media2") }).id;
    addItem(libraryId, { number: "SSIS-001" });
    addItem(libraryId, { number: "SSIS-002", poster: ["https://x/2.jpg"] });
    addCache("https://x/2.jpg");
    addItem(other, { number: "SSIS-003" });

    expect(countMissingPoster(rt, { libraryId })).toBe(1);
    expect(listItems(rt, { missing: "poster", libraryId }).map((item) => item.key)).toEqual(["SSIS-001"]);
    expect(countItems(rt, { missing: "poster", libraryId })).toBe(1);
    expect(countMissingPoster(rt)).toBe(2);
  });
});
