/**
 * /api/capabilities 的 service: 按宿主实际能力回答。
 *
 * 桌面内嵌 LAN 保持原样只回 {ffmpeg, ffprobe, transcode} (ADR 0012 已有客户端依赖);
 * 服务端没有 Electron, 额外声明 revealInFolder:false (ADR 0017 决策 4), 以后 organize 等能力位也走这里。
 */
import type { Runtime } from "../runtime";
import { transcodeCapabilities } from "./media";
import type { ApiHost, JsonValue } from "./types";

export interface CapabilitiesInput {
  host?: ApiHost;
}

export interface ServerCapabilities extends ReturnType<typeof transcodeCapabilities> {
  revealInFolder: boolean;
}

export function capabilitiesApi(_rt: Runtime, input: CapabilitiesInput = {}): JsonValue {
  const transcode = transcodeCapabilities();
  if ((input.host ?? "desktop") === "server") {
    const server: ServerCapabilities = { ...transcode, revealInFolder: false };
    return server as unknown as JsonValue;
  }
  return transcode as unknown as JsonValue;
}
