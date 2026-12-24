import { resolve, sep } from "node:path";
import type { Settings } from "./config";

/**
 * 路径映射 (ADR 0017 决策 5)。
 *
 * 库里 (`libraries.root` / `media_files.path`) 存的永远是**逻辑路径** (用户在桌面/NAS 上
 * 看到的绝对路径); 容器/服务端里实际可读的目录由 `config.json` 的 `pathMappings` 前缀换算。
 * 同路径挂载时不需要任何配置 (映射表为空 = 原样使用)。
 *
 * 规则:
 *  - 最长前缀匹配 (`from` 更长的优先);
 *  - 只在路径分隔符边界上匹配 (`/volume1/video` 不匹配 `/volume1/video2`);
 *  - 只换前缀, 不动其余部分; 不改 DB 里存的绝对路径。
 */
export interface PathMapping {
  from: string;
  to: string;
}

function trimTrailing(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed || sep;
}

function samePathCase(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function startsWithBoundary(path: string, prefix: string, platform: NodeJS.Platform): boolean {
  if (samePathCase(path, prefix, platform)) return true;
  const left = platform === "win32" ? path.toLowerCase() : path;
  const right = platform === "win32" ? prefix.toLowerCase() : prefix;
  if (right.endsWith(sep)) return left.startsWith(right);
  return left.startsWith(`${right}${sep}`);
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
  const normalizedLogical = resolve(logicalPath);
  let best: { from: string; to: string; length: number } | null = null;
  for (const mapping of mappings) {
    const from = trimTrailing(resolve(mapping.from));
    const to = trimTrailing(resolve(mapping.to));
    if (!startsWithBoundary(normalizedLogical, from, platform)) continue;
    if (best && from.length <= best.length) continue;
    best = { from, to, length: from.length };
  }
  if (!best) return logicalPath;
  if (samePathCase(normalizedLogical, best.from, platform)) return best.to;
  const relative = normalizedLogical.slice(best.from.length).replace(/^[\\/]+/, "");
  if (best.to.endsWith(sep)) return `${best.to}${relative}`;
  return `${best.to}${sep}${relative}`;
}

/** 运行时持有的设置里取映射表换算。 */
export function resolveRealPath(
  rt: { readonly settings: Pick<Settings, "pathMappings"> },
  logicalPath: string,
): string {
  return applyPathMappings(logicalPath, rt.settings.pathMappings);
}
