import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLibrary } from "../src/db/rows";
import { openRuntime, type Runtime } from "../src/runtime";
import { scan } from "../src/tasks/scan";
import { todoCounts, todoFlags } from "../src/tasks/todo";
import { hasOrganizeWork } from "../src/tasks/organize";
import { hasCleanupWork } from "../src/tasks/organize-video";
import { markNfoWritten, nfoPending, readNfoBaseline } from "../src/db/nfo-baseline";

let root: string;
let rt: Runtime;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-todo-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

async function makeMedia(name: string, files: string[]): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  for (const file of files) {
    const target = join(dir, file);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, "x");
  }
  return dir;
}

/** 番号库: 一个文件一个目录, 顺手给条目写上标题(没标题的条目不整理)。 */
async function makeAvLibrary(name: string, numbers: string[], options: { template?: string; actor?: string } = {}) {
  const media = await makeMedia(
    name,
    numbers.map((number) => join(number, `${number}.mp4`)),
  );
  const library = createLibrary(rt.db, {
    name,
    root: media,
    domain: "av",
    ...(options.template === undefined ? {} : { template: options.template }),
  });
  await scan(rt, { library });
  const actor = options.actor ?? null;
  for (const number of numbers) {
    rt.db.run("update items set title = ?, actors = ? where number = ?", [`${number} 标题`, actor ? JSON.stringify([actor]) : "[]", number]);
  }
  return { library, media };
}

describe("待办数字", () => {
  test("影视库按目录数未识别: 一个目录 = 一部片, 不按文件数吓人", async () => {
    const media = await makeMedia("tv", [
      join("某部剧", "某部剧01.mkv"),
      join("某部剧", "某部剧02.mkv"),
      join("另一部", "随便起的名字.mkv"),
    ]);
    const library = createLibrary(rt.db, { name: "影视", root: media, domain: "video" });
    await scan(rt, { library });

    const counts = todoCounts(rt, { libraryId: library.id });
    expect(counts.unparsedDirs).toBe(2);
    expect(counts.unparsedFiles).toBe(3);
    // 一条都没刮过, 但候选是"目录级"的: 未识别的目录不产生刮削候选
    expect(counts.pendingScrape).toBe(0);
    expect(counts.organizeLibraries).toBe(1);
  });

  test("番号制按文件数: 认不出番号的文件没有目录语义", async () => {
    const media = await makeMedia("av", ["没番号的文件.mp4", "ABP-123.mp4"]);
    const library = createLibrary(rt.db, { name: "番号库", root: media, domain: "av" });
    await scan(rt, { library });

    const counts = todoCounts(rt, { libraryId: library.id });
    expect(counts.unparsedDirs).toBe(0);
    expect(counts.unparsedFiles).toBe(1);
  });

  test("不传 libraryId = 全部库相加", async () => {
    const av = await makeMedia("av", ["没番号.mp4"]);
    const video = await makeMedia("video", [join("某剧", "随便.mkv")]);
    const avLibrary = createLibrary(rt.db, { name: "番号库", root: av, domain: "av" });
    const videoLibrary = createLibrary(rt.db, { name: "影视库", root: video, domain: "video" });
    await scan(rt, { library: avLibrary });
    await scan(rt, { library: videoLibrary });

    const counts = todoCounts(rt);
    expect(counts.unparsedDirs).toBe(1);
    expect(counts.unparsedFiles).toBe(2);
    expect(counts.organizeLibraries).toBe(2);
  });

  test("只索引的库连「可整理」都不亮", async () => {
    const media = await makeMedia("video", [join("某剧", "随便.mkv")]);
    const library = createLibrary(rt.db, { name: "影视库", root: media, domain: "video", organizeEnabled: false });
    await scan(rt, { library });

    expect(todoCounts(rt, { libraryId: library.id }).organizeLibraries).toBe(0);
    expect(hasOrganizeWork(rt, library)).toBe(false);
  });
});

/**
 * 存在性判断: 待办页只要知道"有没有活"。
 *
 * 以前这里数数字, 代价是整库跑一遍整理干跑 —— 2 万条目 4.7 秒, 全是同步 syscall,
 * 主进程陪着一起阻塞, 用户看到「未响应」。
 */
describe("可整理: 只回答有没有", () => {
  test("条目还在旧位置 → 有活; 已经搬到模板位置 → 没活", async () => {
    const { library, media } = await makeAvLibrary("av", ["ABP-123", "SSIS-001"], {
      template: "{actor}/{number}",
      actor: "演员甲",
    });
    expect(hasOrganizeWork(rt, library)).toBe(true);

    // 把文件搬到模板算出的位置 (等价于整理跑过一次)
    const { rename } = await import("node:fs/promises");
    const targetDir = join(media, "演员甲", "ABP-123");
    await mkdir(targetDir, { recursive: true });
    await rename(join(media, "ABP-123", "ABP-123.mp4"), join(targetDir, "ABP-123.mp4"));
    rt.db.run("update media_files set path = ? where path = ?", [join(targetDir, "ABP-123.mp4"), join(media, "ABP-123", "ABP-123.mp4")]);
    // 另一个还没搬 —— 一条就够
    expect(hasOrganizeWork(rt, library)).toBe(true);

    const targetDir2 = join(media, "演员甲", "SSIS-001");
    await mkdir(targetDir2, { recursive: true });
    await rename(join(media, "SSIS-001", "SSIS-001.mp4"), join(targetDir2, "SSIS-001.mp4"));
    rt.db.run("update media_files set path = ? where path = ?", [join(targetDir2, "SSIS-001.mp4"), join(media, "SSIS-001", "SSIS-001.mp4")]);
    expect(hasOrganizeWork(rt, library)).toBe(false);
  });

  test("只差大小写不算有活 (Windows 上那是同一个目录)", async () => {
    const { library } = await makeAvLibrary("av", ["BHG-007"], { template: "{actor}/{number}", actor: "Rina" });
    // 真机现场: 磁盘上是 RINA, 模板算出 Rina —— 真计划判"已就位", 字符比较却永远不相等
    rt.db.run("update media_files set path = ? where path like '%BHG-007.mp4'", [
      join(root, "av", "RINA", "BHG-007", "BHG-007.mp4"),
    ]);
    expect(hasOrganizeWork(rt, library)).toBe(false);
  });

  test("没刮削的条目不参与判断 (整理也跳过它们)", async () => {
    const media = await makeMedia("av", [join("ABP-123", "ABP-123.mp4")]);
    const library = createLibrary(rt.db, { name: "av", root: media, domain: "av", template: "{studio}/{number}" });
    await scan(rt, { library });
    // 没有标题 → 整理不会动它 → 不该说"有活"
    expect(hasOrganizeWork(rt, library)).toBe(false);
  });

  test("一次磁盘都不读: 文件根本不存在也照样判断", async () => {
    const { library } = await makeAvLibrary("av", ["ABP-123"], { template: "{actor}/{number}", actor: "演员甲" });
    await rm(join(root, "av"), { recursive: true, force: true });
    // 库根都没了, 纯计算仍然给出正确答案
    expect(hasOrganizeWork(rt, library)).toBe(true);
  });
});

describe("NFO 待回写: 靠基线回答", () => {
  test("从没写过 nfo → 有活; 记过基线且之后没改 → 没活; 再改 → 又有活", async () => {
    const { library } = await makeAvLibrary("av", ["ABP-123", "SSIS-001"]);
    expect(nfoPending(rt, library.id)).toBe(true);
    expect(readNfoBaseline(rt, library.id)).toBeNull();

    markNfoWritten(rt, library.id);
    expect(nfoPending(rt, library.id)).toBe(false);

    // 改一条 (updated_at 推到基线之后) → 又该回写了
    rt.db.run("update items set title = '改过的标题', updated_at = unixepoch() + 60 where number = 'ABP-123'");
    expect(nfoPending(rt, library.id)).toBe(true);
  });

  test("基线按库分开: 另一个库没写过 nfo, 不会因为 A 写过就说没活", async () => {
    const a = await makeAvLibrary("a", ["ABP-123"]);
    const b = await makeAvLibrary("b", ["SSIS-001"]);
    markNfoWritten(rt, a.library.id);
    expect(nfoPending(rt, a.library.id)).toBe(false);
    expect(nfoPending(rt, b.library.id)).toBe(true);
  });
});

describe("空目录: 只回答有没有, 且带预算", () => {
  test("只剩 Kura 生成物的目录算空壳; 有片子的不算", async () => {
    const media = await makeMedia("v", [
      join("某剧 (2001)", "poster.jpg"),
      join("某剧 (2001)", "tvshow.nfo"),
      join("还有片子的剧", "随便.mkv"),
    ]);
    const library = createLibrary(rt.db, { name: "v", root: media, domain: "video" });
    expect(await hasCleanupWork(rt, { libraryId: library.id })).toBe(true);

    // 往里丢一个视频 → 不再是空壳
    await writeFile(join(media, "某剧 (2001)", "第1集.mkv"), "x");
    expect(await hasCleanupWork(rt, { libraryId: library.id })).toBe(false);
  });

  test("预算用完 → null (界面显示「…」), 不假装知道", async () => {
    const media = await makeMedia("v", [join("某剧", "随便.mkv")]);
    const library = createLibrary(rt.db, { name: "v", root: media, domain: "video" });
    expect(await hasCleanupWork(rt, { libraryId: library.id, budgetMs: 0 })).toBeNull();
  });
});

describe("todoFlags: 整理与 NFO 一起问", () => {
  test("新扫的番号库: 整理有活、nfo 有活", async () => {
    const { library } = await makeAvLibrary("av", ["ABP-123"], { template: "{actor}/{number}", actor: "演员甲" });
    const flags = await todoFlags(rt, { libraryId: library.id });
    expect(flags.organize).toBe("todo");
    expect(flags.nfo).toBe("todo");
  });

  test("整理 + 写完 nfo 之后: 两行都清", async () => {
    const { library } = await makeAvLibrary("av", ["ABP-123"], { template: "{actor}/{number}", actor: "演员甲" });
    const { organize } = await import("../src/tasks/organize");
    await organize(rt, { library, apply: true });

    const flags = await todoFlags(rt, { libraryId: library.id });
    // 整理把文件搬到模板位置, 顺手写了 nfo 并记了基线
    expect(flags.organize).toBe("clear");
    expect(flags.nfo).toBe("clear");
    // 空目录单独问 (走目录树, 不在 todoFlags 里)
    expect(await hasCleanupWork(rt, { libraryId: library.id })).toBe(false);
  });

  test("读不到的库不参与: 盘没插时不说一堆有活", async () => {
    const { library } = await makeAvLibrary("av", ["ABP-123"], { template: "{actor}/{number}", actor: "演员甲" });
    await rm(join(root, "av"), { recursive: true, force: true });
    const flags = await todoFlags(rt, { libraryId: library.id });
    expect(flags.organize).toBe("clear");
    expect(flags.nfo).toBe("clear");
  });
});
