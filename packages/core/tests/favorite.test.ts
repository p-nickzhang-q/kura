import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { openRuntime, type Runtime } from "../src/runtime";
import { countFavorites, setFavorite } from "../src/tasks/favorite";
import { countItems, listItems } from "../src/tasks/scrape";
import { AppError } from "../src/exit";

/**
 * 收藏 = 条目上的一个时间戳, 不是片单。
 *
 * 直接落真库: 语义有一半在 SQL 里 (`favorited_at is not null`、按库计数), mock 掉的
 * 恰恰是要验的那部分。行是手插的 —— 这里验的是查询, 不是 scan。
 */
let root: string;
let rt: Runtime;
let libraryId: number;

function addItem(library: number, number: string, favoritedAt: number | null = null): void {
  rt.db.run(
    `insert into items (number, content_type, title, plot, field_sources, domain, favorited_at)
     values (?, 'av', ?, '简介', '{}', 'av', ?)`,
    [number, `标题 ${number}`, favoritedAt],
  );
  rt.db.run(`insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, 1, 1)`, [
    `/m/${number}.mp4`,
    library,
    number,
  ]);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-favorite-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
  libraryId = createLibrary(rt.db, { name: "库", root: join(root, "media") }).id;
  addItem(libraryId, "SSIS-001");
  addItem(libraryId, "SSIS-002");
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("收藏", () => {
  test("收藏后 favorite 筛选只剩这一条, 取消后回到全部", () => {
    const marked = setFavorite(rt, "SSIS-001", true);
    expect(marked.favoritedAt).toBeGreaterThan(0);

    const favorites = listItems(rt, { favorite: true });
    expect(favorites.map((item) => item.key)).toEqual(["SSIS-001"]);
    expect(favorites[0]!.favoritedAt).toBe(marked.favoritedAt);
    // 计数与列表必须同口径, 否则「★ 收藏 1」点进去是空的
    expect(countItems(rt, { favorite: true })).toBe(1);
    expect(countFavorites(rt)).toBe(1);

    expect(setFavorite(rt, "SSIS-001", false).favoritedAt).toBeNull();
    expect(listItems(rt, { favorite: true })).toEqual([]);
    expect(countFavorites(rt)).toBe(0);
    // 取消收藏不等于删条目
    expect(listItems(rt, {}).length).toBe(2);
  });

  test("番号大小写不敏感", () => {
    expect(setFavorite(rt, "ssis-001", true).key).toBe("SSIS-001");
    expect(countFavorites(rt)).toBe(1);
  });

  test("条目不存在就抛 NOT_FOUND, 不静默成功", () => {
    expect(() => setFavorite(rt, "NOPE-999", true)).toThrow(AppError);
  });

  test("按库计数: 另一个库里的收藏不算进来", () => {
    const otherRoot = join(root, "other");
    const other = createLibrary(rt.db, { name: "另一个库", root: otherRoot }).id;
    addItem(other, "SSIS-003");

    setFavorite(rt, "SSIS-001", true);
    setFavorite(rt, "SSIS-003", true);

    expect(countFavorites(rt)).toBe(2);
    expect(countFavorites(rt, { libraryId })).toBe(1);
    expect(listItems(rt, { favorite: true, libraryId }).map((item) => item.key)).toEqual(["SSIS-001"]);
  });
});
