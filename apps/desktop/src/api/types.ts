/**
 * 渲染层的传输无关接口 (ADR 0028 P3 决策 6)。
 *
 * 一份 UI 同时跑在 Electron (preload 的 kura 桥 → ipc) 与浏览器 (fetch + SSE → http)。
 * 接口覆盖全部 preload 暴露的方法与 8 个事件订阅; 额外加能力位、图片 URL 收敛与目录浏览。
 */
export type KuraTransport = "ipc" | "http";

export interface KuraCapabilities {
  ffmpeg?: boolean;
  ffprobe?: boolean;
  transcode?: boolean;
  /** 桌面能弹系统资源管理器; 服务端没有本地文件夹概念 (ADR 0028 决策 4)。 */
  revealInFolder: boolean;
  /** 至少一个库可整理 (卷可写、未被设为只索引)。 */
  organizeAvailable: boolean;
  organizeReason: string | null;
}

export interface KuraFsEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number | null;
}

export interface KuraFsList {
  path: string;
  roots: string[];
  dirs: KuraFsEntry[];
  files: KuraFsEntry[];
}

export interface KuraApi extends Omit<KuraBridge, "addLibrary"> {
  readonly transport: KuraTransport;
  readonly hasToken: boolean;
  /**
   * 建库: 桌面仍弹系统目录选择框 (忽略 root); 浏览器必须带 root (来自 /api/fs/list 或手填)。
   */
  addLibrary(domain?: "av" | "video", root?: string): Promise<KuraLibrary | null>;
  /** 宿主能力位 (浏览器按它隐藏/禁用桌面专属交互)。 */
  capabilities(): Promise<KuraCapabilities>;
  /**
   * 图片 URL 收敛点: ipc 原样返回 kura-res:// / kura-file://;
   * http 走 /api/image?... 或 /api/resource?... 并带上访问 token。
   */
  imageUrl(url: string | null | undefined): string | null;
  /** 服务端目录浏览 (仅 http; 桌面走系统目录选择框)。 */
  fsList(path?: string): Promise<KuraFsList>;
}
