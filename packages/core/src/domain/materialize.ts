import { readdir, rmdir } from "node:fs/promises";
import { copyFile, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { sep } from "node:path";
import {
  isLogicalWithin,
  logicalCompareKey,
  logicalDepth,
  logicalDirname,
  logicalExtname,
  logicalJoin,
  logicalNormalize,
  logicalRoot,
  sameHostPath,
  sameLogicalPath,
} from "./logical-path";
import { CONTENT_TYPE_LABEL, type FileInfo, type LibraryDomain, type Metadata } from "./types";

export interface Library {
  id: number;
  name: string;
  root: string;
  /** 库的域: av(番号制) / video(影视)。建库时落定, 不可改 —— 它决定识别方式、来源与模板。 */
  domain: LibraryDomain;
  /** 相对目录模板, 占位符见 renderTemplate。 */
  template: string;
  /** false = 只索引, 不允许移动/改名/写 NFO。默认视为允许。 */
  organizeEnabled?: boolean;
  /**
   * 库根所在卷的指纹(Windows 上是卷序列号的 hex)。
   * 换盘时盘符会复用, 只有它能区分"原来那块盘"和"插错盘"。null = 老库还没绑定。
   */
  volumeId?: string | null;
  /** 侧栏顺序。null = 还没被拖过, 按名字排。 */
  sortOrder?: number | null;
}

export type PlanAction = "move" | "write-nfo" | "copy-image" | "skip";

export interface PlanEntry {
  action: PlanAction;
  from?: string;
  to?: string;
  /** 写 NFO 时内联内容, 让 Plan 自包含、可序列化、可给人看。 */
  content?: string;
  reason?: string;
}

export interface Plan {
  libraryId: number;
  libraryRoot: string;
  entries: PlanEntry[];
  summary: { move: number; writeNfo: number; copyImage: number; skip: number };
}

export interface PlanInput {
  path: string;
  metadata: Metadata;
  phase: FileInfo;
  /** 已缓存的本地海报 (竖版); 没有就不产生 copy-image 条目。 */
  posterPath?: string;
  /** 横版背景图 (包装展开图) —— 写到 `<视频名>-fanart`。 */
  fanartPath?: string;
  /** 已缓存的本地缩略图 (横版); 没有就退回用海报那张。 */
  thumbPath?: string;
  /** 破解版 (原始文件名带关键字的)。写进 nfo, 换机器/重装之后还认得出来。 */
  cracked?: boolean;
}

const ILLEGAL = /[\\/:*?"<>|]/g;

/**
 * 维度占位符缺值时的兜底目录名。
 *
 * 以前空值会让**整层目录消失**: 「按演员整理」遇到没演员的条目, 视频直接被铺到库根,
 * 而且不报错、不提示 —— 一堆素人/无码/FC2 片子混在一起, 看上去像整理没生效。
 * 现在缺这一维就落在「未知演员」这类目录里: 缺什么一眼能看出来, 也不会污染别的片子的目录。
 *
 * **只给维度占位符兜底**。`title` / `title_zh` / `release_date` 不兜 —— 译文没出来时
 * 把目录写成「未知标题」比留在父层更糟 (翻译是可选的展示层, 见 ADR 0004)。
 */
export const DIMENSION_FALLBACK: Record<string, string> = {
  actor: "未知演员",
  actors: "未知演员",
  studio: "未知片商",
  label: "未知厂牌",
  series: "未知系列",
  year: "未知年份",
};

/** 占位符替换 + 文件名消毒。空值渲染成空串, 由调用方决定是否兜底。 */
export function renderTemplate(template: string, metadata: Metadata, phase?: FileInfo): string {
  const values: Record<string, string> = {
    number: metadata.number ?? metadata.key,
    // 目录名用原文: 翻译是可选的展示层, 不能让已整理好的路径因为"翻了个标题"而改名。
    title: metadata.titleOriginal ?? metadata.title ?? "",
    title_zh: metadata.titleOriginal ? (metadata.title ?? "") : "",
    studio: metadata.studio ?? "",
    label: metadata.label ?? "",
    series: metadata.series ?? "",
    release_date: metadata.release_date ?? "",
    year: (metadata.release_date ?? "").slice(0, 4),
    content_type: CONTENT_TYPE_LABEL[metadata.contentType] ?? metadata.contentType,
    actor: metadata.actors?.[0] ?? "",
    // Amane 的做法: {actor} 取第一, {actors} 全拼。多值不再另造一套语义。
    actors: (metadata.actors ?? []).join("、"),
    cd: phase?.cd ? String(phase.cd) : "",
  };

  return template
    .replace(/\{(\w+)\}/g, (_, key: string) => {
      const value = (values[key] ?? "").trim();
      return sanitizeName(value.length > 0 ? value : (DIMENSION_FALLBACK[key] ?? ""));
    })
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== ".")
    .join(sep);
}

/** 文件名/目录名消毒。导出给影视域的整理复用 —— 两处规则必须一样。 */
export function sanitizeName(value: string): string {
  return value
    .replace(ILLEGAL, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 120);
}

/**
 * XML 实体还原。
 *
 * **比较时必须两侧同一形态**: 文件里的文本是转义过的(`Sci-Fi &amp; Fantasy`),
 * 库里的值是原始的(`Sci-Fi & Fantasy`)。直接比 → 每次都判"文件里缺这个标签" →
 * 每次同步都往文件里再追加一份, 于是标签越写越多(实测一个 nfo 里堆了 3 份)。
 */
export function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_all, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // &amp; 必须最后: 否则 "&amp;lt;" 会被还原成 "<" 而不是 "&lt;"
    .replace(/&amp;/g, "&");
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Emby / Jellyfin / Kodi 通用的 movie nfo。 */
export function buildNfo(metadata: Metadata, thumbFile?: string, extras: { cracked?: boolean } = {}): string {
  const lines: string[] = ['<?xml version="1.0" encoding="utf-8" standalone="yes"?>', "<movie>"];

  const field = (tag: string, value: string | undefined | null): void => {
    if (value && value.trim()) lines.push(`  <${tag}>${escapeXml(value.trim())}</${tag}>`);
  };

  field("title", metadata.title);
  field("originaltitle", metadata.titleOriginal ?? metadata.number ?? metadata.key);
  // 相对文件名: NFO 与视频同目录, 这样整个库搬走也不用改。
  field("thumb", thumbFile);
  if (metadata.plot) lines.push(`  <plot>${escapeXml(metadata.plot.trim())}</plot>`);
  field("premiered", metadata.release_date);
  if (metadata.duration_min) lines.push(`  <runtime>${metadata.duration_min}</runtime>`);
  field("studio", metadata.studio);
  field("label", metadata.label);
  field("num", metadata.number ?? metadata.key);
  lines.push(`  <genre>${escapeXml(CONTENT_TYPE_LABEL[metadata.contentType] ?? metadata.contentType)}</genre>`);
  // Kura 自己的元素 (Kodi/Emby 会忽略不认识的标签): 破解版的标记原本只活在文件名里,
  // 整理一改名就没了 —— 写进 nfo 之后换机器也还在。
  if (extras.cracked) lines.push("  <cracked>true</cracked>");

  for (const tag of metadata.tags ?? []) field("tag", tag);
  for (const director of metadata.directors ?? []) field("director", director);
  if (metadata.series) lines.push("  <set>", `    <name>${escapeXml(metadata.series)}</name>`, "  </set>");
  for (const actor of metadata.actors ?? []) {
    lines.push("  <actor>", `    <name>${escapeXml(actor)}</name>`, "  </actor>");
  }
  lines.push(`  <uniqueid type="kura" default="true">${escapeXml(metadata.key)}</uniqueid>`);
  lines.push("</movie>");
  return `${lines.join("\n")}\n`;
}

export type TargetState = "free" | "same" | "occupied" | "unknown";

/**
 * 目标位置能否落盘。对应 Amane `organize/file.py::target_state`:
 *  - free      没有东西, 可以搬
 *  - same      目标就是源本身(含硬链/软链), 视为已就位
 *  - occupied  目标被别的文件占用, **绝不覆盖**
 *  - unknown   读不出状态, 不当作被占用, 也不搬
 */
export async function targetState(
  source: string,
  target: string,
  resolvePath: (path: string) => string = (path) => path,
): Promise<TargetState> {
  // 逻辑上同一个位置 (大小写 / 混合分隔符 / 多余空白): 不用 stat —— Linux 上
  // 大小写不同会 stat 不到, 却会把同一文件当成"可搬"而重复建目录。
  if (samePath(source, target)) return "same";
  const realSource = resolvePath(source);
  const realTarget = resolvePath(target);
  try {
    const [sourceStat, targetStat] = await Promise.all([stat(realSource), stat(realTarget).catch(() => null)]);
    if (!targetStat) return "free";
    // ino 为 0 的文件系统(部分 Windows 场景)退化为真实路径比较。
    if (sourceStat.ino !== 0 && targetStat.ino !== 0) {
      return sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino ? "same" : "occupied";
    }
    const [sourceReal, targetReal] = await Promise.all([realpath(realSource), realpath(realTarget)]);
    return sourceReal === targetReal ? "same" : "occupied";
  } catch {
    return "unknown";
  }
}

/**
 * 路径比较用的归一化: 解析成绝对路径 + 合并空白 + **小写**。
 *
 * Windows 不区分大小写, 磁盘上是 `RINA`, 模板算出 `Rina` —— 那是同一个文件。
 * 字符比较会判成"没搬到位", 于是「可整理」永远有活, 怎么整理都不消 (真机 4 个文件)。
 * `sanitizeName` 会合并连续空格, 所以空白也要归一。
 */
export function normalizeForCompare(path: string): string {
  return logicalCompareKey(path);
}

/** 两个路径是不是同一个位置 (不看大小写与多余空白)。 */
export function samePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

/**
 * 这个文件在整理后该叫什么 (不带扩展名)。
 *
 * 只来自番号与相位 —— 不用旧文件名, 否则改名规则会随文件历史漂移。
 */
function baseNameOf(input: Pick<PlanInput, "metadata" | "phase">): string {
  const number = input.metadata.number ?? input.metadata.key;
  return input.phase?.cd ? `${number}-cd${input.phase.cd}` : number;
}

/**
 * 这个文件整理后该在哪。**纯函数, 不读盘。**
 *
 * 单独抽出来是因为"待办"页要回答"还有没有条目没到位" —— 那个判断必须和真计划
 * 用同一份规则, 否则两边会各说一套。真计划再往上叠目标占用检测 (那要 stat)。
 */
export function planTarget(libraryRoot: string, template: string, input: Pick<PlanInput, "path" | "metadata" | "phase">): string {
  const directory = renderTemplate(template, input.metadata, input.phase);
  const extension = logicalExtname(input.path);
  return logicalJoin(logicalRoot(libraryRoot), directory, `${baseNameOf(input)}${extension}`);
}

/**
 * 生成整理计划: 算目标路径、查目标占用、拼 NFO 内容。只读磁盘, 不写。
 * 目标一律限制在库根内 —— 模板被改坏时宁可 skip, 也不能把文件搬出库。
 */
export async function buildPlan(
  library: Library,
  inputs: PlanInput[],
  options: { resolvePath?: (path: string) => string } = {},
): Promise<Plan> {
  const resolvePath = options.resolvePath ?? ((path: string) => path);
  const root = logicalRoot(library.root);
  const entries: PlanEntry[] = [];
  const summary = { move: 0, writeNfo: 0, copyImage: 0, skip: 0 };

  for (const input of inputs) {
    const baseName = baseNameOf(input);
    let target = planTarget(root, library.template, input);

    if (!isLogicalWithin(root, target)) {
      entries.push({ action: "skip", from: input.path, to: target, reason: "目标在库根之外" });
      summary.skip++;
      continue;
    }
    // 逻辑上就是源文件本身 (大小写 / 混合分隔符 / 多余空白差异): 保留源的实际写法,
    // 否则在 Linux/NAS 上会按模板的大小写再建一个同名目录放 nfo 与海报。
    if (samePath(input.path, target)) target = input.path;
    const targetDirectory = logicalDirname(target);
    const state = await targetState(input.path, target, resolvePath);
    if (state === "free") {
      entries.push({ action: "move", from: input.path, to: target });
      summary.move++;
    } else {
      const reason =
        state === "same" ? "已在目标位置" : state === "occupied" ? "目标已存在同名文件, 不覆盖" : "无法判断目标状态";
      entries.push({ action: "skip", from: input.path, to: target, reason });
      summary.skip++;
    }

    // 图片按 Emby/Kodi 的命名约定: 竖版 `<视频名>-poster.<ext>`, 横版 `<视频名>-thumb.<ext>`。
    let thumbFile: string | undefined;
    if (input.posterPath) {
      const extension = logicalExtname(input.posterPath) || ".jpg";
      const posterName = `${baseName}-poster${extension}`;
      entries.push({ action: "copy-image", from: input.posterPath, to: logicalJoin(targetDirectory, posterName) });
      summary.copyImage++;
      thumbFile = posterName;
    }

    // 缩略图单独一张。与海报同源时**也要写**: Emby 的 thumb 位与 poster 位是两张,
    // 少一张就有一只眼睛看不到图。
    if (input.thumbPath) {
      const extension = logicalExtname(input.thumbPath) || ".jpg";
      const thumbName = `${baseName}-thumb${extension}`;
      entries.push({ action: "copy-image", from: input.thumbPath, to: logicalJoin(targetDirectory, thumbName) });
      summary.copyImage++;
      thumbFile = thumbName;
    }

    // 背景图 (横版展开图)。之前番号域根本不出这一项, 于是整理完只剩 poster/thumb,
    // 媒体服务器里每个条目都是空背景。
    if (input.fanartPath) {
      const extension = logicalExtname(input.fanartPath) || ".jpg";
      entries.push({ action: "copy-image", from: input.fanartPath, to: logicalJoin(targetDirectory, `${baseName}-fanart${extension}`) });
      summary.copyImage++;
    }

    entries.push({
      action: "write-nfo",
      to: `${target.slice(0, target.length - logicalExtname(target).length)}.nfo`,
      content: buildNfo(input.metadata, thumbFile, { cracked: input.cracked }),
    });
    summary.writeNfo++;
  }

  return { libraryId: library.id, libraryRoot: root, entries, summary };
}

export interface ApplyResult {
  entry: PlanEntry;
  ok: boolean;
  error?: string;
  /** 计划说要动, 实际发现"已经是对的" —— 没碰磁盘。 */
  unchanged?: boolean;
}

/** 只有这里会动用户的磁盘。默认不调用它 —— Plan 默认 dry-run。 */
export interface ApplyPlanOptions {
  /** 停止信号: 整理要搬几百个文件, 中途能停(已经搬完的保持原样)。 */
  signal?: AbortSignal;
  /** 进度: 一个条目一次。任务行靠它显示跑到第几个。 */
  onProgress?: (progress: { index: number; total: number; action: PlanEntry["action"]; path: string }) => void;
  /** 每个条目结束后的结果(成功/失败/本来就不用动)。任务日志靠它记失败原因。 */
  onResult?: (result: ApplyResult, progress: { index: number; total: number }) => void;
  /** 逻辑路径 → 真实路径 (ADR 0028 路径映射); 不传按同路径。plan/results 保留逻辑路径。 */
  resolvePath?: (path: string) => string;
}

export async function applyPlan(plan: Plan, options: ApplyPlanOptions = {}): Promise<ApplyResult[]> {
  const resolvePath = options.resolvePath ?? ((path: string) => path);
  const results: ApplyResult[] = [];
  const roots = new Set<string>();
  /**
   * 进度只算**真的要动**的条目。
   *
   * 计划里一半以上是 skip(已在目标位置 / 无法判断), 以前把它们也算进 total ——
   * 用户看到「整理 2754」, 而预览里明明只有几十个文件要搬。分母虚高, 进度就没有意义。
   */
  const total = plan.entries.filter((entry) => entry.action !== "skip").length;
  let index = 0;

  for (const entry of plan.entries) {
    if (options.signal?.aborted) break;
    if (entry.action === "skip") {
      results.push({ entry, ok: true });
      continue;
    }
    index++;
    options.onProgress?.({ index, total, action: entry.action, path: entry.to ?? entry.from ?? "" });
    try {
      if (!entry.to) throw new Error("计划缺少目标路径");

      const realTo = resolvePath(entry.to);
      // 目录从逻辑路径推出来再映射: 只对目标路径映射后取 dirname 在 Windows 风格逻辑路径
      // 上没有映射时会拿到错目录; 逻辑 dirname 认得两种分隔符。
      const directory = resolvePath(logicalDirname(entry.to));
      if (!roots.has(directory)) {
        await mkdir(directory, { recursive: true });
        roots.add(directory);
      }

      if (entry.action === "write-nfo") {
        // 内容一模一样就别写: 每整理一次重写上千份 nfo, 在移动硬盘上等于白等一小时,
        // 还会把文件 mtime 抖一遍(Emby 于是重新扫)。
        const existing = await readFile(realTo, "utf8").catch(() => null);
        if (existing === (entry.content ?? "")) {
          results.push({ entry, ok: true, unchanged: true });
          continue;
        }
        await writeFile(realTo, entry.content ?? "", "utf8");
      } else if (entry.action === "copy-image" && entry.from) {
        const realFrom = resolvePath(entry.from);
        // 图片已经在目标位置 (整理过的库再跑一遍): 不复制, 否则等于自己覆盖自己
        if (!sameHostPath(realFrom, realTo)) {
          // 目标已有同尺寸的图就跳过: 每次整理重抄 300 张海报, 在移动硬盘上是白等几分钟
          const [source, target] = await Promise.all([stat(realFrom).catch(() => null), stat(realTo).catch(() => null)]);
          if (target && source && target.size === source.size) {
            results.push({ entry, ok: true, unchanged: true });
            continue;
          }
          await copyWithRetry(realFrom, realTo);
        }
      } else if (entry.action === "move" && entry.from) {
        await moveFile(resolvePath(entry.from), realTo);
      }
      results.push({ entry, ok: true });
    } catch (err) {
      results.push({ entry, ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      const last = results.at(-1);
      if (last) options.onResult?.(last, { index, total });
    }
  }
  return results;
}

/**
 * 复制失败重试一次。
 *
 * 外置 USB 机械盘偶发 `EIO: i/o error`(实测一次整理里 8 张海报栽在这上面),
 * 隔几十毫秒再试通常就过去了; 真坏道第二次仍然失败, 那时才报错。
 */
async function copyWithRetry(from: string, to: string): Promise<void> {
  try {
    await copyFile(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EIO") throw err;
    await new Promise((resolve) => setTimeout(resolve, 120));
    await copyFile(from, to);
  }
}

/** 跨设备时 rename 会 EXDEV, 退化为 copy + unlink。 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await copyFile(from, to);
    await unlink(from);
  }
}

export interface PruneResult {
  /** 真的删掉的空目录 (由深到浅)。 */
  removed: string[];
  /** 删掉的 Kura 自己生成的文件 (旧目录里剩下的海报 / tvshow.nfo / 集 nfo)。 */
  removedFiles: string[];
  /** 还有别人的东西, 所以没删的目录, 附上前几个文件名 —— 让人知道该不该自己清。 */
  leftover: { dir: string; files: string[] }[];
}

/** Kura 自己写进目录的图片名。老目录里只剩这些时, 删掉它们不算动用户的东西。 */
const KURA_IMAGE_NAMES = new Set(["poster.jpg", "poster.png", "fanart.jpg", "fanart.png", "thumb.jpg", "thumb.png", "folder.jpg"]);

/**
 * 整理之后清掉被搬空的源目录。
 *
 * 分两步, 顺序很重要:
 *  1. 先删**Kura 自己生成的残留** —— 剧目录里的 `poster.jpg` / `fanart.jpg`、
 *     已经搬走的影片的 `<视频名>.nfo` / `<视频名>-poster.jpg`。
 *     (用户先「下载图片」再「整理」, 图就留在老目录里, 目录永远不空 —— 真事故。)
 *  2. 再 `rmdir`。非空就说明还有用户的文件(字幕、认不出集号的片子), 留着并报出来。
 *
 * 绝不碰: 字幕、别的 nfo、认不出集号的文件、子目录。整理只负责搬影片, 不替人删东西。
 */
export async function pruneEmptyDirs(
  roots: string[],
  moved: { dir: string; bases: string[] }[],
  resolvePath: (path: string) => string = (path) => path,
): Promise<PruneResult> {
  const result: PruneResult = { removed: [], removedFiles: [], leftover: [] };
  const normalizedRoots = roots.map(logicalRoot);
  const inside = (path: string): boolean =>
    normalizedRoots.some((root) => isLogicalWithin(root, path) && !sameLogicalPath(root, path));

  const basesByDir = new Map<string, { dir: string; bases: Set<string> }>();
  const remember = (dir: string): { dir: string; bases: Set<string> } => {
    const key = logicalCompareKey(dir);
    let entry = basesByDir.get(key);
    if (!entry) {
      entry = { dir, bases: new Set<string>() };
      basesByDir.set(key, entry);
    }
    return entry;
  };
  for (const item of moved) {
    const dir = logicalNormalize(item.dir);
    const entry = remember(dir);
    for (const base of item.bases) entry.bases.add(base.toLowerCase());
  }

  // 由深到浅: 先清最里层, 清了才有机会清掉父目录
  const queue = new Map<string, string>();
  for (const item of moved) {
    let current = logicalNormalize(item.dir);
    while (inside(current)) {
      queue.set(logicalCompareKey(current), current);
      current = logicalDirname(current);
    }
  }
  const ordered = [...queue.values()].sort((a, b) => logicalDepth(b) - logicalDepth(a));

  for (const dir of ordered) {
    const bases = basesByDir.get(logicalCompareKey(dir))?.bases ?? new Set<string>();
    // 第一步: 清掉 Kura 生成的残留
    let entries: string[];
    try {
      entries = await readdir(resolvePath(dir));
    } catch {
      continue; // 已经不在了(被父目录带走)
    }
    for (const name of entries) {
      if (!isKuraArtifact(name, bases)) continue;
      try {
        const child = logicalJoin(dir, name);
        await unlink(resolvePath(child));
        result.removedFiles.push(child);
      } catch {
        // 删不掉就算了, 下面 rmdir 会失败并把它列进 leftover
      }
    }

    // 第二步: 目录空了才删
    try {
      await rmdir(resolvePath(dir));
      result.removed.push(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      try {
        const files = await readdir(resolvePath(dir));
        result.leftover.push({ dir, files: files.slice(0, 5) });
      } catch {
        result.leftover.push({ dir, files: [] });
      }
    }
  }
  return result;
}

/**
 * 这个文件是不是 Kura 为了**已经搬走的影片**写的?
 *
 * 只看名字, 不看内容 —— 判据越窄越好: `poster.jpg` 这类固定名, 或者
 * `base.nfo` / `base-poster.jpg` / `base-thumb.jpg` 且 base 正是刚搬走的那几个。
 */
export function isKuraArtifact(
  name: string,
  movedBases: Set<string> = new Set(),
  options: { orphanNfo?: boolean } = {},
): boolean {
  const lower = name.toLowerCase();
  if (KURA_IMAGE_NAMES.has(lower)) return true;
  if (lower === "tvshow.nfo") return true;
  const match = /^(.*?)(-poster|-thumb)?\.(nfo|jpg|jpeg|png|webp)$/.exec(lower);
  if (!match) return false;
  const base = match[1]!;
  if (movedBases.has(base)) return true;
  // `orphanNfo`: 这个目录里**一个影片都没有**时, 任何 .nfo 都是断了线的元数据
  // (它的影片已经搬走/删掉了)。`cleanup` 用这个口径, 整理时不用 —— 整理只认刚搬走的那几个。
  return options.orphanNfo === true && match[3] === "nfo" && !base.startsWith("-");
}
