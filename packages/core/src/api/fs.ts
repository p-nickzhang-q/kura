/**
 * 服务端目录浏览 (ADR 0028 决策 1/4): 仅用于 `library:add` 选路径。
 *
 * 只允许 `KURA_BROWSE_ROOTS` 指定的根 (未配置时由宿主传入已配置库根) 之内;
 * 拒绝 `..` 穿越与符号链接逃逸, 绝不列白名单外的目录。
 */
import { readdir, realpath, stat } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import type { Runtime } from "../runtime";
import { AppError, EXIT } from "../exit";
import { isWindowsStylePath, normalizePathForMatch, pathCompareKey, resolveRealPath } from "../path-map";
import { isPathWithinRoot } from "./media";
import type { JsonValue } from "./types";

/** 逻辑路径按自身风格归一 (Windows 用反斜杠形态, POSIX 沿用宿主 resolve)。 */
function normalizeLogical(path: string): string {
  if (!isWindowsStylePath(path)) return resolve(path);
  return normalizePathForMatch(path).replace(/\//g, "\\");
}

/** 在逻辑目录后接一段名字, 分隔符跟随目录风格。 */
function joinLogical(dir: string, name: string): string {
  if (!isWindowsStylePath(dir)) return join(dir, name);
  return dir.endsWith("\\") ? `${dir}${name}` : `${dir}\\${name}`;
}

/** 解析 `KURA_BROWSE_ROOTS` (按平台路径分隔符分隔, 去空去重)。纯函数。 */
export function parseBrowseRoots(raw: string | undefined | null, delimiterChar: string = delimiter): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(delimiterChar)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const resolved = normalizeLogical(trimmed);
    const key = pathCompareKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

export interface FsListInput {
  /** 要列出的目录; 省略 = 第一个允许的根。 */
  path?: string;
  /** 允许的根 (可含库的逻辑路径); 必须非空, 否则拒绝。 */
  roots: string[];
}

interface Entry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number | null;
}

/** 列目录 (服务端 HTTP `GET /api/fs/list`)。越界一律 400, 不存在 404。 */
export async function fsListApi(rt: Runtime, input: FsListInput): Promise<JsonValue> {
  const roots = (input.roots ?? []).map((root) => normalizeLogical(root)).filter(Boolean);
  if (roots.length === 0) {
    throw new AppError("没有允许浏览的根目录: 请配置 KURA_BROWSE_ROOTS 或先建库", EXIT.USAGE, {
      hint: "KURA_BROWSE_ROOTS=/volume1/video:/volume2/movies (默认取已配置的媒体库根)",
    });
  }
  const requestedRaw = (input.path ?? "").trim();
  const requested = normalizeLogical(requestedRaw || roots[0]!);

  // 允许的根展开成逻辑路径与真实路径两种形态, 请求路径必须落在其中之一。
  const candidates = roots.flatMap((root) => {
    const real = resolve(resolveRealPath(rt, root));
    return [
      { logicalRoot: root, realRoot: real, form: "logical" as const },
      { logicalRoot: real, realRoot: real, form: "real" as const },
    ];
  });
  const match = candidates.find((item) => isPathWithinRoot(item.logicalRoot, requested));
  if (!match) {
    throw new AppError("路径不在允许浏览的范围内", EXIT.USAGE, { path: requested, roots });
  }

  // 若命中逻辑形态, 磁盘路径要经 pathMappings 换到真实前缀; 命中真实形态直接用。
  const reportDir = match.form === "logical" ? requested : requested;
  const realDirInput = match.form === "logical" ? resolveRealPath(rt, requested) : requested;
  if (!isPathWithinRoot(match.realRoot, realDirInput)) {
    throw new AppError("路径越界 (映射后不在允许的根内)", EXIT.USAGE, { path: requested, roots });
  }

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(realDirInput);
  } catch {
    throw new AppError(`目录不存在: ${requested}`, EXIT.NOT_FOUND, { path: requested });
  }
  if (!info.isDirectory()) throw new AppError(`不是目录: ${requested}`, EXIT.USAGE, { path: requested });

  // 符号链接逃逸: realpath 后仍必须落在真实根内。
  let realDir: string;
  let realBase: string;
  try {
    [realDir, realBase] = await Promise.all([realpath(realDirInput), realpath(match.realRoot)]);
  } catch {
    throw new AppError(`目录不存在: ${requested}`, EXIT.NOT_FOUND, { path: requested });
  }
  if (!isPathWithinRoot(realBase, realDir)) {
    throw new AppError("路径越界 (符号链接指向允许范围之外)", EXIT.USAGE, { path: requested, roots });
  }

  let names: import("node:fs").Dirent[];
  try {
    names = await readdir(realDir, { withFileTypes: true });
  } catch {
    throw new AppError(`目录读不了: ${requested}`, EXIT.NOT_FOUND, { path: requested });
  }

  const dirs: Entry[] = [];
  const files: Entry[] = [];
  for (const entry of names) {
    if (entry.name.startsWith(".")) continue;
    const childReport = joinLogical(reportDir, entry.name);
    const childReal = join(realDir, entry.name);
    if (entry.isDirectory()) {
      dirs.push({ name: entry.name, path: childReport, isDirectory: true, size: null });
    } else if (entry.isFile()) {
      let size: number | null = null;
      try {
        size = (await stat(childReal)).size;
      } catch {
        size = null;
      }
      files.push({ name: entry.name, path: childReport, isDirectory: false, size });
    }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, "zh"));
  files.sort((a, b) => a.name.localeCompare(b.name, "zh"));
  return { path: reportDir, roots, dirs, files } as unknown as JsonValue;
}
