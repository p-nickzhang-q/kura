/**
 * 传输无关 service 层的最小契约 (ADR 0028 决策 1)。
 *
 * service 只接收普通值、只返回可 JSON 序列化的值、只抛 AppError;
 * HTTP / IPC 都是它的翻译层, 不在这里出现 req/res。
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** 宿主身份: 决定 /api/capabilities 等「这台宿主能做什么」的回答。 */
export type ApiHost = "desktop" | "server";

/** 共享 HTTP 请求处理器的选项 (桌面内嵌 LAN / packages/server 各传自己的宿主能力)。 */
export interface KuraRequestOptions {
  token: string;
  host?: ApiHost;
  /** 是否额外接受 `Authorization: Bearer <token>` (服务端推荐, 桌面 LAN 保持只认 ?token=)。 */
  allowBearer?: boolean;
  /** 是否额外开放 `GET /api/resource?name=` (服务端; 桌面内嵌 LAN 路由保持原样)。 */
  resourceRoute?: boolean;
  /**
   * 播放页路径 (ADR 0028 P3): 桌面内嵌 LAN 仍在 `/`, 服务端把 LAN 页挂到 `/lan`
   * 以让出 `/` 给 Vue 构建产物; manifest 的 start_url 随之使用同一路径。
   */
  lanPagePath?: string;
}
