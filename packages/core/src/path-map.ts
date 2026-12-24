import { resolve } from "node:path";
import type { Settings } from "./config";

/**
 * 路径映射 (ADR 0028 决策 5)。
 *
 * 库里 (`libraries.root` / `media_files.path`) 存的永远是**逻辑路径** (用户在桌面/NAS 上
 * 看到的绝对路径); 容器/服务端里实际可读的目录由 `config.json` 的 `pathMappings` 前缀换算。
 * 同路径挂载时不需要任何配置 (映射表为空 = 原样使用)。
 *
 * 规则:
 *  - 最长前缀匹配 (`from` 更长的优先);
 *  - 只在路径分隔符边界上匹配 (`/volume1/video` 不匹配 `/volume1/video2`);
 *  - 只换前缀, 不动其余部分; 不改 DB 里存的绝对路径;
 *  - Windows 风格逻辑路径 (`Z:\...`) 在 Linux 容器里也按 Windows 规则匹配，
 *    不受宿主 `resolve()` 影响；输出分隔符由目标 `to` 的风格决定。
 */
export interface PathMapping {
  from: string;
  to: string;
}

/** 路径是否 Windows 风格: 带盘符 `X:`、UNC (`\\server`) 或 非 `/` 开头且含反斜杠。纯函数。 */
export function isWindowsStylePath(path: string): boolean {
  if (/^[A-Za-z]:/.test(path)) return true;
  if (path.startsWith("\\")) return true;
  return !path.startsWith("/") && path.includes("\\");
}

/**
 * Windows 风格路径的词法归一 (纯函数, 不碰文件系统/环境):
 * 反斜杠→斜杠, 折叠 `.`/`..` 与重复斜杠, 去掉尾部斜杠 (盘符根 `Z:/`、UNC 保留)。
 */
function normalizeWindowsPath(path: string): string {
  let rest = path.replace(/\\/g, "/");
  let prefix = "";
  if (rest.startsWith("//")) {
    prefix = "//";
    rest = rest.slice(2);
  } else if (/^[A-Za-z]:/.test(rest)) {
    prefix = rest.slice(0, 2);
    rest = rest.slice(2);
    if (!rest.startsWith("/")) rest = `/${rest}`;
  }
  const absolute = prefix !== "" || rest.startsWith("/");
  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
      continue;
    }
    out.push(part);
  }
  if (prefix.length === 2) return `${prefix}/${out.join("/")}`;
  if (prefix === "//") return `//${out.join("/")}`;
  return absolute ? `/${out.join("/")}` : out.join("/") || ".";
}

/**
 * 归一化逻辑路径用于前缀比较 (纯词法, 不引入 cwd):
 *  - Windows 风格: 转正斜杠并折叠 `.`/`..`, 盘符根保留 `Z:/`;
 *  - POSIX: 保持宿主 `resolve()` 的老行为 (相对路径按 cwd 展开)。
 */
export function normalizePathForMatch(path: string): string {
  if (isWindowsStylePath(path)) return normalizeWindowsPath(path);
  const resolved = resolve(path);
  if (resolved.includes("\\") || /^[A-Za-z]:/.test(resolved)) {
    // win32 宿主上 resolve 会给反斜杠; 统一成正斜杠形态便于跨平台比较
    return normalizeWindowsPath(resolved);
  }
  return resolved;
}

/** 比较键: Windows 风格 (含 win32 宿主 resolve 出来的盘符路径) 大小写不敏感, POSIX 敏感。纯函数。 */
export function pathCompareKey(path: string): string {
  const normalized = normalizePathForMatch(path);
  const windows = isWindowsStylePath(path) || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//");
  return windows ? normalized.toLowerCase() : normalized;
}

function hasPrefixBoundary(path: string, prefix: string, caseInsensitive: boolean): boolean {
  const left = caseInsensitive ? path.toLowerCase() : path;
  const right = caseInsensitive ? prefix.toLowerCase() : prefix;
  if (left === right) return true;
  const withSlash = right.endsWith("/") ? right : `${right}/`;
  return left.startsWith(withSlash);
}

function joinMappedTarget(targetNorm: string, windows: boolean, relative: string): string {
  let out: string;
  if (!relative) out = targetNorm;
  else if (targetNorm.endsWith("/")) out = `${targetNorm}${relative}`;
  else out = `${targetNorm}/${relative}`;
  return windows ? out.replace(/\//g, "\\") : out;
}

/** 规范化配置里的映射表: 去空、去首尾空白, 保留顺序。纯函数。 */
export function normalizePathMappings(value: unknown): PathMapping[] {
  if (!Array.isArray(value)) return [];
  const out: PathMapping[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const from = typeof record.from === "string" ? record.from.trim() : "";
    const to = typeof record.to === "string" ? record.to.trim() : "";
    if (!from || !to) continue;
    out.push({ from, to });
  }
  return out;
}

/**
 * 纯换算: 逻辑路径 → 实际路径。没命中任何映射就原样返回。
 * 导出纯函数便于穷举测试; 业务代码走 `resolveRealPath(rt, path)`。
 */
export function applyPathMappings(
  logicalPath: string,
  mappings: readonly PathMapping[] | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!mappings || mappings.length === 0) return logicalPath;
  const logicalWindows = isWindowsStylePath(logicalPath);
  const logicalNorm = normalizePathForMatch(logicalPath);
  // Windows 逻辑路径大小写不敏感; POSIX 逻辑路径保持平台老行为
  const caseInsensitive = logicalWindows || platform === "win32";
  let best: { fromNorm: string; toNorm: string; toWindows: boolean; length: number } | null = null;
  for (const mapping of mappings) {
    // 风格不混用: Windows 逻辑路径只和 Windows 风格 from 匹配, POSIX 同理
    if (isWindowsStylePath(mapping.from) !== logicalWindows) continue;
    const fromNorm = normalizePathForMatch(mapping.from);
    if (!hasPrefixBoundary(logicalNorm, fromNorm, caseInsensitive)) continue;
    if (best && fromNorm.length <= best.length) continue;
    best = {
      fromNorm,
      toNorm: normalizePathForMatch(mapping.to),
      toWindows: isWindowsStylePath(mapping.to),
      length: fromNorm.length,
    };
  }
  if (!best) return logicalPath;
  const exact = caseInsensitive
    ? logicalNorm.toLowerCase() === best.fromNorm.toLowerCase()
    : logicalNorm === best.fromNorm;
  if (exact) return joinMappedTarget(best.toNorm, best.toWindows, "");
  const relative = logicalNorm.slice(best.fromNorm.length).replace(/^\/+/, "");
  return joinMappedTarget(best.toNorm, best.toWindows, relative);
}

/** 运行时持有的设置里取映射表换算。 */
export function resolveRealPath(
  rt: { readonly settings: Pick<Settings, "pathMappings"> },
  logicalPath: string,
): string {
  return applyPathMappings(logicalPath, rt.settings.pathMappings);
}
