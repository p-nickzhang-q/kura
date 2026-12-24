/**
 * 业务事件通道 (ADR 0028 决策 1/3): service 层只把事件交给宿主注入的 sink,
 * 不关心它是 Electron 的 `webContents.send` 还是服务端的 SSE。
 *
 * channel 沿用桌面现有的 7 个推送通道 —— `window:state` 是窗口状态, 桌面专属, 不进 SSE。
 */
import type { JsonValue } from "./types";

export const API_EVENT_CHANNELS = [
  "bind:progress",
  "nfo:progress",
  "organize:progress",
  "scan:event",
  "scrape:progress",
  "suggest:progress",
  "translate:progress",
] as const;

export type ApiEventChannel = (typeof API_EVENT_CHANNELS)[number];

/** 一条事件: `{channel, payload}`; SSE 的 `data:` 就是它的 JSON。 */
export interface ApiEvent {
  channel: ApiEventChannel;
  payload: JsonValue;
}

/** 宿主注入的事件出口。桌面接 `win?.webContents.send(channel, payload)`, 服务端接 SSE 广播。 */
export type ApiEventSink = (event: ApiEvent) => void;

export function isApiEventChannel(value: string): value is ApiEventChannel {
  return (API_EVENT_CHANNELS as readonly string[]).includes(value);
}

/** 没有 sink (CLI / 测试) 时丢弃事件 —— 事件只是实时进度, 状态以 tasks 表为准。 */
export function emitApiEvent(sink: ApiEventSink | undefined, channel: ApiEventChannel, payload: unknown): void {
  if (!sink) return;
  sink({ channel, payload: payload as unknown as JsonValue });
}
