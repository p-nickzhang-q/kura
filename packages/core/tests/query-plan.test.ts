import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { openRuntime, type Runtime } from "../src/runtime";
import { MISSING_POSTER_WHERE, countExhausted, countMissingPoster, countPending, itemOrderBy } from "../src/tasks/scrape";

/**
 * 守住"按库限定条目"那条查询的复杂度。
 *
 * 已知问题 #1 (B 站反馈"上万条目翻页假死") 的真因: `exists (… m.number = items.number
 * and m.library_id = ?)` 被优化器挑中只有 library_id 的索引, 于是 items 的每一行都要
 * 扫一遍这个库的全部 media_files —— 2 万条目 10.6 秒。
 *
 * 这里不测耗时(CI 机器快慢不一, 会变成 flaky), 而是直接断言查询计划: 计划里出现
 * 全表 SCAN media_files 就说明退化回 n×n 了。
 */

let root: string;
let rt: Runtime;
let libraryId: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-qplan-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
  libraryId = createLibrary(rt.db, { name: "库", root: join(root, "media"), domain: "video" }).id;

  rt.db.run("begin");
  for (let i = 0; i < 50; i++) {
    rt.db.run(
      `insert into items (number, content_type, title, plot, field_sources, domain, scrape_attempts)
       values (?, 'av', ?, '简介', '{}', 'av', ?)`,
      [`ABP-${String(i).padStart(3, "0")}`, `标题${i}`, i % 3 === 0 ? 5 : 0],
    );
    rt.db.run(`insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, 1, 1)`, [
      `/m/${i}.mp4`,
      libraryId,
      `ABP-${String(i).padStart(3, "0")}`,
    ]);
  }
  rt.db.run("commit");
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

function plan(sql: string, ...params: unknown[]): string[] {
  return rt.db.all<{ detail: string }>(`explain query plan ${sql}`, params).map((row) => row.detail);
}

describe("按库限定条目的查询不许退化成全表扫", () => {
  test("media_files 上有 (library_id, number) 复合索引, 旧的单列索引已删", () => {
    const names = rt.db.all<{ name: string }>("pragma index_list(media_files)").map((row) => row.name);
    expect(names).toContain("media_files_library_number");
    // 单列索引是复合索引的前缀, 留着只会让写放大 + 让优化器再次挑错
    expect(names).not.toContain("media_files_library");
  });

  test("correlated exists 写法走覆盖索引, 不扫全表", () => {
    // 别的模块 (nfo-tv / scrape-show / rows) 还在用这个写法, 计划必须是对的
    const lines = plan(
      `select count(*) from items
       where exists (select 1 from media_files m where m.number = items.number and m.library_id = ${libraryId})`,
    );
    const joined = lines.join("\n");
    expect(joined).toContain("media_files_library_number");
    expect(joined).not.toContain("SCAN m");
  });

  test("countPending / countExhausted 的库过滤走 in 子查询, 不是逐行 exists", () => {
    const lines = plan(
      `select count(*) from items
       where content_type <> 'ugc' and scrape_attempts < 5
         and items.number in (select number from media_files where library_id = ${libraryId} and number is not null)`,
    );
    const joined = lines.join("\n");
    expect(joined).toContain("LIST SUBQUERY");
    expect(joined).toContain("media_files_library_number");
  });

  test("默认排序按最新文件 seen_at 倒序时走 media_files 索引, 不扫全表", () => {
    const all = itemOrderBy(undefined);
    const allJoined = plan(
      `select items.number from items ${all.sql} limit 50 offset 0`,
      ...all.params,
    ).join("\n");
    expect(allJoined).toContain("media_files_number");
    expect(allJoined).not.toContain("SCAN m");
    expect(allJoined).not.toContain("SCAN media_files");

    const scoped = itemOrderBy(undefined, libraryId);
    const scopedJoined = plan(
      `select items.number from items where items.number in (select number from media_files where library_id = ${libraryId} and number is not null) ${scoped.sql} limit 50 offset 0`,
      ...scoped.params,
    ).join("\n");
    expect(scopedJoined).toContain("media_files_library_number");
    expect(scopedJoined).not.toContain("SCAN m");
    expect(scopedJoined).not.toContain("SCAN media_files");
  });

  test("缺封面筛选靠 resources 主键做点查, 不扫 resources 表", () => {
    const joined = plan(`select count(*) from items where ${MISSING_POSTER_WHERE}`).join("\n");
    // 缺封面本身要扫 items (没有对应的索引列), 但每条只有 1~3 个 url, 点查足够快
    expect(joined).toContain("SCAN items");
    expect(joined).toContain("sqlite_autoindex_resources_1");
    expect(joined).not.toContain("SCAN r");
    // 真调用不报错, 且与计数一致
    expect(countMissingPoster(rt)).toBe(50);
  });

  test("真调用能跑, 且库过滤真的在生效 (不是算全库)", () => {
    // 另一个库里的条目不该被算进这个库
    const other = createLibrary(rt.db, { name: "别的库", root: join(root, "media2"), domain: "video" }).id;
    rt.db.run(
      // 没标题 = 一定算待刮, 用它来验"库过滤真的生效"
      `insert into items (number, content_type, title, field_sources, domain) values ('OTHER-001', 'av', null, '{}', 'av')`,
    );
    rt.db.run(`insert into media_files (path, library_id, number, size, mtime_ms) values ('/o/1.mp4', ?, 'OTHER-001', 1, 1)`, [
      other,
    ]);

    const scoped = countPending(rt, { libraryId });
    const all = countPending(rt);
    expect(all).toBe(scoped + 1);
    expect(countExhausted(rt, { libraryId })).toBeLessThanOrEqual(scoped);
  });
});
