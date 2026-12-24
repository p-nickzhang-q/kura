/**
 * /api/capabilities 的 service: 按宿主实际能力回答。
 *
 * 桌面内嵌 LAN 保持原样只回 transcodeCapabilities() ({ffmpeg, ffprobe, transcode, duration, hls});
 * 服务端没有 Electron, 额外声明:
 *  - revealInFolder:false (ADR 0028 决策 4: 无本地文件夹概念);
 *  - organizeAvailable + organizeReason: 探测媒体卷是否可写。只读卷 (Docker `:ro`)
 *    或所有库都设为「只索引」时明确置 false 并给原因, 而不是等点了应用到才失败。
 *    只读卷 + organizeEnabled:false 是合法组合, 扫描/刮削/播放照常可用。
 */
import { accessSync, constants, statSync } from "node:fs";
import type { Runtime } from "../runtime";
import { listLibraries } from "../db/rows";
import { resolveRealPath } from "../path-map";
import { transcodeCapabilities } from "./media";
import type { ApiHost, JsonValue } from "./types";

export interface CapabilitiesInput {
  host?: ApiHost;
}

export interface ServerCapabilities extends ReturnType<typeof transcodeCapabilities> {
  revealInFolder: boolean;
  organizeAvailable: boolean;
  organizeReason: string | null;
}

/** 目录是否可写: access W_OK + (非 Windows) 检查 mode 写位 —— 容器里以 root 跑时 chmod 555 仍可能通过 access。 */
function directoryWritable(root: string): { ok: true } | { ok: false; reason: "missing" | "readonly" } {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(root);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!info.isDirectory()) return { ok: false, reason: "missing" };
  if (process.platform !== "win32" && (info.mode & 0o222) === 0) return { ok: false, reason: "readonly" };
  try {
    accessSync(root, constants.W_OK);
    return { ok: true };
  } catch {
    return { ok: false, reason: "readonly" };
  }
}

/** 探测服务端当前能否整理: 至少一个允许整理的库, 且它的媒体根可写。 */
export function probeOrganizeCapability(rt: Runtime): { organizeAvailable: boolean; organizeReason: string | null } {
  const libraries = listLibraries(rt.db);
  if (libraries.length === 0) return { organizeAvailable: false, organizeReason: "还没有媒体库" };
  const enabled = libraries.filter((library) => library.organizeEnabled !== false);
  if (enabled.length === 0) {
    return { organizeAvailable: false, organizeReason: "所有媒体库都设为只索引（不整理）" };
  }
  const reasons = new Set<"missing" | "readonly">();
  for (const library of enabled) {
    const result = directoryWritable(resolveRealPath(rt, library.root));
    if (result.ok) return { organizeAvailable: true, organizeReason: null };
    reasons.add(result.reason);
  }
  if (reasons.size === 1 && reasons.has("readonly")) {
    return { organizeAvailable: false, organizeReason: "媒体卷是只读的（无法移动文件或写 NFO）" };
  }
  if (reasons.size === 1 && reasons.has("missing")) {
    return { organizeAvailable: false, organizeReason: "媒体库目录不存在或尚未挂载" };
  }
  return { organizeAvailable: false, organizeReason: "没有可写的媒体库目录（部分未挂载、部分只读）" };
}

export function capabilitiesApi(rt: Runtime, input: CapabilitiesInput = {}): JsonValue {
  const transcode = transcodeCapabilities();
  if ((input.host ?? "desktop") === "server") {
    const organize = probeOrganizeCapability(rt);
    const server: ServerCapabilities = {
      ...transcode,
      revealInFolder: false,
      organizeAvailable: organize.organizeAvailable,
      organizeReason: organize.organizeReason,
    };
    return server as unknown as JsonValue;
  }
  return transcode as unknown as JsonValue;
}
