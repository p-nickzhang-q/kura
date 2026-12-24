import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiEvent, ApiEventSink } from "@kura/core";

/**
 * SSE 事件总线 (ADR 0028 决策 3)。
 *
 * 一个 `GET /api/events` 流, 事件体 `{channel, payload}`, channel 沿用桌面现有的 7 个
 * 业务推送通道 (`window:state` 是窗口状态, 桌面专属, 不进 SSE)。
 *
 * **不靠内存补状态**: 这里只负责「实时」—— 进度事件不落库, 断线重连后客户端从
 * `GET /api/tasks` 取快照 (状态以 tasks 表为准)。
 */
export const SSE_KEEPALIVE_MS = 15_000;

interface SseClient {
  res: ServerResponse;
  timer: ReturnType<typeof setInterval> | null;
  cleanup?: () => void;
}

export interface EventHubOptions {
  /** 心跳间隔 (ms): 注释行 `: keepalive`, 防止中间代理把空闲连接掐掉。 */
  keepaliveMs?: number;
}

export class EventHub {
  private readonly clients = new Set<SseClient>();
  private readonly keepaliveMs: number;

  constructor(options: EventHubOptions = {}) {
    const ms = options.keepaliveMs;
    this.keepaliveMs = typeof ms === "number" && Number.isFinite(ms) && ms >= 10 ? ms : SSE_KEEPALIVE_MS;
  }

  /** 当前打开的 SSE 连接数 (诊断 / 断连清理测试用)。 */
  get clientCount(): number {
    return this.clients.size;
  }

  /**
   * 接一个 SSE 连接。返回清理函数 (幂等); 连接断开/出错时自动清理。
   * 调用方负责先把响应头写成 `text/event-stream`。
   *
   * 断开判定要盯 **socket close**: SSE 响应永远不会自己结束, 所以连接断开 =
   * 客户端销毁了这条 TCP 连接。不能只靠 `res.on("close")` —— Bun 的 node:http
   * 在客户端中止时只发 req 的 aborted/close, 不发 res close; 而 `req.on("close")`
   * 在 Node 上又会在请求体读完后立刻发 (GET 无 body 时等于刚订阅就清理)。socket 的
   * close 在两个运行时都只在真的断连时触发。
   */
  subscribe(req: IncomingMessage, res: ServerResponse): () => void {
    const client: SseClient = { res, timer: null };
    const socket = req.socket;
    const cleanup = (): void => {
      this.remove(client);
      socket.off("close", cleanup);
      req.off("aborted", cleanup);
      res.off("close", cleanup);
      res.off("error", cleanup);
    };
    client.cleanup = cleanup;
    const timer = setInterval(() => {
      this.write(client, ": keepalive\n\n");
    }, this.keepaliveMs);
    (timer as { unref?: () => void }).unref?.();
    client.timer = timer;
    this.clients.add(client);
    socket.on("close", cleanup);
    req.on("aborted", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    // 立刻写一行注释: 客户端/代理马上知道连接已建立, 不用等第一条业务事件。
    this.write(client, ": connected\n\n");
    return cleanup;
  }

  /** 广播一条业务事件。写失败的连接直接踢掉, 不影响其它订阅者。 */
  emit(event: ApiEvent): void {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of [...this.clients]) this.write(client, frame);
  }

  /** 关停时结束所有 SSE 连接 (否则 server.close() 会等长连接自己断开)。 */
  closeAll(): void {
    for (const client of [...this.clients]) {
      this.remove(client);
      try {
        client.res.end();
      } catch {
        // 连接已经断了就算了
      }
    }
  }

  private write(client: SseClient, chunk: string): void {
    const res = client.res;
    if (res.writableEnded || res.destroyed) {
      this.remove(client);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      this.remove(client);
    }
  }

  private remove(client: SseClient): void {
    if (!this.clients.has(client)) return;
    this.clients.delete(client);
    if (client.timer) clearInterval(client.timer);
    client.timer = null;
    client.cleanup?.();
  }
}

/** 把一个 EventHub 包成 core 的 service 层事件 sink。 */
export function hubEventSink(hub: EventHub): ApiEventSink {
  return (event) => hub.emit(event);
}
