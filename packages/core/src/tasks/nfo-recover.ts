import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import type { Runtime } from "../runtime";
import { resolveRealPath } from "../path-map";
import { scan } from "./scan";
import type { Metadata } from "../domain/types";
import { AppError, EXIT } from "../exit";
import { metadataColumns, rowToMetadata, type ItemRow } from "../db/rows";
import { setItemActors } from "../db/actors";
import { bindLocalDirectory } from "./bind";
import { nfoPathFor } from "../domain/nfo";
import { showDirOf } from "../domain/episodes";
import { parseTvNfo, type ParsedTvNfo } from "../domain/nfo-tv-read";
import { parseTmdbKey } from "../sources/tmdb";

/**
 * 从盘上的 nfo 把影视库恢复回来。
 *
 * 场景: 一块刮削好的移动硬盘接到另一台电脑 —— 库里是空的, 但每个剧目录都有
 * `tvshow.nfo`、每部电影旁边都有 `<片名>.nfo`, 里面带着 `<uniqueid type="tmdb">`。
 * 身份就在文件里, 不用联网重新找。
 *
 * 与 av 域的 `nfo sync` 同一套哲学: **nfo 是种子, 只填空字段**。拉到一半的库、
 * 或者已经刮过的库, 重跑它都不会覆盖网络来源。
 *
 * 只认未绑定的文件(`media_files.number is null`): 已绑定的条目说明库里已经知道身份,
 * 那是 `nfo sync` / 刮削的事, 不归这里管。
 */
export interface NfoRecoverEntry {
  kind: "tv" | "movie";
  key: string;
  /** 剧 = 剧目录; 电影 = 那个文件的路径。 */
  target: string;
  files: number;
  title: string | null;
  /** false = 库里这条已经有条目了, 这次只补空字段。 */
  created: boolean;
  /** true = 没有 TMDB 身份, 按 nfo 里的标题加成本地条目(UGC)。 */
  local: boolean;
  /** 集级 nfo 里读回来多少集名/简介。 */
  episodes: number;
}

export interface NfoRecoverReport {
  libraryId: number;
  dryRun: boolean;
  /** 库里还没有文件索引时顺手扫了一遍, 这是扫进来多少(否则 0)。 */
  scanned: number;
  /** 库里一条文件都没登记 —— 干跑时数不出来, 界面该提示"先扫一遍"。 */
  needsScan: boolean;
  /**
   * 这个库里还有多少个未绑定的文件。
   *
   * 有它界面才敢在"一条都恢复不了"时也把这一行亮出来 —— 否则用户看到的是空白,
   * 分不清"没有可恢复的"和"功能坏了"。
   */
  unbound: number;
  shows: number;
  movies: number;
  /** 会(或已经)绑定上的文件总数。 */
  files: number;
  done: NfoRecoverEntry[];
  /** 其中按 nfo 标题加成本地条目(UGC)的目录数。 */
  locals: number;
  /**
   * 有 nfo 但读不出身份(TMDB id 也没有本地 id)的目录。
   *
   * 只能靠"找建议"猜片名, 或者手动加成本地条目 —— 这里明确列出来。
   */
  noTmdbId: string[];
}

export async function recoverFromNfo(
  rt: Runtime,
  options: { libraryId: number; apply?: boolean; signal?: AbortSignal },
): Promise<NfoRecoverReport> {
  const library = rt.db.get<{ id: number; domain: string; root: string }>(
    "select id, domain, root from libraries where id = ?",
    [options.libraryId],
  );
  if (!library) throw new AppError(`库不存在: ${options.libraryId}`, EXIT.NOT_FOUND, { libraryId: options.libraryId });
  if (library.domain !== "video") {
    throw new AppError("只有影视库能从 nfo 恢复 (番号制库用 nfo sync)", EXIT.USAGE, {
      libraryId: library.id,
      domain: library.domain,
      hint: "番号制库: kura nfo sync <库>",
    });
  }

  const apply = options.apply === true;
  let scanned = 0;

  // 全新电脑上的第一步: 库里一条文件都还没登记, 恢复无从谈起(它读的是 media_files)。
  // 与其让人先点一次扫描再点一次恢复, 不如在这里顺手扫 —— 扫描本身是幂等的只读动作。
  if (apply && countRegistered(rt, library.id) === 0) {
    const report = await scan(rt, {
      library: {
        id: library.id,
        name: "",
        root: library.root,
        template: "",
        domain: "video",
        volumeId: null,
      },
    });
    scanned = report.counts.added;
  }

  const files = rt.db.all<{ path: string }>(
    "select path from media_files where library_id = ? and number is null order by path",
    [library.id],
  );

  // 一个目录只读一次 tvshow.nfo: 剧目录下可能有几百集, 每集都去 stat 一次是白费的。
  const dirCache = new Map<string, ParsedTvNfo | null>();
  const readCached = async (path: string): Promise<ParsedTvNfo | null> => {
    if (dirCache.has(path)) return dirCache.get(path) ?? null;
    const parsed = await readNfoFile(rt, path);
    dirCache.set(path, parsed);
    return parsed;
  };

  // 第一步: 分组。剧 = 所在目录, 电影 = 那个文件本身。
  const tvDirs = new Map<string, { nfo: ParsedTvNfo; paths: string[] }>();
  const movieFiles: Array<{ path: string; nfo: ParsedTvNfo }> = [];
  // nfo 里有标题、但没有身份 —— 这类只能是本地条目(UGC, 比如 B站投稿、讲座、综艺)。
  // 它们没有 TMDB 可刮, 但标题就是明确线索, 而且 `local:` 是独立命名空间, 建错了随时能改。
  const untitledDirs = new Map<string, { title: string | null; paths: string[] }>();
  const untitledMovies = new Map<string, { title: string | null; path: string }>();
  const noTmdbId = new Set<string>();

  // 剧目录是文件的**祖先**, 不一定是父目录: 整理之后文件在 `<剧>/Season 01/` 里,
  // 而 tvshow.nfo 在 `<剧>/` 下。用 showDirOf 剥掉季目录 —— 这一点错了就一个都读不到
  // (真机上 1,823 个整理好的文件, 干跑出来 0 个剧)。
  const tvshowByDir = new Map<string, ParsedTvNfo | null>();
  for (const file of files) {
    if (options.signal?.aborted) break;
    const dir = showDirOf(file.path);
    if (!tvshowByDir.has(dir)) {
      const tvshowPath = join(dir, "tvshow.nfo");
      tvshowByDir.set(dir, existsSync(resolveRealPath(rt, tvshowPath)) ? await readCached(tvshowPath) : null);
    }
    const dirNfo = tvshowByDir.get(dir) ?? null;

    if (dirNfo?.root === "tvshow") {
      if (!dirNfo.tmdbId && !dirNfo.kuraId) {
        // 有标题就能加成本地条目; 连标题都没有的才是真的没线索
        if (dirNfo.title) {
          const group = untitledDirs.get(dir) ?? { title: dirNfo.title, paths: [] };
          group.paths.push(file.path);
          untitledDirs.set(dir, group);
        } else {
          noTmdbId.add(dir);
        }
        continue;
      }
      const group = tvDirs.get(dir) ?? { nfo: dirNfo, paths: [] };
      group.paths.push(file.path);
      tvDirs.set(dir, group);
      continue;
    }

    // 没有剧级 nfo: 看看这个文件旁边有没有自己的 movie nfo。
    const own = await readCached(nfoPathFor(file.path));
    if (own?.root === "movie") {
      if (!own.tmdbId && !own.kuraId) {
        if (own.title) untitledMovies.set(file.path, { title: own.title, path: file.path });
        else noTmdbId.add(nfoPathFor(file.path));
        continue;
      }
      movieFiles.push({ path: file.path, nfo: own });
    }
  }

  const report: NfoRecoverReport = {
    libraryId: library.id,
    dryRun: !apply,
    scanned,
    needsScan: files.length === 0 && countRegistered(rt, library.id) === 0,
    unbound: files.length,
    shows: tvDirs.size,
    movies: movieFiles.length,
    files:
      [...tvDirs.values()].reduce((sum, group) => sum + group.paths.length, 0) +
      [...untitledDirs.values()].reduce((sum, group) => sum + group.paths.length, 0) +
      movieFiles.length +
      untitledMovies.size,
    done: [],
    locals: untitledDirs.size + untitledMovies.size,
    noTmdbId: [...noTmdbId].sort(),
  };

  if (!apply) return report;

  // 第二步: 建条目 + 绑定 + 补元数据。整批一个事务 —— 中途失败不留半截库。
  rt.db.exec("begin");
  try {
    for (const [dir, group] of tvDirs) {
      const entry = await bindOne(rt, {
        kind: "tv",
        key: keyOf(group.nfo, "tv"),
        target: dir,
        paths: group.paths,
        nfo: group.nfo,
      });
      report.done.push(entry);
    }
    for (const movie of movieFiles) {
      const entry = await bindOne(rt, {
        kind: "movie",
        key: keyOf(movie.nfo, "movie"),
        target: movie.path,
        paths: [movie.path],
        nfo: movie.nfo,
      });
      report.done.push(entry);
    }
    rt.db.exec("commit");
  } catch (err) {
    rt.db.exec("rollback");
    throw err;
  }

  // 没有身份、但有标题的: 按标题加成本地条目(UGC)。
  // 复用 bindLocalDirectory 而不是自己拼 key —— 那边已经有标题推导、key 去重、
  // "同一目录重复加入就复用"这些规则, 复制一份迟早对不上。
  for (const [dir, group] of untitledDirs) {
    const result = bindLocalDirectory(rt, {
      libraryId: library.id,
      dir,
      paths: group.paths,
      ...(group.title ? { title: group.title } : {}),
      type: "tv",
    });
    report.done.push({
      kind: "tv",
      key: result.key,
      target: dir,
      files: result.bound,
      title: result.title,
      created: true,
      local: true,
      episodes: 0,
    });
  }
  for (const movie of untitledMovies.values()) {
    const dir = parentOf(movie.path);
    const result = bindLocalDirectory(rt, {
      libraryId: library.id,
      dir,
      paths: [movie.path],
      ...(movie.title ? { title: movie.title } : {}),
      type: "movie",
    });
    report.done.push({
      kind: "movie",
      key: result.key,
      target: movie.path,
      files: result.bound,
      title: result.title,
      created: true,
      local: true,
      episodes: 0,
    });
  }

  return report;
}

/**
 * 一个剧目录 / 一部电影: 建占位条目 → 绑文件 → 补字段(只填空) → 收集级 nfo。
 *
 * 不用 `bindDirectory`: 那个函数负责"从文件名推季集 + 写 media_files", 这里还要
 * 一并处理元数据和 episodes, 走两条路会把季集逻辑复制一遍。
 */
async function bindOne(
  rt: Runtime,
  input: { kind: "tv" | "movie"; key: string; target: string; paths: string[]; nfo: ParsedTvNfo },
): Promise<NfoRecoverEntry> {
  const existingBefore = rt.db.get<{ number: string }>("select number from items where number = ?", [input.key]);
  // content_type 对影视条目存空串(它是 av 域的概念, 列却是 NOT NULL); 类型来自身份键。
  // 但本地条目必须标 `ugc` —— 它没有来源可刮, 不标就会永远赖在"待刮削"里。
  rt.db.run("insert or ignore into items (number, content_type, domain) values (?, ?, ?)", [
    input.key,
    input.key.startsWith("local:") ? "ugc" : "",
    input.kind,
  ]);

  // 季集: 优先用集级 nfo 自己声明的 (season, episode), 没有就保留扫描时解析出来的。
  let episodeCount = 0;
  for (const path of input.paths) {
    const own = await readNfoFile(rt, nfoPathFor(path));
    const fromNfo = own?.root === "episodedetails" ? own : null;
    const current = rt.db.get<{ season: number | null; episode: number | null }>(
      "select season, episode from media_files where path = ?",
      [path],
    );
    const season = fromNfo?.season ?? current?.season ?? (input.kind === "tv" ? 1 : null);
    const episode = fromNfo?.episode ?? current?.episode ?? null;
    rt.db.run("update media_files set number = ?, season = ?, episode = ? where path = ?", [
      input.key,
      season,
      episode,
      path,
    ]);

    // episodes 表只装"来源声明的集" —— nfo 就是一种来源, 它写了什么就记什么。
    if (fromNfo && season !== null && episode !== null) {
      rt.db.run(
        `insert into episodes (number, season, episode, title, plot, air_date, duration_min, field_sources)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(number, season, episode) do update set
           title = coalesce(episodes.title, excluded.title),
           plot = coalesce(episodes.plot, excluded.plot),
           air_date = coalesce(episodes.air_date, excluded.air_date),
           duration_min = coalesce(episodes.duration_min, excluded.duration_min)`,
        [
          input.key,
          season,
          episode,
          fromNfo.title ?? null,
          fromNfo.plot ?? null,
          fromNfo.premiered ?? null,
          fromNfo.runtimeMin ?? null,
          JSON.stringify({ title: "nfo", plot: "nfo", air_date: "nfo" }),
        ],
      );
      episodeCount++;
    }
  }

  fillGaps(rt, input.key, input.nfo);

  return {
    kind: input.kind,
    key: input.key,
    target: input.target,
    files: input.paths.length,
    title: input.nfo.title ?? input.nfo.originalTitle ?? null,
    created: !existingBefore,
    local: input.key.startsWith("local:"),
    episodes: episodeCount,
  };
}

/**
 * 只填空字段。
 *
 * 不能整行覆盖: 盘上的 nfo 可能是半年前的, 而库里刚刮过 —— 用 nfo 盖掉网络来源等于
 * 把新数据换成旧数据。av 域的 `syncNfo` 用的是同一条规则。
 */
function fillGaps(rt: Runtime, key: string, nfo: ParsedTvNfo): void {
  const row = rt.db.get<ItemRow>("select * from items where number = ?", [key]);
  if (!row) return;
  const current = rowToMetadata(row);

  const genres = nfo.genres.length > 0 ? nfo.genres : undefined;
  const patch: Metadata = {
    ...current,
    key,
    number: key,
    contentType: current.contentType,
    title: current.title ?? nfo.title ?? nfo.originalTitle,
    titleOriginal: current.titleOriginal ?? nfo.originalTitle,
    plot: current.plot ?? nfo.plot,
    release_date: current.release_date ?? nfo.premiered,
    duration_min: current.duration_min ?? nfo.runtimeMin,
    studio: current.studio ?? nfo.studio,
    tags: current.tags?.length ? current.tags : genres,
    actors: current.actors?.length ? current.actors : nfo.actors.length > 0 ? nfo.actors : undefined,
  };

  // 来源标记: 只给"这次真的填上了"的字段记 nfo, 免得界面把网络来源误记成 nfo。
  const sources = { ...current.fieldSources };
  for (const field of ["title", "plot", "release_date", "duration_min", "studio", "tags"] as const) {
    const before = current[field];
    const after = patch[field];
    const filled = Array.isArray(after) ? after.length > 0 : after !== undefined && after !== null && after !== "";
    const hadBefore = Array.isArray(before) ? before !== undefined && before.length > 0 : before !== undefined && before !== null && before !== "";
    if (filled && !hadBefore) sources[field] = "nfo";
  }
  patch.fieldSources = sources;

  const columns = metadataColumns(patch);
  // 演员单独走 setItemActors(硬性约束: items.actors 只有一个写入口, 否则索引漂移)。
  const actors = columns.actors;
  delete columns.actors;
  const assignments = Object.keys(columns)
    .filter((column) => column !== "number")
    .map((column) => `${column} = ?`);
  rt.db.run(`update items set ${assignments.join(", ")}, updated_at = unixepoch() where number = ?`, [
    ...Object.entries(columns)
      .filter(([column]) => column !== "number")
      .map(([, value]) => value),
    key,
  ]);
  if (typeof actors === "string") setItemActors(rt.db, key, JSON.parse(actors) as string[]);
}

async function readNfoFile(rt: Runtime, path: string): Promise<ParsedTvNfo | null> {
  const realPath = resolveRealPath(rt, path);
  if (!existsSync(realPath)) return null;
  try {
    return parseTvNfo(await readFile(realPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * nfo 里给出的身份: TMDB 优先, 没有再退回本地身份(`local:xxx`)。
 *
 * 本地条目(UGC)以前写 nfo 时不带任何 id, 于是换电脑后那些 nfo 只能算"未识别"。
 * 现在至少新写的有 `<uniqueid type="kura">local:xxx</uniqueid>`, 能认回来。
 */
function keyOf(nfo: ParsedTvNfo, kind: "tv" | "movie"): string {
  if (nfo.tmdbId) return `tmdb:${kind}:${nfo.tmdbId}`;
  return nfo.kuraId!;
}

function countRegistered(rt: Runtime, libraryId: number): number {
  return rt.db.get<{ n: number }>("select count(*) as n from media_files where library_id = ?", [libraryId])?.n ?? 0;
}

function parentOf(path: string): string {
  const index = path.lastIndexOf(sep);
  return index > 0 ? path.slice(0, index) : path;
}

/** `tmdb:tv:1399` 这样的身份键。nfo 里没有 id 就返回 null。 */
export function tmdbKeyOf(nfo: ParsedTvNfo, kind: "tv" | "movie"): string | null {
  if (!nfo.tmdbId) return null;
  const parsed = parseTmdbKey(`tmdb:${kind}:${nfo.tmdbId}`);
  return parsed ? `tmdb:${parsed.kind}:${parsed.id}` : null;
}
