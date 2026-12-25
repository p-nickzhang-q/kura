import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { buildPlan, samePath } from "../src/domain/materialize";
import { openRuntime, type Runtime } from "../src/runtime";
import { organize } from "../src/tasks/organize";
import { organizeVideo } from "../src/tasks/organize-video";
import { repairIndexPaths } from "../src/tasks/repair";
import { scan } from "../src/tasks/scan";

let root: string;
let realLib: string;
let rt: Runtime;

async function touch(path: string, content = "x"): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

/** 最小的横版 PNG 头 (parseImageSize 只读 IHDR 的宽高)。 */
function widePng(): Buffer {
  const bytes = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(800, 16);
  bytes.writeUInt32BE(450, 20);
  return bytes;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-nas-org-"));
  realLib = join(root, "vol", "新库");
  await mkdir(realLib, { recursive: true });
  rt = await openRuntime({ dataDir: join(root, "data") });
  rt.settings = { ...rt.settings, pathMappings: [{ from: "Z:\\新库", to: realLib }] };
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("Windows 逻辑库根在 Linux/NAS 上的整理", () => {
  test("逻辑路径比较: 混合分隔符 / 大小写 / 多余空白", () => {
    expect(samePath("Z:\\新库\\Himari\\MIDA-819\\MIDA-819.mp4", "Z:\\新库/Himari/MIDA-819/MIDA-819.mp4")).toBe(true);
    expect(samePath("Z:\\新库/himari/MIDA-819/MIDA-819.mp4", "Z:\\新库/Himari/MIDA-819/MIDA-819.mp4")).toBe(true);
    expect(samePath("Z:\\新库/神木  麗/SSIS-001/SSIS-001.mp4", "Z:\\新库/神木 麗/SSIS-001/SSIS-001.mp4")).toBe(true);
    expect(samePath("Z:\\新库/a.mp4", "Z:\\新库/b.mp4")).toBe(false);
  });

  test("纯 Windows 反斜杠路径已在目标位置时 skip, 不再被当成 move", async () => {
    const library = { id: 1, name: "库3", root: "Z:\\新库", domain: "av" as const, template: "{actor}/{number}" };
    const plan = await buildPlan(library, [
      {
        path: "Z:\\新库\\Himari\\MIDA-819\\MIDA-819.mp4",
        metadata: {
          key: "MIDA-819",
          number: "MIDA-819",
          contentType: "censored",
          title: "标题",
          actors: ["himari"],
          fieldSources: {},
        },
        phase: { cd: null, part: null, hasSubtitle: false, mosaic: null, definition: null },
      },
    ]);
    expect(plan.libraryRoot).toBe("Z:\\新库");
    expect(plan.entries[0]!.action).toBe("skip");
    expect(plan.entries[0]!.reason).toBe("已在目标位置");
    expect(plan.entries[0]!.to).not.toContain("/app");
    expect(plan.summary.move).toBe(0);
  });

  test("预览/应用: 逻辑根、已到位 skip、根目录文件 move 到映射目录、图/nfo、清理空目录、重扫 unchanged", async () => {
    // 1) 已在目标位置 (模板大小写与磁盘不同)
    await touch(join(realLib, "Himari", "MIDA-819", "MIDA-819.mp4"), "mida");
    // 2) 已在目标位置 (磁盘目录名带多余空白, 模板会合并空格)
    await touch(join(realLib, "神木  麗", "SSIS-001", "SSIS-001.mp4"), "ssis");
    // 3) 在库根的杂乱文件 → 应 move 到 {actor}/{number}/
    await touch(join(realLib, "START-695.mp4"), "start");
    // 4) 在旧目录里的文件 → 应 move 且旧目录被清理
    await touch(join(realLib, "杂乱", "PRUNE-001.mp4"), "prune");

    const library = createLibrary(rt.db, { name: "库3", root: "Z:\\新库", domain: "av", template: "{actor}/{number}" });
    await scan(rt, { library });

    const paths = rt.db.all<{ path: string }>("select path from media_files order by path").map((row) => row.path);
    expect(paths).toContain("Z:\\新库/Himari/MIDA-819/MIDA-819.mp4");
    expect(paths).toContain("Z:\\新库/START-695.mp4");

    // 给条目写标题/演员, 并给 START-695 一张缓存的横版图 (poster/thumb/fanart 同源)
    rt.db.run("update items set title = ?, actors = ? where number = ?", ["MIDA", JSON.stringify(["himari"]), "MIDA-819"]);
    rt.db.run("update items set title = ?, actors = ? where number = ?", ["SSIS", JSON.stringify(["神木 麗"]), "SSIS-001"]);
    const posterUrl = "http://test.local/poster.png";
    const posterFile = join(root, "data", "resources", "poster.png");
    await mkdir(join(root, "data", "resources"), { recursive: true });
    await writeFile(posterFile, widePng());
    rt.db.run("insert into resources (url, path, content_type, size, fetched_at) values (?, ?, 'image/png', 32, unixepoch())", [
      posterUrl,
      posterFile,
    ]);
    rt.db.run("update items set title = ?, actors = ?, poster_urls = ? where number = ?", [
      "START",
      JSON.stringify(["神木麗"]),
      JSON.stringify([posterUrl]),
      "START-695",
    ]);
    rt.db.run("update items set title = ?, actors = ? where number = ?", ["PRUNE", JSON.stringify(["Himari"]), "PRUNE-001"]);

    const preview = await organize(rt, { library });
    expect(preview.plan.libraryRoot).toBe("Z:\\新库");
    expect(preview.plan.libraryRoot.startsWith("/app")).toBe(false);

    const allTargets = preview.plan.entries.flatMap((entry) => [entry.from ?? "", entry.to ?? ""]).filter(Boolean);
    expect(allTargets.every((path) => !path.startsWith("/app"))).toBe(true);
    // 已经不动的两个文件: 已在目标位置 → skip, 不产生 move
    expect(preview.plan.summary.move).toBe(2);
    const midaEntry = preview.plan.entries.find((entry) => entry.action === "skip" && entry.from?.includes("MIDA-819"));
    expect(midaEntry?.reason).toBe("已在目标位置");
    const ssisEntry = preview.plan.entries.find((entry) => entry.action === "skip" && entry.from?.includes("SSIS-001"));
    expect(ssisEntry?.reason).toBe("已在目标位置");

    const startMove = preview.plan.entries.find((entry) => entry.action === "move" && entry.from?.includes("START-695"));
    expect(startMove?.to).toBe("Z:\\新库/神木麗/START-695/START-695.mp4");
    const pruneMove = preview.plan.entries.find((entry) => entry.action === "move" && entry.from?.includes("PRUNE-001"));
    expect(pruneMove?.to).toBe("Z:\\新库/Himari/PRUNE-001/PRUNE-001.mp4");
    // 计划本身不改磁盘
    expect(existsSync(join(realLib, "神木麗", "START-695", "START-695.mp4"))).toBe(false);

    const report = await organize(rt, { library, apply: true });
    expect(report.applied!.every((result) => result.ok)).toBe(true);

    // 真实文件落在映射目录里
    const targetDir = join(realLib, "神木麗", "START-695");
    expect(await readFile(join(targetDir, "START-695.mp4"), "utf8")).toBe("start");
    expect(existsSync(join(realLib, "START-695.mp4"))).toBe(false);
    const nfo = await readFile(join(targetDir, "START-695.nfo"), "utf8");
    expect(nfo).toContain("<num>START-695</num>");
    expect(existsSync(join(targetDir, "START-695-poster.png"))).toBe(true);
    expect(existsSync(join(targetDir, "START-695-thumb.png"))).toBe(true);
    expect(existsSync(join(targetDir, "START-695-fanart.png"))).toBe(true);

    // 第三个文件也搬到了映射目录, 空源目录被清掉
    expect(await readFile(join(realLib, "Himari", "PRUNE-001", "PRUNE-001.mp4"), "utf8")).toBe("prune");
    expect(existsSync(join(realLib, "杂乱"))).toBe(false);
    expect(report.removedDirs).toContain("Z:\\新库/杂乱");

    // 索引里存的是逻辑目标路径
    const dbPaths = rt.db.all<{ path: string }>("select path from media_files order by path").map((row) => row.path);
    expect(dbPaths).toContain("Z:\\新库/神木麗/START-695/START-695.mp4");
    expect(dbPaths).toContain("Z:\\新库/Himari/PRUNE-001/PRUNE-001.mp4");
    expect(dbPaths).not.toContain("Z:\\新库/START-695.mp4");

    // 重扫: 同一文件在目标位置能对上, 不新增也不删除
    const rescanned = await scan(rt, { library });
    expect(rescanned.counts.added).toBe(0);
    expect(rescanned.counts.removed).toBe(0);
    expect(rescanned.counts.unchanged).toBeGreaterThanOrEqual(3);
  });

  test("影视库与 repair-paths: 逻辑库根保持正确, 目标与索引都是逻辑路径", async () => {
    rt.settings = { ...rt.settings, pathMappings: [{ from: "Z:\\影视", to: realLib }] };
    await touch(join(realLib, "源", "某片.rmvb"), "movie");
    const library = createLibrary(rt.db, { name: "影视", root: "Z:\\影视", domain: "video" });
    await scan(rt, { library });
    rt.db.run("insert or ignore into items (number, content_type, domain, title, release_date) values (?,?,?,?,?)", [
      "tmdb:movie:1",
      "",
      "movie",
      "某片",
      "2001-01-01",
    ]);
    const oldPath = "Z:\\影视/源/某片.rmvb";
    rt.db.run("update media_files set number = 'tmdb:movie:1' where path = ?", [oldPath]);

    const preview = await organizeVideo(rt, { library });
    expect(preview.plan.libraryRoot).toBe("Z:\\影视");
    const move = preview.plan.entries.find((entry) => entry.action === "move");
    expect(move?.to).toBe("Z:\\影视/某片 (2001)/某片 (2001).rmvb");

    const report = await organizeVideo(rt, { library, apply: true });
    expect(report.applied!.every((result) => result.ok)).toBe(true);
    expect(await readFile(join(realLib, "某片 (2001)", "某片 (2001).rmvb"), "utf8")).toBe("movie");
    expect(existsSync(join(realLib, "某片 (2001)", "某片 (2001).nfo"))).toBe(true);

    const rescanned = await scan(rt, { library });
    expect(rescanned.counts.added).toBe(0);
    expect(rescanned.counts.removed).toBe(0);

    // 模拟索引又落回旧路径: repair-paths 应给出逻辑目标路径
    rt.db.run("update media_files set path = ? where number = 'tmdb:movie:1'", [oldPath]);
    const repair = await repairIndexPaths(rt, { libraryId: library.id });
    expect(repair.repaired).toHaveLength(1);
    expect(repair.repaired[0]!.to).toBe("Z:\\影视/某片 (2001)/某片 (2001).rmvb");
  });
});
