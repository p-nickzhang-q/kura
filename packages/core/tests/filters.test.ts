import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { syncItemActors } from "../src/db/actors";
import { openRuntime, type Runtime } from "../src/runtime";
import { countItems, itemFacets, listItems } from "../src/tasks/scrape";

/**
 * 筛选抽屉的数据层: 多选标签 (AND) / 多选演员 (OR) / 每个维度的候选值。
 */
let root: string;
let rt: Runtime;
let libraryId: number;

interface Seed {
  number: string;
  tags?: string[];
  actors?: string[];
  studio?: string;
  label?: string;
  series?: string;
  directors?: string[];
  contentType?: string;
  domain?: string;
  favorites?: boolean;
}

function add(seed: Seed): void {
  rt.db.run(
    `insert into items (number, content_type, title, plot, field_sources, domain, tags, actors, studio, label, series, directors, favorited_at)
     values (?, ?, ?, '简介', '{}', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      seed.number,
      seed.contentType ?? "censored",
      `标题 ${seed.number}`,
      seed.domain ?? "av",
      JSON.stringify(seed.tags ?? []),
      JSON.stringify(seed.actors ?? []),
      seed.studio ?? null,
      seed.label ?? null,
      seed.series ?? null,
      JSON.stringify(seed.directors ?? []),
      seed.favorites ? 1 : null,
    ],
  );
  rt.db.run(`insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, 1, 1)`, [
    `/m/${seed.number}.mp4`,
    libraryId,
    seed.number,
  ]);
  syncItemActors(rt.db, seed.number);
}

const keys = (options: Parameters<typeof listItems>[1]) => listItems(rt, options).map((item) => item.key).sort();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-filters-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
  libraryId = createLibrary(rt.db, { name: "库", root: join(root, "media") }).id;
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("标签多选: 同时包含 (AND)", () => {
  test("两个标签 = 都要有; 选得越多剩得越少", () => {
    add({ number: "A-001", tags: ["中出", "巨乳"] });
    add({ number: "A-002", tags: ["中出"] });
    add({ number: "A-003", tags: ["巨乳"] });
    add({ number: "A-004", tags: ["中出", "巨乳", "NTR"] });

    expect(keys({ tags: ["中出"] })).toEqual(["A-001", "A-002", "A-004"]);
    // AND: 只有同时带两个的
    expect(keys({ tags: ["中出", "巨乳"] })).toEqual(["A-001", "A-004"]);
    expect(keys({ tags: ["中出", "巨乳", "NTR"] })).toEqual(["A-004"]);
  });

  test("单个 tag 与 tags 一个元素等价 (--tag 的老用法不能坏)", () => {
    add({ number: "A-001", tags: ["中出"] });
    add({ number: "A-002", tags: ["巨乳"] });
    expect(keys({ tag: "中出" })).toEqual(["A-001"]);
    expect(keys({ tags: ["中出"] })).toEqual(["A-001"]);
  });

  test("标签大小写不敏感, 重复值只算一次", () => {
    add({ number: "A-001", tags: ["NTR", "巨乳"] });
    expect(keys({ tags: ["ntr", "NTR"] })).toEqual(["A-001"]);
  });

  test("countItems 与列表同口径 (共 N 条不能和列表长度对不上)", () => {
    add({ number: "A-001", tags: ["中出", "巨乳"] });
    add({ number: "A-002", tags: ["中出"] });
    expect(countItems(rt, { tags: ["中出", "巨乳"] })).toBe(1);
    expect(listItems(rt, { tags: ["中出", "巨乳"] }).length).toBe(1);
  });
});

describe("演员多选: 任一 (OR)", () => {
  test("两个演员 = 命中任意一个就行", () => {
    add({ number: "A-001", actors: ["三上悠亜"] });
    add({ number: "A-002", actors: ["深田えいみ"] });
    add({ number: "A-003", actors: ["河北彩花"] });

    expect(keys({ actors: ["三上悠亜", "深田えいみ"] })).toEqual(["A-001", "A-002"]);
    // 单个 actor 与 actors 一个元素等价
    expect(keys({ actor: "三上悠亜" })).toEqual(["A-001"]);
  });

  test("演员名归一化后匹配 (全半角/空白差异不影响)", () => {
    add({ number: "A-001", actors: ["三上 悠亜"] });
    expect(keys({ actors: ["三上悠亜"] })).toEqual(["A-001"]);
  });
});

describe("空 content_type (影视域条目)", () => {
  test("untyped 只命中空串, 与 countItems 同口径; 和 type 同时给时两条都生效", () => {
    add({ number: "M-001", contentType: "", domain: "movie" });
    add({ number: "M-002", contentType: "", domain: "tv" });
    add({ number: "A-001", contentType: "censored" });

    expect(keys({ untyped: true })).toEqual(["M-001", "M-002"]);
    expect(countItems(rt, { untyped: true })).toBe(2);

    // type 与 untyped 同时给: 字面上不可能同时等于具体类型又为空, 所以为空集
    expect(keys({ type: "censored", untyped: true })).toEqual([]);
    expect(countItems(rt, { type: "censored", untyped: true })).toBe(0);
    // 原有 type 筛选不受影响
    expect(keys({ type: "censored" })).toEqual(["A-001"]);

    // facets 仍保留空字符串取值 (页面负责映射成「影视」)
    expect(itemFacets(rt).type).toEqual(expect.arrayContaining([{ value: "", count: 2 }]));
  });
});

describe("候选值 (itemFacets)", () => {
  test("每个维度给值 + 条数, 按条数倒序", () => {
    add({ number: "A-001", tags: ["中出", "巨乳"], actors: ["三上悠亜"], studio: "S1", label: "S1 厂牌", series: "系列一" });
    add({ number: "A-002", tags: ["中出"], actors: ["三上悠亜"], studio: "S1" });
    add({ number: "A-003", tags: ["NTR"], actors: ["河北彩花"], studio: "MOODYZ", contentType: "uncensored" });

    const facets = itemFacets(rt, { libraryId });
    expect(facets.tags).toEqual([
      { value: "中出", count: 2 },
      { value: "NTR", count: 1 },
      { value: "巨乳", count: 1 },
    ]);
    expect(facets.actors[0]).toEqual({ value: "三上悠亜", count: 2 });
    expect(facets.studios[0]).toEqual({ value: "S1", count: 2 });
    expect(facets.labels).toEqual([{ value: "S1 厂牌", count: 1 }]);
    expect(facets.series).toEqual([{ value: "系列一", count: 1 }]);
    expect(facets.type.map((facet) => facet.value).sort()).toEqual(["censored", "uncensored"]);
  });

  test("状态/标记的计数与筛选结果一致", () => {
    add({ number: "A-001", favorites: true });
    add({ number: "A-002" });
    rt.db.run("update items set title = null where number = 'A-002'"); // 没标题 = 待刮削

    const facets = itemFacets(rt, { libraryId });
    expect(facets.favorites).toBe(1);
    expect(facets.scraped).toBe(1);
    expect(facets.unscraped).toBe(1);
    expect(listItems(rt, { favorite: true }).length).toBe(facets.favorites);
    expect(listItems(rt, { state: "unscraped" }).length).toBe(facets.unscraped);
  });

  test("只统计这个库里的 (选了什么库, 数字就是那个库的)", () => {
    add({ number: "A-001", tags: ["中出"] });
    const other = createLibrary(rt.db, { name: "别的库", root: join(root, "other") }).id;
    rt.db.run("insert into items (number, content_type, title, field_sources, domain, tags) values ('B-001', 'censored', 'x', '{}', 'av', ?)", [
      JSON.stringify(["别的库标签"]),
    ]);
    rt.db.run("insert into media_files (path, library_id, number, size, mtime_ms) values ('/o/1.mp4', ?, 'B-001', 1, 1)", [other]);

    expect(itemFacets(rt, { libraryId }).tags.map((facet) => facet.value)).toEqual(["中出"]);
    expect(itemFacets(rt, {}).tags.map((facet) => facet.value).sort()).toEqual(["中出", "别的库标签"]);
  });
});
