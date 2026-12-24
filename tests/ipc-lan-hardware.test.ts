import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const main = readFileSync(join(root, "apps/desktop/electron/main.ts"), "utf8");
const preload = readFileSync(join(root, "apps/desktop/electron/preload.cjs"), "utf8");
const env = readFileSync(join(root, "apps/desktop/src/env.d.ts"), "utf8");
const app = readFileSync(join(root, "apps/desktop/src/App.vue"), "utf8");
const config = readFileSync(join(root, "packages/core/src/config.ts"), "utf8");

describe("桌面手机播放: 可选硬件转码偏好 IPC 同步", () => {
  test("main / preload / env 类型都声明了 lanplay:set-hardware", () => {
    expect(main).toContain('handle("lanplay:set-hardware"');
    expect(preload).toContain('lanPlaySetHardware: (enabled) => ipcRenderer.invoke("lanplay:set-hardware", enabled)');
    expect(env).toContain("lanPlaySetHardware(enabled: boolean): Promise<KuraLanPlayStatus>");
    expect(env).toContain("hardwareTranscode: boolean;");
    expect(env).toContain("lanHardwareTranscode: boolean;");
  });

  test("默认保持软件编码, LAN 状态只读回传偏好", () => {
    expect(config).toContain("lanHardwareTranscode: false");
    expect(config).toContain("lanHardwareTranscode: raw.lanHardwareTranscode === true");
    expect(main).toContain("hardwareTranscode: settings.lanHardwareTranscode === true");
    expect(main).toContain("saveSettings(rt.paths, { lanHardwareTranscode: enabled === true })");
    expect(main).toContain("resetLanHardwareEncoderCache()");
    expect(app).toContain("@change=\"toggleLanHardware\"");
    expect(app).toContain("可选硬件转码（默认关闭，自动探测 NVENC / QSV / AMF）");
  });

  test("LAN HTTP 路由没有修改硬件偏好的写入口", () => {
    const lan = readFileSync(join(root, "packages/core/src/lan.ts"), "utf8");
    const routeStart = lan.indexOf("export function classifyLanRoute");
    // 只取路由分类器这一个函数 (清单/播放 service 已抽到 core/api, 这里只守 lan.ts 的路由表)
    const routeEnd = lan.indexOf('return { name: "not-found" };', routeStart);
    expect(routeEnd).toBeGreaterThan(routeStart);
    const routes = lan.slice(routeStart, routeEnd);
    expect(routes).toContain('"/api/capabilities"');
    expect(routes).toContain('"/api/playback-info"');
    expect(routes).not.toContain("hardware");
    expect(routes).not.toContain("settings");
    // 唯一 POST 路由仍是 /playback (进度), 没有设置写入口
    expect(lan).toContain('if (url.pathname === "/playback")');
    expect(lan).not.toContain("lanHardwareTranscode:");
  });
});
