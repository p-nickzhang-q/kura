import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const main = readFileSync(join(root, "apps/desktop/electron/main.ts"), "utf8");
const preload = readFileSync(join(root, "apps/desktop/electron/preload.cjs"), "utf8");
const env = readFileSync(join(root, "apps/desktop/src/env.d.ts"), "utf8");
const app = readFileSync(join(root, "apps/desktop/src/App.vue"), "utf8");
const config = readFileSync(join(root, "packages/core/src/config.ts"), "utf8");
const lan = readFileSync(join(root, "packages/core/src/lan.ts"), "utf8");
const lanService = readFileSync(join(root, "packages/core/src/lan-service.ts"), "utf8");
const diagnostic = readFileSync(join(root, "packages/core/src/lan-port-diagnostic.ts"), "utf8");

describe("桌面手机播放: 固定端口范围/旧 Kura 清理/串行生命周期 (ADR 0022)", () => {
  test("不再有 lanPort 持久化字段: 配置/IPC 类型/主进程/渲染层一致移除", () => {
    expect(config).not.toContain("lanPort");
    expect(env).not.toContain("lanPort");
    expect(main).not.toContain("lanPort");
    expect(app).not.toContain("lanPort");
    expect(preload).not.toContain("lanPort");
    expect(lanService).not.toContain("lanPort");
  });

  test("不再有系统随机端口回退 (preferredPort/fallbackToEphemeral/port=0)", () => {
    for (const source of [lan, lanService, config, diagnostic]) {
      expect(source).not.toContain("preferredPort");
      expect(source).not.toContain("fallbackToEphemeral");
      expect(source).not.toContain("normalizeLanPort");
      expect(source).not.toContain("系统分配端口");
    }
    // 固定范围常量仍在, 默认从 48620 起逐个试
    expect(lan).toContain("DEFAULT_LAN_PORT = 48620");
    expect(lan).toContain("LAN_PORT_ATTEMPTS = 20");
    expect(lan).toContain("decideOldKuraCleanup(");
    expect(lan).toContain("terminateOldKura");
  });

  test("主进程走 LanServiceController 串行启停, 退出/关窗 dispose, 不再手写 lanServer/lanError", () => {
    expect(main).toContain("createLanServiceController(");
    expect(main).toContain("lanService?.dispose()");
    expect(main).not.toContain("let lanServer:");
    expect(main).not.toContain("let lanError:");
    // 调试/未打包模式与 KURA_LAN_NO_KILL=1 只诊断不杀进程
    expect(main).toContain("allowTerminateOldKura: app.isPackaged && process.env.KURA_LAN_NO_KILL !== \"1\"");
    // 启动/关闭 IPC 仍然成对, preload 未漏通道
    expect(preload).toContain('lanPlayStart: () => ipcRenderer.invoke("lanplay:start")');
    expect(preload).toContain('lanPlayStop: () => ipcRenderer.invoke("lanplay:stop")');
    expect(main).toContain('handle("lanplay:start"');
    expect(main).toContain('handle("lanplay:stop"');
    expect(lanService).toContain("private enqueue<T>");
    expect(lanService).toContain("dispose()");
  });

  test("单实例锁仍在启动服务之前生效, 且退出路径都清理 runtime/server", () => {
    const lock = main.indexOf("app.requestSingleInstanceLock()");
    const whenReady = main.indexOf("app.whenReady()");
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(whenReady);
    // 关窗/退出都先 dispose LAN 服务再关 runtime
    const windowClosed = main.slice(main.indexOf('app.on("window-all-closed"'), main.indexOf('app.on("before-quit"'));
    const beforeQuit = main.slice(main.indexOf('app.on("before-quit"'));
    expect(windowClosed).toContain("stopLanServiceSync()");
    expect(windowClosed).toContain("runtime?.close()");
    expect(beforeQuit).toContain("stopLanServiceSync()");
    expect(beforeQuit).toContain("runtime?.close()");
  });

  test("设置页显示固定范围说明/实际端口, 启动失败显式同步复选框并显示错误", () => {
    expect(app).toContain("已监听端口 {{ lanPlay.port }}");
    expect(app).toContain("48620–48639");
    expect(app).toContain("不会结束无关程序");
    expect(app).toContain(':checked="lanPlay?.running === true"');
    expect(app).toContain("input.checked = next.running === true");
    expect(app).toContain('启动失败：{{ lanPlay.error }}');
    expect(app).toContain("手机播放启动失败:");
  });
});
