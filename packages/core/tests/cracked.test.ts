import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { DEFAULT_CRACKED_KEYWORDS, isCrackedName, normalizeCrackedKeywords } from "../src/domain/identify";
import { saveSettings } from "../src/config";
import { openRuntime, type Runtime } from "../src/runtime";
import { countCracked, listItems } from "../src/tasks/scrape";
import { scan } from "../src/tasks/scan";

let root: string;
let rt: Runtime;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-cracked-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
});
afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("破解判定: 只看文件名", () => {
  test("中文关键字按子串命中", () => {
    for (const name of [
      "MNGS-087-U无码破解.mp4",
      "JUR-645 无码.mp4",
      "ABP-123 無碼.mp4",
      "ABP-124 无修正.mp4",
      "ABP-125 無修正.mp4",
      "SSIS-001 破解版.mp4",
    ]) {
      expect(isCrackedName(name)).toBe(true);
    }
  });

  test("拉丁关键字按整词命中 (u / uc / un / ltx / leaked)", () => {
    for (const name of [
      "ABC-123-U.mp4",
      "ABC-123-UC.mp4",
      "ABC-123 UN.mp4",
      "SNOS-469 LTX.mp4",
      "SNOS-469 LTX模型破解.mkv",
      "ABC-123 uncensored.mp4",
      "ABC-123-uncen.mp4",
      "ABC-123 decensored.mp4",
      "ABC-123-leaked.mp4",
      "[javdb.com]ABC-123 uncensored",
    ]) {
      expect(isCrackedName(name)).toBe(true);
    }
  });

  test("不该命中的: 普通文件名 / 中字 / AI 超分修复", () => {
    for (const name of [
      "SSIS-100.mp4",
      "SSIS-100-C.mp4",
      "SSIS-100-ch.mp4",
      "ABC-123 AI修复.mp4",
      "ABC-123-1080p.mp4",
      "ABP-123 中文字幕.mp4",
      "UHD-123.mp4",
      "UNKNOWN-123.mp4",
    ]) {
      expect(isCrackedName(name)).toBe(false);
    }
  });

  test("判定只认文件名, 目录名里的字不参与", () => {
    const dir = `/media/无码破解专区/SSIS-100.mp4`;
    expect(isCrackedName(dir)).toBe(false);
  });
});

describe("关键字可配置", () => {
  test("默认表就是那套词, 且 ai 不在里面", () => {
    expect(DEFAULT_CRACKED_KEYWORDS).toContain("无码");
    expect(DEFAULT_CRACKED_KEYWORDS).toContain("uc");
    expect(DEFAULT_CRACKED_KEYWORDS).not.toContain("ai");
    expect(isCrackedName("ABC-123 AI修复.mp4", DEFAULT_CRACKED_KEYWORDS)).toBe(false);
  });

  test("自己加词就生效; 传空表 = 关掉判定", () => {
    // 默认表认不出「复刻」, 加进去就认得出了
    expect(isCrackedName("ABC-123 4K复刻.mp4")).toBe(false);
    expect(isCrackedName("ABC-123 4K复刻.mp4", ["复刻"])).toBe(true);
    // 空表: 连 无码破解 都不算
    expect(isCrackedName("MNGS-087-U无码破解.mp4", [])).toBe(false);
  });

  test("短拉丁整词比, 中文与长词子串比", () => {
    // `u` 是整词: `uncut` / `UHD` 不该命中
    expect(isCrackedName("ABC-123 uncut.mp4", ["u"])).toBe(false);
    expect(isCrackedName("UHD-123.mp4", ["u"])).toBe(false);
    expect(isCrackedName("ABC-123-U.mp4", ["u"])).toBe(true);
    // 四个字母以上按子串: `leak` 要能命中 `leaked`
    expect(isCrackedName("ABC-123-leaked.mp4", ["leak"])).toBe(true);
    // 中文按子串: 粘着别的字也认
    expect(isCrackedName("MNGS-087-U无码破解.mp4", ["破解"])).toBe(true);
  });

  test("词表清洗: 去空白、转小写、去重", () => {
    expect(normalizeCrackedKeywords([" 无码 ", "无码", "UC", "uc", "", null])).toEqual(["无码", "uc"]);
    expect(normalizeCrackedKeywords(undefined)).toEqual([]);
  });

  test("改设置后重扫一次就按新词表重判 (orig_name 不用重记)", async () => {
    const media = join(root, "media");
    await mkdir(media, { recursive: true });
    const library = createLibrary(rt.db, { name: "库", root: media });
    await writeFile(join(media, "ABC-123 4K复刻.mp4"), "video");
    // 默认表认不出「复刻」
    await saveSettings(rt.paths, { crackedKeywords: DEFAULT_CRACKED_KEYWORDS });
    rt.settings = { ...rt.settings, crackedKeywords: DEFAULT_CRACKED_KEYWORDS };
    await scan(rt, { library });
    expect(countCracked(rt)).toBe(0);

    // 加上「复刻」→ 重扫 → 标上了
    await saveSettings(rt.paths, { crackedKeywords: [...DEFAULT_CRACKED_KEYWORDS, "复刻"] });
    rt.settings = { ...rt.settings, crackedKeywords: [...DEFAULT_CRACKED_KEYWORDS, "复刻"] };
    await scan(rt, { library });
    expect(countCracked(rt)).toBe(1);
    // 原始文件名一直留着
    expect(rt.db.get<{ orig_name: string }>("select orig_name from media_files where number = 'ABC-123'")?.orig_name).toBe(
      "ABC-123 4K复刻.mp4",
    );
  });
});

describe("扫描把原始文件名与破解标记记下来", () => {
  test("扫完之后改名 (整理), 重扫仍然认得出是破解版", async () => {
    const media = join(root, "media");
    await mkdir(media, { recursive: true });
    const library = createLibrary(rt.db, { name: "库", root: media });
    const before = join(media, "MNGS-087-U无码破解.mp4");
    await writeFile(before, "video");
    await scan(rt, { library });

    const row = () =>
      rt.db.get<{ orig_name: string; cracked: number }>("select orig_name, cracked from media_files where number = 'MNGS-087'");
    expect(row()).toEqual({ orig_name: "MNGS-087-U无码破解.mp4", cracked: 1 });
    expect(countCracked(rt)).toBe(1);
    expect(listItems(rt, { cracked: true }).map((item) => item.cracked)).toEqual([true]);

    // 整理把文件改名成 番号.mp4 —— 关键字当场就没了
    const after = join(media, "MNGS-087.mp4");
    await rename(before, after);
    rt.db.run("update media_files set path = ? where path = ?", [after, before]);
    await scan(rt, { library });

    // 当前路径已经不带关键字, 但 orig_name 还在 → 仍然算破解
    expect(row()).toEqual({ orig_name: "MNGS-087-U无码破解.mp4", cracked: 1 });
    expect(listItems(rt, { cracked: true }).length).toBe(1);
  });

  test("普通文件不算; 同一番号有一份破解版就算", async () => {
    const media = join(root, "media");
    await mkdir(media, { recursive: true });
    const library = createLibrary(rt.db, { name: "库", root: media });
    await writeFile(join(media, "SSIS-100.mp4"), "a");
    await writeFile(join(media, "SSIS-200.mp4"), "b");
    await writeFile(join(media, "SSIS-200-UC.mp4"), "c");
    await scan(rt, { library });

    expect(listItems(rt, { cracked: true }).map((item) => item.key)).toEqual(["SSIS-200"]);
    expect(countCracked(rt)).toBe(1);
    // 不带筛选时两条都在, 且只有破解那条带标记
    const all = listItems(rt, {});
    expect(all.length).toBe(2);
    expect(all.find((item) => item.key === "SSIS-100")?.cracked).toBeUndefined();
    expect(all.find((item) => item.key === "SSIS-200")?.cracked).toBe(true);
  });

  test("库过滤与筛选叠加 (countCracked 与列表同口径)", async () => {
    const media = join(root, "media");
    const other = join(root, "other");
    await mkdir(media, { recursive: true });
    await mkdir(other, { recursive: true });
    const library = createLibrary(rt.db, { name: "库A", root: media });
    const second = createLibrary(rt.db, { name: "库B", root: other });
    await writeFile(join(media, "SSIS-100-U.mp4"), "a");
    await writeFile(join(other, "SSIS-200-U.mp4"), "b");
    await scan(rt, { library });
    await scan(rt, { library: second });

    expect(countCracked(rt)).toBe(2);
    expect(countCracked(rt, { libraryId: library.id })).toBe(1);
    expect(listItems(rt, { cracked: true, libraryId: library.id }).map((item) => item.key)).toEqual(["SSIS-100"]);
  });
});
