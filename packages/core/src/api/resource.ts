/**
 * 图片缓存资源的只读解析 (对应桌面自定义协议 kura-res:// 的 HTTP 版本, ADR 0017 决策 5)。
 *
 * 只认 `<8..64 位小写十六进制>.<图片后缀>` 的文件名, 且必须落在 dataDir/resources 内 ——
 * 不接受任意路径, 不列目录。
 */
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Runtime } from "../runtime";
import { resourceDir } from "../tasks/resources";
import { contentTypeForPath, isPathWithinRoot } from "./media";

export const RESOURCE_NAME_PATTERN = /^[a-f0-9]{8,64}\.(jpg|jpeg|png|webp|gif)$/;

export interface MediaDescriptor {
  path: string;
  size: number;
  mtimeMs: number;
  contentType: string;
}

export async function resolveResourceFile(rt: Runtime, name: string): Promise<MediaDescriptor | null> {
  if (!RESOURCE_NAME_PATTERN.test(name)) return null;
  const root = resolve(resourceDir(rt));
  const target = resolve(join(root, name));
  if (!isPathWithinRoot(root, target)) return null;
  try {
    const info = await stat(target);
    if (!info.isFile()) return null;
    return { path: target, size: info.size, mtimeMs: info.mtimeMs, contentType: contentTypeForPath(target) };
  } catch {
    return null;
  }
}
