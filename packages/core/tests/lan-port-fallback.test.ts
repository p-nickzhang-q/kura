import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../src/exit";
import { loadSettings, saveSettings } from "../src/config";
import {
  DEFAULT_LAN_PORT,
  LAN_PORT_ATTEMPTS,
  generateLanToken,
  startLanServer,
  type LanServerInfo,
  type StartLanServerOptions,
} from "../src/lan";
import { LanServiceController } from "../src/lan-service";
import { openRuntime, type Runtime } from "../src/runtime";

const DEFAULT_RANGE = Array.from({ length: LAN_PORT_ATTEMPTS }, (_, i) => DEFAULT_LAN_PORT + i);

function realListen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ port, host });
  });
}

function busyError(code: "EADDRINUSE" | "EACCES"): NodeJS.ErrnoException {
  return Object.assign(new Error(`simulated ${code}`), { code });
}

const minimalRt = { db: { all: () => [], get: () => null } } as never;

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("startLanServer 端口回退 (ADR 0021)", () => {
  test("默认 48620–48639 全部 EADDRINUSE/EACCES 后走系统分配端口: 200 页面/API 且 URL 用真实端口", async () => {
    const token = generateLanToken();
    const failed: number[] = [];
    const info = await startLanServer(minimalRt, {
      token,
      host: "127.0.0.1",
      listen: async (server, port, host) => {
        if (port > 0) {
          failed.push(port);
          throw busyError(port === DEFAULT_LAN_PORT ? "EACCES" : "EADDRINUSE");
        }
        await realListen(server, 0, host);
      },
    });
    try {
      expect(failed).toEqual(DEFAULT_RANGE);
      expect(info.port).toBeGreaterThan(0);
      expect(info.urls.length).toBeGreaterThan(0);
      for (const url of info.urls) {
        expect(url).toContain(`:${info.port}/?token=`);
      }

      const base = `http://127.0.0.1:${info.port}`;
      const auth = `token=${encodeURIComponent(token)}`;
      const page = await fetch(`${base}/?${auth}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect((await page.text()).length).toBeGreaterThan(500);

      const api = await fetch(`${base}/api/capabilities?${auth}`);
      expect(api.status).toBe(200);
      const body = (await api.json()) as { ffmpeg: boolean };
      expect(typeof body.ffmpeg).toBe("boolean");

      // token 鉴权语义不回退: 无 token 一律 404
      expect((await fetch(`${base}/`)).status).toBe(404);
      expect((await fetch(`${base}/api/capabilities`)).status).toBe(404);
    } finally {
      await info.close();
    }

    // 关掉后端口真的释放, 记住并优先用这个实际端口能立刻重新绑定
    const reused = await startLanServer(minimalRt, {
      token,
      host: "127.0.0.1",
      preferredPort: info.port,
    });
    try {
      expect(reused.port).toBe(info.port);
    } finally {
      await reused.close();
    }
  });

  test("优先保存端口 → 默认范围 → 系统分配的顺序固定, 诊断不阻塞回退", async () => {
    const token = generateLanToken();
    const attempts: number[] = [];
    let releaseDiagnostic!: () => void;
    const diagnosticGate = new Promise<void>((resolveGate) => {
      releaseDiagnostic = resolveGate;
    });
    let diagnosticCalled = false;
    let diagnosticPorts: readonly number[] = [];
    let info: LanServerInfo | null = null;
    try {
      const started = startLanServer(minimalRt, {
        token,
        preferredPort: 50123,
        host: "127.0.0.1",
        platform: "win32",
        diagnosePortOccupancy: async ({ ports }) => {
          diagnosticCalled = true;
          diagnosticPorts = ports;
          await diagnosticGate;
          return null;
        },
        listen: async (server, port, host) => {
          attempts.push(port);
          if (port > 0) throw busyError("EADDRINUSE");
          await realListen(server, 0, host);
        },
      });
      info = await withTimeout(started, 400, "诊断阻塞了系统端口回退");
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));
      expect(diagnosticCalled).toBe(true);
      expect(diagnosticPorts).toContain(50123);
      expect(attempts).toEqual([50123, ...DEFAULT_RANGE, 0]);
      expect(info.port).toBeGreaterThan(0);
    } finally {
      releaseDiagnostic();
      if (info) await info.close();
    }
  });

  test("固定范围与系统端口都失败: 错误说明尝试过的端口/可能原因/建议, 不泄漏 token", async () => {
    const token = generateLanToken();
    let error: unknown = null;
    try {
      await startLanServer(minimalRt, {
        token,
        host: "127.0.0.1",
        platform: "win32",
        listen: async () => {
          throw busyError("EADDRINUSE");
        },
        diagnosePortOccupancy: async () => [
          { pid: 4242, ports: [48620, 48621], processName: "Kura.exe", kind: "kura" },
        ],
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AppError);
    const message = (error as Error).message;
    expect(message).toContain("48620–48639");
    expect(message).toContain("系统分配端口");
    expect(message).toContain("EADDRINUSE");
    expect(message).toContain("Kura.exe (PID 4242");
    expect(message).toContain("完全退出所有 Kura 进程");
    expect(message).toContain("重启电脑");
    expect(message).not.toContain(token);
    expect(message).not.toContain("/home/");
    expect(message).not.toContain("token=");
  });

  test("非法端口选项被明确拒绝或忽略, 不把非法值传给绑定", async () => {
    const token = generateLanToken();
    await expect(startLanServer(minimalRt, { token, port: -1 })).rejects.toThrow("端口参数无效");
    await expect(startLanServer(minimalRt, { token, port: 70000 })).rejects.toThrow("端口参数无效");
    await expect(startLanServer(minimalRt, { token, portAttempts: -1 })).rejects.toThrow("尝试次数无效");

    const attempts: number[] = [];
    const info = await startLanServer(minimalRt, {
      token,
      port: 50100,
      portAttempts: 1,
      // 手改坏的/来自旧客户端的非法优先端口: 必须忽略, 不尝试绑定 80/NaN 等
      preferredPort: 80,
      host: "127.0.0.1",
      listen: async (server, port, host) => {
        attempts.push(port);
        if (port === 50100) throw busyError("EADDRINUSE");
        await realListen(server, 0, host);
      },
    });
    try {
      expect(attempts).toEqual([50100, 0]);
      expect(info.port).toBeGreaterThan(0);
    } finally {
      await info.close();
    }
  });
});

describe("LanServiceController 端口持久化与并发清理 (ADR 0021)", () => {
  let root: string;
  let rt: Runtime;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-lan-service-"));
    rt = await openRuntime({ dataDir: join(root, "data") });
  });

  afterEach(async () => {
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  function fakeController(
    ports: number[],
    hooks: {
      save?: (paths: Runtime["paths"], patch: Parameters<typeof saveSettings>[1]) => ReturnType<typeof saveSettings>;
      onStart?: (options: StartLanServerOptions) => void | Promise<void>;
      onClose?: (port: number) => void;
    } = {},
  ) {
    const preferredSeen: (number | null)[] = [];
    const closed: number[] = [];
    const events: string[] = [];
    const controller = new LanServiceController({
      runtime: rt,
      ...(hooks.save ? { save: hooks.save } : {}),
      startServer: async (_runtime, options) => {
        preferredSeen.push(options.preferredPort ?? null);
        await hooks.onStart?.(options);
        const port = ports.shift();
        if (port === undefined) throw new Error("no fake port left");
        events.push(`start:${port}`);
        return {
          port,
          urls: [`http://192.168.31.243:${port}/?token=secret-token`],
          hasLanAddress: true,
          close: async () => {
            events.push(`close:${port}`);
            closed.push(port);
            hooks.onClose?.(port);
          },
        };
      },
    });
    return { controller, preferredSeen, closed, events };
  }

  test("启动成功保存实际端口; 下次优先尝试; 关闭不清端口; 端口变了更新保存", async () => {
    const { controller, preferredSeen, closed } = fakeController([51234, 51235]);
    let snap = await controller.start();
    expect(snap).toMatchObject({ running: true, port: 51234, error: null });
    expect(snap.urls[0]).toContain(":51234/");
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: true, lanPort: 51234 });
    expect(rt.settings.lanPort).toBe(51234);

    // 重复 start 复用现有服务, 不建第二个
    snap = await controller.start();
    expect(snap.port).toBe(51234);
    expect(preferredSeen).toEqual([null]);

    await controller.stop();
    expect(closed).toEqual([51234]);
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: false, lanPort: 51234 });

    // 再开启优先用记住端口; 这次假设不可用回退到新端口并更新
    snap = await controller.start();
    expect(preferredSeen).toEqual([null, 51234]);
    expect(snap.port).toBe(51235);
    expect(loadSettings(rt.paths).lanPort).toBe(51235);
    await controller.stop();
    expect(loadSettings(rt.paths).lanPort).toBe(51235);
  });

  test("启动前已保存端口被传给 startLanServer; 保存失败降级让服务继续运行", async () => {
    saveSettings(rt.paths, { lanPort: 52345 });
    rt.settings = loadSettings(rt.paths);

    const { controller, preferredSeen } = fakeController([52345], {
      save: () => {
        throw Object.assign(new Error("EACCES: permission denied, open '/home/user/secret/config.json'"), {
          code: "EACCES",
        });
      },
    });
    const snap = await controller.start();
    expect(preferredSeen).toEqual([52345]);
    expect(snap.running).toBe(true);
    expect(snap.port).toBe(52345);
    expect(snap.error).toBeNull();
    expect(snap.urls[0]).toContain(":52345/");

    const stopped = await controller.stop();
    expect(stopped.running).toBe(false);
  });

  test("启动失败保留错误且落成关闭, 不清记住的端口", async () => {
    saveSettings(rt.paths, { lanPort: 51234, lanPlay: true });
    rt.settings = loadSettings(rt.paths);
    const controller = new LanServiceController({
      runtime: rt,
      startServer: async () => {
        throw new AppError("局域网播放启动失败：端口范围 48620–48639 和系统分配端口都不可用 (EADDRINUSE)。", 3);
      },
    });
    const snap = await controller.start();
    expect(snap.running).toBe(false);
    expect(snap.error).toContain("48620–48639");
    expect(snap.error).toContain("系统分配端口");
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: false, lanPort: 51234 });
    // 错误不会因为保存失败或下一次查询被静默抹掉
    expect(controller.snapshot().error).toContain("系统分配端口");
  });

  test("启动期间关闭: stop 等启动完成再真正关闭, 不留 listener; dispose 关掉晚到启动", async () => {
    let announceListening!: () => void;
    const listening = new Promise<void>((resolveListening) => {
      announceListening = resolveListening;
    });
    let releaseStart!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      releaseStart = resolveGate;
    });
    const closed: number[] = [];
    let listeningPort = 0;
    const controller = new LanServiceController({
      runtime: rt,
      startServer: async (_runtime, options) => {
        const info = await startLanServer(rt, {
          ...options,
          host: "127.0.0.1",
          port: 0,
        });
        listeningPort = info.port;
        announceListening();
        await gate;
        return {
          ...info,
          close: async () => {
            closed.push(info.port);
            await info.close();
          },
        };
      },
    });

    const startPromise = controller.start();
    await listening;
    expect(controller.snapshot().running).toBe(false);
    const stopPromise = controller.stop();
    let stopResolved = false;
    void stopPromise.then(() => {
      stopResolved = true;
    });
    await new Promise((resolveTick) => setTimeout(resolveTick, 20));
    expect(stopResolved).toBe(false);

    releaseStart();
    const startSnap = await startPromise;
    const stopSnap = await stopPromise;
    expect(startSnap.running).toBe(true);
    expect(stopSnap.running).toBe(false);
    expect(closed).toEqual([listeningPort]);

    // 端口确实释放, 能绑定回同一端口
    const probe = await startLanServer(rt, {
      token: generateLanToken(),
      preferredPort: listeningPort,
      host: "127.0.0.1",
    });
    try {
      expect(probe.port).toBe(listeningPort);
    } finally {
      await probe.close();
    }

    // dispose 在启动中途触发时, 晚到的 server 也必须立刻关闭
    let announceSecond!: () => void;
    const secondListening = new Promise<void>((resolveListening) => {
      announceSecond = resolveListening;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolveGate) => {
      releaseSecond = resolveGate;
    });
    const closedLate: number[] = [];
    let latePort = 0;
    const lateController = new LanServiceController({
      runtime: rt,
      startServer: async (_runtime, options) => {
        const info = await startLanServer(rt, { ...options, host: "127.0.0.1", port: 0 });
        latePort = info.port;
        announceSecond();
        await secondGate;
        return {
          ...info,
          close: async () => {
            closedLate.push(info.port);
            await info.close();
          },
        };
      },
    });
    const lateStart = lateController.start();
    await secondListening;
    lateController.dispose();
    releaseSecond();
    const lateSnap = await lateStart;
    expect(lateSnap.running).toBe(false);
    expect(closedLate).toEqual([latePort]);
    const probeLate = await startLanServer(rt, {
      token: generateLanToken(),
      preferredPort: latePort,
      host: "127.0.0.1",
    });
    try {
      expect(probeLate.port).toBe(latePort);
    } finally {
      await probeLate.close();
    }
  });

  test("快速 start/stop/start: 旧 server 先关再建新 server, 最终状态与持久化正确", async () => {
    const { controller, events } = fakeController([51001, 51002]);
    const p1 = controller.start();
    const p2 = controller.stop();
    const p3 = controller.start();
    const [s1, s2, s3] = await Promise.all([p1, p2, p3]);
    expect(s1.running).toBe(true);
    expect(s1.port).toBe(51001);
    expect(s2.running).toBe(false);
    expect(s3.running).toBe(true);
    expect(s3.port).toBe(51002);
    // 旧 server 在关掉后才启动第二个; 不会被晚到的旧启动覆盖
    expect(events).toEqual(["start:51001", "close:51001", "start:51002"]);
    expect(controller.snapshot().port).toBe(51002);
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: true, lanPort: 51002 });

    // 同时重复 start 只触发一次底层启动
    let releases = 0;
    const another = fakeController([51003], {
      onStart: async () => {
        releases += 1;
        await new Promise((resolveTick) => setTimeout(resolveTick, 10));
      },
    });
    const [a, b] = await Promise.all([another.controller.start(), another.controller.start()]);
    expect(releases).toBe(1);
    expect(a.port).toBe(51003);
    expect(b.port).toBe(51003);
    await another.controller.stop();
    await controller.stop();
  });

  test("启动过程中其它配置并发写入不会被端口/开关保存覆盖", async () => {
    const { controller } = fakeController([51999], {
      onStart: async () => {
        // 模拟启动 await 期间主进程/CLI 保存了别的设置
        saveSettings(rt.paths, { proxy: "http://127.0.0.1:7890", translate: true });
      },
    });
    const snap = await controller.start();
    expect(snap.running).toBe(true);
    const saved = loadSettings(rt.paths);
    expect(saved.proxy).toBe("http://127.0.0.1:7890");
    expect(saved.translate).toBe(true);
    expect(saved.lanPort).toBe(51999);
    expect(saved.lanPlay).toBe(true);
    await controller.stop();
    expect(loadSettings(rt.paths).proxy).toBe("http://127.0.0.1:7890");
  });
});
