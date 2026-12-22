import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError } from "../src/exit";
import { loadSettings, saveSettings, settingsPath } from "../src/config";
import {
  DEFAULT_LAN_PORT,
  LAN_PORT_ATTEMPTS,
  generateLanToken,
  startLanServer,
  type StartLanServerOptions,
} from "../src/lan";
import { LanServiceController } from "../src/lan-service";
import { openRuntime, type Runtime } from "../src/runtime";

const DEFAULT_RANGE = Array.from({ length: LAN_PORT_ATTEMPTS }, (_, i) => DEFAULT_LAN_PORT + i);
// 每个文件/用例用互不重叠的固定测试端口, 都在 48620–48639 内; 不依赖系统随机端口。
const REAL_PORT = 48620;
const CONTROLLER_PORT_A = 48631;
const CONTROLLER_PORT_B = 48632;
const CONTROLLER_PORT_C = 48633;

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

describe("startLanServer 固定端口范围与旧 Kura 清理 (ADR 0022)", () => {
  test("旧 Kura 占用 48620: 诊断确认后清理旧进程, 回到 48620 重试并正常监听", async () => {
    const token = generateLanToken();
    let oldKuraAlive = true;
    const attempts: number[] = [];
    const terminated: number[] = [];
    const info = await startLanServer(minimalRt, {
      token,
      host: "127.0.0.1",
      platform: "win32",
      listen: async (server, port, host) => {
        attempts.push(port);
        if (oldKuraAlive) throw busyError("EADDRINUSE");
        await realListen(server, port, host);
      },
      diagnosePortOccupancy: async () => [
        { pid: 4242, ports: [48620], processName: "Kura.exe", kind: "kura" },
      ],
      selfPid: 100,
      protectedPids: [100, 50],
      terminateOldKura: async (target, context) => {
        terminated.push(target.pid);
        expect(target.processName).toBe("Kura.exe");
        expect(context.platform).toBe("win32");
        expect(context.gracefulTimeoutMs).toBeGreaterThan(0);
        expect(context.forceTimeoutMs).toBeGreaterThan(0);
        oldKuraAlive = false;
        return { pid: target.pid, ok: true, method: "graceful" };
      },
    });
    try {
      expect(attempts).toEqual([REAL_PORT, REAL_PORT]);
      expect(terminated).toEqual([4242]);
      expect(info.port).toBe(REAL_PORT);
      expect(info.urls.length).toBeGreaterThan(0);
      for (const url of info.urls) expect(url).toContain(`:${REAL_PORT}/?token=`);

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

      // token 鉴权语义不变: 无 token 一律 404
      expect((await fetch(`${base}/`)).status).toBe(404);
      expect((await fetch(`${base}/api/capabilities`)).status).toBe(404);
    } finally {
      await info.close();
    }

    // 关闭后端口真的释放, 可直接重新绑定 48620
    const again = await startLanServer(minimalRt, {
      token,
      host: "127.0.0.1",
      port: REAL_PORT,
      portAttempts: 1,
    });
    try {
      expect(again.port).toBe(REAL_PORT);
    } finally {
      await again.close();
    }
  });

  test("多个旧 Kura 进程占用范围: 全部结束后再回到 48620", async () => {
    const token = generateLanToken();
    let oldKuraAlive = true;
    const order: string[] = [];
    let attempts = 0;
    const info = await startLanServer(minimalRt, {
      token,
      host: "127.0.0.1",
      platform: "win32",
      listen: async (server, port, host) => {
        attempts += 1;
        order.push(`listen:${port}`);
        if (oldKuraAlive) throw busyError("EADDRINUSE");
        await realListen(server, port, host);
      },
      diagnosePortOccupancy: async () => [
        { pid: 4242, ports: [48620], processName: "Kura.exe", kind: "kura" },
        { pid: 4243, ports: [48621], processName: "kura.exe", kind: "kura" },
      ],
      selfPid: 100,
      protectedPids: [100, 50],
      terminateOldKura: async (target) => {
        order.push(`kill:${target.pid}`);
        // 终止两个 PID 后才释放端口 (模拟旧进程直到最后一个结束才退出)
        if (target.pid === 4243) oldKuraAlive = false;
        return { pid: target.pid, ok: true, method: "forced" };
      },
    });
    try {
      expect(info.port).toBe(REAL_PORT);
      expect(order).toEqual([
        `listen:${REAL_PORT}`,
        "kill:4242",
        "kill:4243",
        `listen:${REAL_PORT}`,
      ]);
      expect(attempts).toBe(2);
    } finally {
      await info.close();
    }
  });

  test("非 Kura 占用整个范围: 不结束进程, 不尝试系统端口, 给出 PID/进程名诊断", async () => {
    const token = generateLanToken();
    const attempts: number[] = [];
    let terminated = 0;
    let error: unknown = null;
    try {
      await startLanServer(minimalRt, {
        token,
        host: "127.0.0.1",
        platform: "win32",
        listen: async (_server, port) => {
          attempts.push(port);
          throw busyError("EADDRINUSE");
        },
        diagnosePortOccupancy: async () => [
          { pid: 9999, ports: [48620, 48621], processName: "chrome.exe", kind: "other" },
          { pid: 321, ports: [48625], processName: null, kind: "unknown" },
        ],
        selfPid: 100,
        protectedPids: [100, 50],
        terminateOldKura: async (target) => {
          terminated += 1;
          return { pid: target.pid, ok: true, method: "graceful" };
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AppError);
    expect(terminated).toBe(0);
    expect(attempts).toEqual(DEFAULT_RANGE);
    expect(attempts.every((port) => port >= 48620 && port <= 48639)).toBe(true);
    expect(attempts).not.toContain(0);
    const message = (error as Error).message;
    expect(message).toContain("局域网播放端口 48620–48639 均不可用");
    expect(message).toContain("chrome.exe (PID 9999，占用端口 48620–48621)");
    expect(message).toContain("无法确认占用进程身份");
    expect(message).toContain("不会自动结束无关进程");
    expect(message).toContain("Kura 不会结束未知进程");
    expect(message).toContain("netsh interface ipv4 show excludedportrange protocol=tcp");
    expect(message).not.toContain("系统分配");
    expect(message).not.toContain(token);
    expect(message).not.toContain("/home/");
  });

  test("非 Kura 只占用起始端口: 仍在原固定范围内继续绑定后续端口, 不碰系统端口", async () => {
    const token = generateLanToken();
    const attempts: number[] = [];
    const info = await startLanServer(minimalRt, {
      token,
      host: "127.0.0.1",
      platform: "win32",
      listen: async (server, port, host) => {
        attempts.push(port);
        if (port === DEFAULT_LAN_PORT) throw busyError("EADDRINUSE");
        await realListen(server, port, host);
      },
      diagnosePortOccupancy: async () => [
        { pid: 9999, ports: [DEFAULT_LAN_PORT], processName: "chrome.exe", kind: "other" },
      ],
      selfPid: 100,
      protectedPids: [100, 50],
      terminateOldKura: async () => {
        throw new Error("不应该结束非 Kura 进程");
      },
    });
    try {
      expect(attempts).toEqual([48620, 48621]);
      expect(info.port).toBe(48621);
    } finally {
      await info.close();
    }
  });

  test("无权限结束旧 Kura: 不假装解决, 立即报清晰错误且不换系统端口", async () => {
    const token = generateLanToken();
    const attempts: number[] = [];
    let terminated = 0;
    let error: unknown = null;
    try {
      await startLanServer(minimalRt, {
        token,
        host: "127.0.0.1",
        platform: "win32",
        listen: async (_server, port) => {
          attempts.push(port);
          throw busyError("EADDRINUSE");
        },
        diagnosePortOccupancy: async () => [
          { pid: 4242, ports: [48620], processName: "Kura.exe", kind: "kura" },
        ],
        selfPid: 100,
        protectedPids: [100, 50],
        terminateOldKura: async (target) => {
          terminated += 1;
          return { pid: target.pid, ok: false, method: "none", reason: "permission" };
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AppError);
    expect(terminated).toBe(1);
    // 确认无法清理旧 Kura 就直接给清晰错误, 不再静默换其它端口/系统端口
    expect(attempts).toEqual([48620]);
    const message = (error as Error).message;
    expect(message).toContain("Kura.exe (PID 4242，占用端口 48620)");
    expect(message).toContain("自动结束失败");
    expect(message).toContain("权限不足");
    expect(message).toContain("管理员身份");
    expect(message).not.toContain("系统分配");
    expect(message).not.toContain(token);
  });

  test("调试/仅诊断模式: 不结束旧 Kura, 给出明确模式与 PID 错误", async () => {
    const token = generateLanToken();
    const attempts: number[] = [];
    let terminated = 0;
    let error: unknown = null;
    try {
      await startLanServer(minimalRt, {
        token,
        host: "127.0.0.1",
        platform: "win32",
        allowTerminateOldKura: false,
        listen: async (_server, port) => {
          attempts.push(port);
          throw busyError("EADDRINUSE");
        },
        diagnosePortOccupancy: async () => [
          { pid: 4242, ports: [48620, 48621], processName: "Kura.exe", kind: "kura" },
        ],
        selfPid: 100,
        protectedPids: [100, 50],
        terminateOldKura: async () => {
          terminated += 1;
          return { pid: 4242, ok: true, method: "graceful" };
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AppError);
    expect(terminated).toBe(0);
    expect(attempts).toEqual([48620]);
    expect(attempts.every((port) => port >= 48620 && port <= 48639)).toBe(true);
    const message = (error as Error).message;
    expect(message).toContain("Kura.exe (PID 4242，占用端口 48620–48621)");
    expect(message).toContain("调试/仅诊断模式");
    expect(message).toContain("未自动结束");
    expect(message).not.toContain("系统分配");
  });

  test("父/祖先进程与系统 PID 即使名字像 Kura 也绝不结束, 给清晰错误", async () => {
    const token = generateLanToken();
    let terminated = 0;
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
          { pid: 4100, ports: [48620], processName: "Kura.exe", kind: "kura" },
          { pid: 4, ports: [48621], processName: "Kura.exe", kind: "kura" },
        ],
        selfPid: 100,
        protectedPids: [100, 4100, 4000],
        terminateOldKura: async () => {
          terminated += 1;
          return { pid: 4100, ok: true, method: "graceful" };
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AppError);
    expect(terminated).toBe(0);
    const message = (error as Error).message;
    expect(message).toContain("Kura.exe (PID 4100，占用端口 48620)");
    expect(message).toContain("Kura.exe (PID 4，占用端口 48621)");
    expect(message).toContain("当前进程/父祖先进程/系统进程");
    expect(message).toContain("Kura 不会结束它");
  });

  test("诊断失败/异常静默降级, 仍只走固定范围并报错, 不尝试系统端口", async () => {
    const token = generateLanToken();
    const attempts: number[] = [];
    let error: unknown = null;
    try {
      await startLanServer(minimalRt, {
        token,
        host: "127.0.0.1",
        platform: "win32",
        listen: async (_server, port) => {
          attempts.push(port);
          throw port % 2 === 0 ? busyError("EADDRINUSE") : busyError("EACCES");
        },
        diagnosePortOccupancy: async () => {
          throw new Error("netstat unavailable");
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AppError);
    expect(attempts).toEqual(DEFAULT_RANGE);
    expect(attempts).not.toContain(0);
    const message = (error as Error).message;
    expect(message).toContain("48620–48639");
    expect(message).toContain("EACCES");
    expect(message).toContain("Windows 保留了这些端口");
    expect(message).not.toContain("系统分配");
  });

  test("非法端口/尝试次数被明确拒绝; 显式端口只在给定范围内试, 不回退 0", async () => {
    const token = generateLanToken();
    await expect(startLanServer(minimalRt, { token, port: 0 })).rejects.toThrow("端口参数无效");
    await expect(startLanServer(minimalRt, { token, port: -1 })).rejects.toThrow("端口参数无效");
    await expect(startLanServer(minimalRt, { token, port: 70000 })).rejects.toThrow("端口参数无效");
    await expect(startLanServer(minimalRt, { token, portAttempts: 0 })).rejects.toThrow("尝试次数无效");
    await expect(startLanServer(minimalRt, { token, portAttempts: -1 })).rejects.toThrow("尝试次数无效");

    const attempts: number[] = [];
    await expect(
      startLanServer(minimalRt, {
        token,
        host: "127.0.0.1",
        platform: "win32",
        port: 50100,
        portAttempts: 1,
        listen: async (_server, port) => {
          attempts.push(port);
          throw busyError("EADDRINUSE");
        },
        diagnosePortOccupancy: async () => [],
      }),
    ).rejects.toThrow(AppError);
    expect(attempts).toEqual([50100]);
    expect(attempts).not.toContain(0);
  });

  test("默认端口计划就是 48620–48639 顺序尝试, 不含范围外任何端口", async () => {
    const attempts: number[] = [];
    await expect(
      startLanServer(minimalRt, {
        token: generateLanToken(),
        host: "127.0.0.1",
        platform: "win32",
        listen: async (_server, port) => {
          attempts.push(port);
          throw busyError("EADDRINUSE");
        },
        diagnosePortOccupancy: async () => [],
      }),
    ).rejects.toThrow(AppError);
    expect(attempts).toEqual(DEFAULT_RANGE);
    expect(attempts[0]).toBe(48620);
    expect(attempts[attempts.length - 1]).toBe(48639);
  });
});

describe("LanServiceController 生命周期串行、持久化与清理 (ADR 0022)", () => {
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
    const closed: number[] = [];
    const events: string[] = [];
    let startCount = 0;
    const controller = new LanServiceController({
      runtime: rt,
      ...(hooks.save ? { save: hooks.save } : {}),
      startServer: async (_runtime, options) => {
        startCount += 1;
        expect("preferredPort" in options).toBe(false);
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
    return { controller, closed, events, getStartCount: () => startCount };
  }

  test("启动成功只保存 lanPlay 与 token, 不保存端口; 重复 start 复用, stop 保留关闭状态", async () => {
    const { controller, closed, getStartCount } = fakeController([48620, 48621]);
    let snap = await controller.start();
    expect(snap).toMatchObject({ running: true, port: 48620, error: null });
    expect(snap.urls[0]).toContain(":48620/");
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: true });
    expect("lanPort" in loadSettings(rt.paths)).toBe(false);
    expect("lanPort" in rt.settings).toBe(false);
    const raw = await readFile(settingsPath(rt.paths), "utf8");
    expect(raw).not.toContain("lanPort");
    expect(raw).toContain("lanToken");

    // 重复 start 复用现有服务, 不建第二个、不重新启动底层
    snap = await controller.start();
    expect(snap.port).toBe(48620);
    expect(getStartCount()).toBe(1);

    await controller.stop();
    expect(closed).toEqual([48620]);
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: false });
    expect("lanToken" in loadSettings(rt.paths)).toBe(true);

    // 再开启重新走固定范围启动, 不记忆上次端口
    snap = await controller.start();
    expect(getStartCount()).toBe(2);
    expect(snap.port).toBe(48621);
    expect("lanPort" in loadSettings(rt.paths)).toBe(false);
    await controller.stop();
  });

  test("启动失败保留错误且落成关闭, 不清 token", async () => {
    saveSettings(rt.paths, { lanPlay: true, lanToken: "tok-keep" });
    rt.settings = loadSettings(rt.paths);
    const controller = new LanServiceController({
      runtime: rt,
      startServer: async () => {
        throw new AppError("局域网播放端口 48620–48639 均不可用，无法启动 (EADDRINUSE)。", 3);
      },
    });
    const snap = await controller.start();
    expect(snap.running).toBe(false);
    expect(snap.error).toContain("48620–48639");
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: false, lanToken: "tok-keep" });
    expect("lanPort" in loadSettings(rt.paths)).toBe(false);
    // 错误不会因为下一次查询被静默抹掉
    expect(controller.snapshot().error).toContain("48620–48639");
  });

  test("启动期间关闭 / dispose 晚到启动: 都真正关闭 listener 并释放端口", async () => {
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
      serverOverrides: { port: CONTROLLER_PORT_A, portAttempts: 1, host: "127.0.0.1" },
      startServer: async (_runtime, options) => {
        const info = await startLanServer(rt, options);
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

    // 端口确实释放, 能在同一固定端口重新监听
    const probe = await startLanServer(rt, {
      token: generateLanToken(),
      port: listeningPort,
      portAttempts: 1,
      host: "127.0.0.1",
    });
    try {
      expect(probe.port).toBe(listeningPort);
    } finally {
      await probe.close();
    }

    // dispose 在启动中途触发: 晚到的 server 也必须立刻关闭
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
      serverOverrides: { port: CONTROLLER_PORT_B, portAttempts: 1, host: "127.0.0.1" },
      startServer: async (_runtime, options) => {
        const info = await startLanServer(rt, options);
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
      port: latePort,
      portAttempts: 1,
      host: "127.0.0.1",
    });
    try {
      expect(probeLate.port).toBe(latePort);
    } finally {
      await probeLate.close();
    }
    // dispose 之后不再启动
    const afterDispose = await lateController.start();
    expect(afterDispose.running).toBe(false);
  });

  test("dispose 当前已在运行的 server 立即可见 false 并关闭", async () => {
    const { controller, closed } = fakeController([CONTROLLER_PORT_C]);
    const snap = await controller.start();
    expect(snap.running).toBe(true);
    controller.dispose();
    expect(controller.snapshot().running).toBe(false);
    await controller.whenIdle();
    expect(closed).toEqual([CONTROLLER_PORT_C]);
    // 已关闭后 start 不会偷偷重启
    const again = await controller.start();
    expect(again.running).toBe(false);
  });

  test("快速 start/stop/start: 旧 server 先关再建新 server, 最终状态正确", async () => {
    const { controller, events } = fakeController([48620, 48621]);
    const p1 = controller.start();
    const p2 = controller.stop();
    const p3 = controller.start();
    const [s1, s2, s3] = await Promise.all([p1, p2, p3]);
    expect(s1.running).toBe(true);
    expect(s1.port).toBe(48620);
    expect(s2.running).toBe(false);
    expect(s3.running).toBe(true);
    expect(s3.port).toBe(48621);
    // 旧 server 在关掉后才启动第二个; 不会被晚到的旧启动覆盖
    expect(events).toEqual(["start:48620", "close:48620", "start:48621"]);
    expect(controller.snapshot().port).toBe(48621);
    expect(loadSettings(rt.paths)).toMatchObject({ lanPlay: true });
    expect("lanPort" in loadSettings(rt.paths)).toBe(false);

    // 同时重复 start 只触发一次底层启动
    let releases = 0;
    const another = fakeController([48622], {
      onStart: async () => {
        releases += 1;
        await new Promise((resolveTick) => setTimeout(resolveTick, 10));
      },
    });
    const [a, b] = await Promise.all([another.controller.start(), another.controller.start()]);
    expect(releases).toBe(1);
    expect(a.port).toBe(48622);
    expect(b.port).toBe(48622);
    await another.controller.stop();
    await controller.stop();
  });

  test("启动过程中其它配置并发写入不会被开关保存覆盖", async () => {
    const { controller } = fakeController([48620], {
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
    expect(saved.lanPlay).toBe(true);
    await controller.stop();
    const after = loadSettings(rt.paths);
    expect(after.proxy).toBe("http://127.0.0.1:7890");
    expect(after.translate).toBe(true);
    expect(after.lanPlay).toBe(false);
    const raw = await readFile(settingsPath(rt.paths), "utf8");
    expect(raw).not.toContain("lanPort");
  });
});
