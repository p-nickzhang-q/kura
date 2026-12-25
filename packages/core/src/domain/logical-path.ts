import { join, posix, resolve, win32 } from "node:path";
import { isWindowsStylePath, pathCompareKey } from "../path-map";

/**
 * 逻辑路径 helper。
 *
 * 库里存的 `libraries.root` / `media_files.path` 是**逻辑路径**: 用户在桌面或 NAS 上
 * 看到的绝对路径。但它不一定和宿主同风格 —— Windows 逻辑路径 (`Z:\新库`) 跑在 Linux
 * 容器里时:
 *  - `resolve("Z:\\新库")` 会把 cwd 拼上去 (`/app/Z:\新库`) —— 目标路径与包含关系全错;
 *  - `posix.dirname("Z:\\新库\\a\\b.mp4")` 看不到反斜杠分隔符, 返回 `.`;
 *  - `startsWith(root + sep)` 区分大小写, Windows 上 `RINA` 与 `Rina` 是同一个目录。
 *
 * 所以整理链路统一走这里: 按路径**自身风格**选 `win32` / `posix` 语义, 不吸 cwd,
 * 比较时归一化分隔符与空白 (Windows 风格还忽略大小写)。POSIX 路径的行为与宿主
 * 老实现保持一致 (根仍按 `resolve()` 展开)。
 */

/** 逻辑库根: Windows 风格保留原分隔符形态 (scan 用 host join(root, name), 目标必须逐字符对齐); POSIX 沿用 resolve。 */
export function logicalRoot(root: string): string {
  const trimmed = root.trim();
  if (!isWindowsStylePath(trimmed)) return resolve(trimmed);
  const stripped = trimmed.replace(/[\\/]+$/, "");
  // 盘符根 (`Z:\` / `C:/`) 不能被剥成 `Z:`, 原样保留
  if (!stripped || /^[A-Za-z]:$/.test(stripped)) return trimmed;
  return stripped;
}

/** 逻辑路径拼接: 用宿主 join (与 scan 的 walk 生成路径的方式完全一致), 绝不 resolve 吸 cwd。 */
export function logicalJoin(...parts: string[]): string {
  return join(...parts);
}

export function logicalDirname(path: string): string {
  return isWindowsStylePath(path) ? win32.dirname(path) : posix.dirname(path);
}

export function logicalBasename(path: string, suffix?: string): string {
  return isWindowsStylePath(path)
    ? suffix === undefined
      ? win32.basename(path)
      : win32.basename(path, suffix)
    : suffix === undefined
      ? posix.basename(path)
      : posix.basename(path, suffix);
}

export function logicalExtname(path: string): string {
  return isWindowsStylePath(path) ? win32.extname(path) : posix.extname(path);
}

/** 去掉扩展名的文件名 (不含目录)。 */
export function logicalStem(path: string): string {
  const base = logicalBasename(path);
  const extension = posix.extname(base);
  return extension ? base.slice(0, -extension.length) : base;
}

/** 逻辑目录归一: Windows 风格只去尾部多余分隔符 (保留混合分隔符形态), POSIX 与老实现一样 resolve。 */
export function logicalNormalize(path: string): string {
  if (!isWindowsStylePath(path)) return resolve(path);
  const stripped = path.replace(/[\\/]+$/, "");
  if (!stripped || /^[A-Za-z]:$/.test(stripped)) return path;
  return stripped;
}

/** 比较键: 归一化分隔符 / `.` `..` / 空白, 统一小写 (与老 `normalizeForCompare` 的口径一致, 但跨宿主)。 */
export function logicalCompareKey(path: string): string {
  return pathCompareKey(path).replace(/\s+/g, " ").trim().toLowerCase();
}

/** 两个逻辑路径是不是同一个位置 (忽略混合分隔符、大小写差异与多余空白)。 */
export function sameLogicalPath(a: string, b: string): boolean {
  return logicalCompareKey(a) === logicalCompareKey(b);
}

/** 两个**真实宿主路径**是不是同一个位置 (用于 resolvePath 之后的比较)。 */
export function sameHostPath(a: string, b: string): boolean {
  return pathCompareKey(resolve(a)) === pathCompareKey(resolve(b));
}

/** target 是否在 root 内 (或就是 root 本身), 按逻辑路径风格比较。 */
export function isLogicalWithin(root: string, target: string): boolean {
  if (!root || !target) return false;
  const rootKey = pathCompareKey(root);
  const targetKey = pathCompareKey(target);
  if (targetKey === rootKey) return true;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return targetKey.startsWith(prefix);
}

/** 逻辑路径层级深度, 只用于 prune 的"由深到浅"排序。 */
export function logicalDepth(path: string): number {
  return pathCompareKey(path)
    .split("/")
    .filter((segment) => segment.length > 0).length;
}
