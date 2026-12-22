import { AppError, EXIT } from "./exit";
import { loadSettings, normalizeLanPort, saveSettings, type Settings } from "./config";
import { generateLanToken, startLanServer, type LanServerInfo, type StartLanServerOptions } from "./lan";
import type { Paths } from "./paths";
import type { Runtime } from "./runtime";

/**
 * 手机局域网播放服务的生命周期管理器 (ADR 0022)。
 *
 * 所有 start/stop 串行排队:
 * - 启动未完成时再点开启不会建出第二个 server;
 * - 启动未完成时关闭会等它完成再真正关闭, 不会留下晚到 listener;
 * - 旧 server 永远先关掉才轮到新 server, 不会出现"旧 server 覆盖新 server";
 * - 启动成功持久化实际端口 (失败只降级, 不影响本次运行); 关闭开关不清端口;
 * - dispose (退出/关窗) 立刻关当前 server, 晚到的启动结果也直接关闭。
 */
export interface LanServiceSnapshot {
  running: boolean;
  port: number | null;
  urls: string[];
  hasLanAddress: boolean;
  error: string | null;
}

export interface LanSettingsPatch {
  lanPlay?: boolean;
  lanPort?: number | null;
  lanToken?: string;
}

export interface LanServerOverrides {
  host?: string;
  port?: number;
  portAttempts?: number;
  fallbackToEphemeral?: boolean;
  listen?: StartLanServerOptions["listen"];
  platform?: NodeJS.Platform;
  diagnosePortOccupancy?: StartLanServerOptions["diagnosePortOccupancy"];
}

export interface LanServiceOptions {
  runtime: Runtime;
  /** 测试注入: 默认 startLanServer。 */
  startServer?: (rt: Runtime, options: StartLanServerOptions) => Promise<LanServerInfo>;
  load?: (paths: Paths) => Settings;
  save?: (paths: Paths, patch: LanSettingsPatch) => Settings;
  generateToken?: () => string;
  /** 只给测试缩小绑定地址/端口; 生产不传。 */
  serverOverrides?: LanServerOverrides;
  /** 配置保存成功后同步宿主内存 (main.ts 的 settings / rt.settings)。 */
  onSettings?: (next: Settings) => void;
}

async function safeClose(server: LanServerInfo | null): Promise<void> {
  if (!server) return;
  try {
    await server.close();
  } catch {
    // 关闭失败也要把引用清掉, 不能让状态停在 running。
  }
}

function startFailureMessage(err: unknown): string {
  if (err instanceof AppError) return err.message;
  const code = (err as { code?: unknown } | null)?.code;
  return `局域网播放启动失败${typeof code === "string" ? ` (${code})` : ""}，请完全退出所有 Kura 进程后重试或重启电脑。`;
}

export class LanServiceController {
  private readonly rt: Runtime;
  private readonly startServerFn: (rt: Runtime, options: StartLanServerOptions) => Promise<LanServerInfo>;
  private readonly load: (paths: Paths) => Settings;
  private readonly save: (paths: Paths, patch: LanSettingsPatch) => Settings;
  private readonly generateToken: () => string;
  private readonly serverOverrides: LanServerOverrides;
  private readonly onSettings?: (next: Settings) => void;
  private server: LanServerInfo | null = null;
  private error: string | null = null;
  private disposed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: LanServiceOptions) {
    this.rt = options.runtime;
    this.startServerFn = options.startServer ?? startLanServer;
    this.load = options.load ?? loadSettings;
    this.save = options.save ?? ((paths, patch) => saveSettings(paths, patch));
    this.generateToken = options.generateToken ?? generateLanToken;
    this.serverOverrides = options.serverOverrides ?? {};
    this.onSettings = options.onSettings;
  }

  snapshot(): LanServiceSnapshot {
    return {
      running: Boolean(this.server),
      port: this.server?.port ?? null,
      urls: this.server ? [...this.server.urls] : [],
      hasLanAddress: this.server?.hasLanAddress ?? false,
      error: this.error,
    };
  }

  start(): Promise<LanServiceSnapshot> {
    return this.enqueue(() => this.startInner());
  }

  stop(): Promise<LanServiceSnapshot> {
    return this.enqueue(() => this.stopInner());
  }

  /** 退出/关窗: 同步触发关闭; 在途启动返回后也会立刻关闭, 不留 listener。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.error = null;
    const current = this.server;
    this.server = null;
    if (current) void safeClose(current);
  }

  /** 等当前排队操作结束 (测试/需要确保释放完成时用)。 */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private persist(patch: LanSettingsPatch): boolean {
    try {
      const saved = this.save(this.rt.paths, patch);
      this.rt.settings = saved;
      this.onSettings?.(saved);
      return true;
    } catch {
      // 配置写失败 (只读盘/权限/磁盘满) 不能让已经起来的服务假装失败;
      // 也不把含绝对路径的底层错误暴露到界面。
      return false;
    }
  }

  private ensureToken(current: Settings): string {
    if (current.lanToken) return current.lanToken;
    const token = this.generateToken();
    this.persist({ lanToken: token });
    return token;
  }

  private async startInner(): Promise<LanServiceSnapshot> {
    if (this.disposed) return this.snapshot();
    if (this.server) {
      this.error = null;
      const current = this.load(this.rt.paths);
      if (current.lanPlay !== true || normalizeLanPort(current.lanPort) !== this.server.port) {
        this.persist({ lanPlay: true, lanPort: this.server.port });
      }
      return this.snapshot();
    }
    let started: LanServerInfo | null = null;
    try {
      const current = this.load(this.rt.paths);
      const token = this.ensureToken(current);
      if (this.disposed) return this.snapshot();
      started = await this.startServerFn(this.rt, {
        ...this.serverOverrides,
        token,
        preferredPort: normalizeLanPort(current.lanPort),
      });
      if (this.disposed) {
        await safeClose(started);
        return this.snapshot();
      }
      this.server = started;
      this.error = null;
      this.persist({ lanPlay: true, lanPort: started.port });
    } catch (err) {
      if (started) await safeClose(started);
      this.server = null;
      if (!this.disposed) {
        this.error = startFailureMessage(err);
        this.persist({ lanPlay: false });
      }
    }
    return this.snapshot();
  }

  private async stopInner(): Promise<LanServiceSnapshot> {
    this.error = null;
    const current = this.server;
    this.server = null;
    if (current) await safeClose(current);
    // 关闭开关不扑掉 lanPort: 下次开启继续优先用同一端口, 安卓 baseURL 不漂移。
    if (!this.disposed) this.persist({ lanPlay: false });
    return this.snapshot();
  }
}

export function createLanServiceController(options: LanServiceOptions): LanServiceController {
  return new LanServiceController(options);
}
