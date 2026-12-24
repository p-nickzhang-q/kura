import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { openRuntime, type Runtime } from "../src/runtime";
import { listItemKeys, listItems } from "../src/tasks/scrape";

let root: string;
let rt: Runtime;
let libA: number;
let libB: number;

function addItem(number: string, updatedAt: number, title = number): void {
  rt.db.run(
    `insert into items (number, content_type, title, field_sources, domain, updated_at)
     values (?, 'av', ?, '{}', 'av', ?)`,
    [number, title, updatedAt],
  );
}

function addFile(path: string, libraryId: number, number: string, seenAt: number): void {
  rt.db.run(
    `insert into media_files (path, library_id, number, size, mtime_ms, seen_at)
     values (?, ?, ?, 1, 1, ?)`,
    [path, libraryId, number, seenAt],
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-item-order-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
  libA = createLibrary(rt.db, { name: "A 库", root: join(root, "a"), domain: "av" }).id;
  libB = createLibrary(rt.db, { name: "B 库", root: join(root, "b"), domain: "av" }).id;
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("条目列表默认排序: 文件加入顺序倒序", () => {
  test("多文件取最大 seen_at; 无文件条目排最后; 不按 updated_at 窜位", () => {
    addItem("AAA-001", 9000); // 最新文件 max 500, 但 updated_at 最大
    addItem("BBB-002", 1000); // 文件 300
    addItem("CCC-003", 9999); // 没有文件
    addItem("DDD-004", 10); // 两个文件 100 / 500, 取最大值 500
    addFile("/a/1-1.mp4", libA, "AAA-001", 500);
    addFile("/a/2.mp4", libA, "BBB-002", 300);
    addFile("/a/4a.mp4", libA, "DDD-004", 100);
    addFile("/a/4b.mp4", libA, "DDD-004", 500);

    const keys = listItems(rt, {}).map((item) => item.key);
    // AAA 与 DDD 最新都是 500: updated_at 倒序决定前后; 同秒也仍稳定
    expect(keys).toEqual(["AAA-001", "DDD-004", "BBB-002", "CCC-003"]);
    expect(listItemKeys(rt, {})).toEqual(keys);
  });

  test("同一秒入库的条目靠 updated_at / number 稳定排序, 翻页不重不漏", () => {
    addItem("ZZZ-001", 100, "同秒 Z");
    addItem("AAA-002", 100, "同秒 A");
    addItem("MMM-003", 200, "同秒 M");
    addItem("CCC-004", 50, "同秒 C");
    for (const [index, number] of ["ZZZ-001", "AAA-002", "MMM-003", "CCC-004"].entries()) {
      addFile(`/a/tie-${index}.mp4`, libA, number, 777);
    }

    const all = listItems(rt, {}).map((item) => item.key);
    // seen_at 相同 -> updated_at desc -> number asc
    expect(all).toEqual(["MMM-003", "AAA-002", "ZZZ-001", "CCC-004"]);

    const paged: string[] = [];
    for (let offset = 0; offset < all.length; offset += 2) {
      paged.push(...listItems(rt, { limit: 2, offset }).map((item) => item.key));
    }
    expect(paged).toEqual(all);
  });

  test("按库筛选时用该库内文件的最新 seen_at", () => {
    addItem("AAA-001", 1);
    addItem("BBB-002", 2);
    // A 在 B 库有更新的文件, 但在 A 库内比 B 旧
    addFile("/a/1.mp4", libA, "AAA-001", 100);
    addFile("/b/1.mp4", libB, "AAA-001", 900);
    addFile("/a/2.mp4", libA, "BBB-002", 500);

    expect(listItems(rt, {}).map((item) => item.key)).toEqual(["AAA-001", "BBB-002"]);
    expect(listItems(rt, { libraryId: libA }).map((item) => item.key)).toEqual(["BBB-002", "AAA-001"]);
    expect(listItemKeys(rt, { libraryId: libA })).toEqual(["BBB-002", "AAA-001"]);
  });

  test("显式 sort updated 仍按 items.updated_at, 不受 seen_at 影响", () => {
    addItem("AAA-001", 9000);
    addItem("BBB-002", 1000);
    addFile("/a/1.mp4", libA, "AAA-001", 100);
    addFile("/a/2.mp4", libA, "BBB-002", 500);

    expect(listItems(rt, { sort: { field: "updated", desc: true } }).map((item) => item.key)).toEqual([
      "AAA-001",
      "BBB-002",
    ]);
    expect(listItems(rt, { sort: { field: "updated" } }).map((item) => item.key)).toEqual([
      "BBB-002",
      "AAA-001",
    ]);
  });
});
