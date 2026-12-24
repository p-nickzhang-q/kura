import { createHttpApi, type HttpClientOptions } from "./http";
import { createIpcApi, detectIpcBridge } from "./ipc";
import type { KuraApi } from "./types";

export { KURA_API_KEY } from "./context";
export type { KuraApi, KuraCapabilities, KuraFsEntry, KuraFsList, KuraTransport } from "./types";
export type { HttpClientOptions } from "./http";
export type { ConfirmPrompt, KuraEventSourceFactory, KuraEventSourceLike } from "./http";
export { KuraHttpError } from "./http";

/**
 * 运行时探测 (ADR 0028 决策 6): `preload 的 kura 桥` 存在 → ipc; 否则 → http。
 * 一份构建产物同时给 Electron 与浏览器, 不需要两份前端。
 */
export function createKuraApi(options: Partial<HttpClientOptions> = {}): KuraApi {
  const bridge = detectIpcBridge();
  if (bridge) return createIpcApi(bridge);
  return createHttpApi({
    token: options.token ?? "",
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.eventSourceImpl !== undefined ? { eventSourceImpl: options.eventSourceImpl } : {}),
    ...(options.confirm !== undefined ? { confirm: options.confirm } : {}),
  });
}
