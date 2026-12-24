import type { Runtime } from "../runtime";
import { resolveRealPath } from "../path-map";
import { isLibraryReachable } from "../db/volume";
import { findLibrary, listLibraries } from "../db/rows";
import { countUnrecognized } from "./bind";
import { hasOrganizeVideoWork } from "./organize-video";
import { hasOrganizeWork } from "./organize";
import { nfoPending } from "../db/nfo-baseline";
import { recoverFromNfo } from "./nfo-recover";
import { countFiles } from "./scan";
import { countPending } from "./scrape";
import { countPendingTranslation } from "./translate";

/**
 * "待办"页要的东西, 分两种问法:
 *
 *  - `todoCounts()` —— 便宜的, 全是 SQL 计数, 毫秒级, 给数字;
 *  - `todoFlags()`  —— 贵的那三行 (整理 / NFO / 空目录), **只回答有没有**。
 *
 * 为什么不再给那三行数字: 数字必须遍历完 (2 万条目跑一次整理干跑 4.7 秒, 还全是
 * 同步 syscall, 主进程陪着一起死); 存在性只要找到第一个。待办页是"指路牌",
 * 准确数量点进去的预览里给。
 */

/** 便宜的: 全是 SQL 计数, 毫秒级。 */
export interface TodoCounts {
  /** 认不出番号/片名的目录数 (影视: 一个目录 = 一部; 番号制: 无意义的 0)。 */
  unparsedDirs: number;
  unparsedFiles: number;
  pendingScrape: number;
  pendingTranslate: number;
  /** 范围内的库里有几个允许整理 —— 全关了就不显示"可整理"这一行。 */
  organizeLibraries: number;
}

/**
 * 三态: 有活 / 没活 / 没查完。
 *
 * 待办页要的是"指路牌": 点进去才知道有多少。所以贵的那几行只回答**有没有** ——
 * 计数必须遍历完, 存在性只要找到第一个 (见 `hasOrganizeWork` / `hasCleanupWork`)。
 */
export type TodoFlag = "todo" | "clear" | "unknown";

export interface TodoFlags {
  /** 有允许整理的库, 且至少一条目目标路径与现在不一样。 */
  organize: TodoFlag;
  /** 库里的改动还没写进 .nfo。 */
  nfo: TodoFlag;
}

/**
 * "从 NFO 恢复"能恢复多少。
 *
 * 单独一个函数而不是塞进 `todoPlans`: 那边要跑整理计划(遍历全部文件)+ nfo 比对,
 * 在移动硬盘上实测 **11.9 秒** —— 而这一行是"换电脑第一眼要看的东西", 压在后面
 * 就等于看不到。这里只读未绑定文件旁边的 nfo, 一两秒。
 */
export async function todoRecover(
  rt: Runtime,
  options: { libraryId?: number } = {},
): Promise<{ shows: number; movies: number; locals: number; files: number; unbound: number; needsScan: boolean }> {
  let shows = 0;
  let movies = 0;
  let locals = 0;
  let files = 0;
  let unbound = 0;
  let needsScan = false;
  for (const library of scopeLibraries(rt, options.libraryId)) {
    if (library.domain !== "video") continue;
    const report = await recoverFromNfo(rt, { libraryId: library.id });
    shows += report.shows;
    movies += report.movies;
    locals += report.locals;
    files += report.files;
    unbound += report.unbound;
    needsScan = needsScan || report.needsScan;
  }
  return { shows, movies, locals, files, unbound: needsScan ? 0 : unbound, needsScan };
}

/** 待办数字里的"库范围": 侧栏选中哪个库就只看哪个, 没选就是全部。 */
function scopeLibraries(rt: Runtime, libraryId?: number) {
  if (libraryId === undefined) return listLibraries(rt.db);
  const library = findLibrary(rt.db, String(libraryId));
  return library ? [library] : [];
}

export function todoCounts(rt: Runtime, options: { libraryId?: number } = {}): TodoCounts {
  const libraries = scopeLibraries(rt, options.libraryId);

  // 两个域的"未识别"粒度不同: 影视按目录(= 一部剧/一部片), 番号制按文件。
  // 混着算会出现"未识别 0 个目录"但列表里躺着 40 个文件的自相矛盾。
  let unparsedDirs = 0;
  let unparsedFiles = 0;
  for (const library of libraries) {
    if (library.domain === "video") {
      const counted = countUnrecognized(rt, { libraryId: library.id });
      unparsedDirs += counted.dirs;
      unparsedFiles += counted.files;
    } else {
      unparsedFiles += countFiles(rt, { libraryId: library.id, unparsedOnly: true });
    }
  }

  return {
    unparsedDirs,
    unparsedFiles,
    pendingScrape: countPending(rt, options.libraryId === undefined ? {} : { libraryId: options.libraryId }),
    pendingTranslate: countPendingTranslation(rt),
    organizeLibraries: libraries.filter((library) => library.organizeEnabled !== false).length,
  };
}

/**
 * 贵的那两行 (整理 / NFO): 只回答有没有活。
 *
 * 全是 SQL 或纯计算 —— 和以前的"整库跑一遍 organize 干跑"完全不是一回事
 * (2 万条目 4.7 秒 → 200 毫秒)。
 *
 * "空目录"不在这里: 它必须走目录树, 2 万目录要两秒, 会把这两行一起拖慢。
 * 它单独一个通道 (`hasCleanupWork`), 界面并行去要。
 */
export async function todoFlags(rt: Runtime, options: { libraryId?: number } = {}): Promise<TodoFlags> {
  const scoped = scopeLibraries(rt, options.libraryId);
  // 读不到的库不参与: 待办页不该为了"盘没插"说一堆有活
  const reachable: typeof scoped = [];
  await Promise.all(
    scoped.map(async (library) => {
      if (await isLibraryReachable(resolveRealPath(rt, library.root))) reachable.push(library);
    }),
  );

  let organize: TodoFlag = "clear";
  for (const library of reachable) {
    if (library.organizeEnabled === false) continue;
    const work = library.domain === "video" ? hasOrganizeVideoWork(rt, library) : hasOrganizeWork(rt, library);
    if (work) {
      organize = "todo";
      break;
    }
  }

  const nfo: TodoFlag = reachable.some((library) => nfoPending(rt, library.id)) ? "todo" : "clear";

  return { organize, nfo };
}
