import { describe, expect, test } from "bun:test";
import {
  buildLanPortOccupants,
  buildLanStartFailureMessage,
  classifyLanPortProcessName,
  diagnoseWindowsLanPortOccupancy,
  parseWindowsNetstatListeners,
  parseWindowsTasklistProcesses,
  sanitizeProcessName,
} from "../src/lan-port-diagnostic";

const NETSTAT_SAMPLE = `
活动连接

  协议  本地地址          外部地址        状态           PID
  TCP    0.0.0.0:48620      0.0.0.0:0       LISTENING       4242
  TCP    127.0.0.1:48620    127.0.0.1:55555 ESTABLISHED     4242
  TCP    0.0.0.0:48621      0.0.0.0:0       LISTENING       4242
  TCP    [::]:48622         [::]:0          LISTENING       9999
  TCP    192.168.1.5:445    0.0.0.0:0       LISTENING       4
  UDP    0.0.0.0:48623      *:*                             1234
  TCP    0.0.0.0:48624      0.0.0.0:0       ESTABLISHED     777
`;

const TASKLIST_SAMPLE = `
"Kura.exe","4242","Console","1","120,000 K"
"chrome.exe","9999","Console","1","50,000 K"
"electron.exe","777","Console","1","80,000 K"
INFO: No tasks are running which match the specified criteria.
`;

describe("Windows 端口占用诊断: 纯解析与分类", () => {
  test("netstat 只收 LISTENING 的 TCP 行, 支持 IPv4/IPv6 且忽略 Established/UDP/无效行", () => {
    expect(parseWindowsNetstatListeners(NETSTAT_SAMPLE)).toEqual([
      { port: 48620, pid: 4242, localAddress: "0.0.0.0:48620", state: "LISTENING" },
      { port: 48621, pid: 4242, localAddress: "0.0.0.0:48621", state: "LISTENING" },
      { port: 48622, pid: 9999, localAddress: "[::]:48622", state: "LISTENING" },
      { port: 445, pid: 4, localAddress: "192.168.1.5:445", state: "LISTENING" },
    ]);
    expect(parseWindowsNetstatListeners("")).toEqual([]);
    expect(parseWindowsNetstatListeners("garbage\nTCP bad 0.0.0.0:0 LISTENING x")).toEqual([]);
  });

  test("tasklist CSV 解析进程名/PID, 忽略 INFO 行", () => {
    const map = parseWindowsTasklistProcesses(TASKLIST_SAMPLE);
    expect(map.get(4242)).toBe("Kura.exe");
    expect(map.get(9999)).toBe("chrome.exe");
    expect(map.get(777)).toBe("electron.exe");
    expect(map.size).toBe(3);
  });

  test("只按进程名保守分类, 不把未知程序当作 Kura", () => {
    expect(classifyLanPortProcessName("Kura.exe")).toBe("kura");
    expect(classifyLanPortProcessName("kura")).toBe("kura");
    expect(classifyLanPortProcessName("Kura Desktop.exe")).toBe("kura");
    expect(classifyLanPortProcessName("electron.exe")).toBe("electron");
    expect(classifyLanPortProcessName("Electron")).toBe("electron");
    expect(classifyLanPortProcessName("chrome.exe")).toBe("other");
    expect(classifyLanPortProcessName("kurage.exe")).toBe("other");
    expect(classifyLanPortProcessName(null)).toBe("unknown");
    expect(classifyLanPortProcessName("  ")).toBe("unknown");
    expect(sanitizeProcessName("C:\\\\Program Files\\\\Kura\\\\Kura.exe")).toBe("Kura.exe");
  });

  test("按 PID 合并端口并只保留目标范围", () => {
    const ports = Array.from({ length: 20 }, (_, i) => 48620 + i);
    const listeners = parseWindowsNetstatListeners(NETSTAT_SAMPLE);
    const occupants = buildLanPortOccupants({
      listeners,
      ports,
      processNames: parseWindowsTasklistProcesses(TASKLIST_SAMPLE),
    });
    expect(occupants).toEqual([
      { pid: 4242, ports: [48620, 48621], processName: "Kura.exe", kind: "kura" },
      { pid: 9999, ports: [48622], processName: "chrome.exe", kind: "other" },
    ]);
  });

  test("失败文案: 有 Kura/Electron 占用时给 PID/端口与退出建议, 不泄漏路径/token", () => {
    const message = buildLanStartFailureMessage({
      preferredPort: 51234,
      rangeStart: 48620,
      rangeEnd: 48639,
      systemPortTried: true,
      lastCode: "EADDRINUSE",
      occupants: [
        { pid: 4242, ports: [48620, 48621, 48622], processName: "Kura.exe", kind: "kura" },
        { pid: 777, ports: [48623], processName: "electron.exe", kind: "electron" },
      ],
    });
    expect(message).toContain("优先端口 51234");
    expect(message).toContain("端口范围 48620–48639");
    expect(message).toContain("系统分配端口");
    expect(message).toContain("EADDRINUSE");
    expect(message).toContain("Kura.exe (PID 4242，占用端口 48620–48622)");
    expect(message).toContain("electron.exe (PID 777，占用端口 48623)");
    expect(message).toContain("完全退出所有 Kura 进程");
    expect(message).toContain("结束上述 PID");
    expect(message).toContain("重启电脑");
    expect(message).not.toContain("token=");
    expect(message).not.toContain("/home/");
    expect(message).not.toContain("C:\\\\");
  });

  test("失败文案: 其他/无法识别占用者不冒充 Kura, 只提示可能原因与操作", () => {
    const message = buildLanStartFailureMessage({
      rangeStart: 48620,
      rangeEnd: 48639,
      systemPortTried: true,
      lastCode: "EACCES",
      occupants: [
        { pid: 9999, ports: [48620], processName: "chrome.exe", kind: "other" },
        { pid: 321, ports: [48625], processName: null, kind: "unknown" },
      ],
    });
    expect(message).toContain("chrome.exe (PID 9999，占用端口 48620)");
    expect(message).toContain("无法识别的进程 (PID 321，占用端口 48625)");
    expect(message).toContain("Kura 不会自动结束无关进程");
    expect(message).toContain("另一个 Kura 进程仍在运行并占用这些端口");
    expect(message).toContain("端口被系统保留");
    expect(message).toContain("完全退出所有 Kura 进程后重试");
    expect(message).toContain("重启电脑");
    expect(message).not.toContain("检测到可能占用端口的相关进程");
  });
});

describe("Windows 端口占用诊断: 有界、可失败、只在 Windows 跑", () => {
  test("非 win32 不执行任何命令", async () => {
    let called = 0;
    const result = await diagnoseWindowsLanPortOccupancy({
      ports: [48620, 48621],
      platform: "linux",
      exec: async () => {
        called += 1;
        return "";
      },
    });
    expect(result).toBeNull();
    expect(called).toBe(0);
  });

  test("win32 注入命令输出: 解析并合并, 命令带超时且只读", async () => {
    const calls: { file: string; args: readonly string[]; timeoutMs: number }[] = [];
    const result = await diagnoseWindowsLanPortOccupancy({
      ports: [48620, 48621, 48622],
      platform: "win32",
      timeoutMs: 123,
      exec: async (file, args, timeoutMs) => {
        calls.push({ file, args, timeoutMs });
        if (file === "netstat") return NETSTAT_SAMPLE;
        if (file === "tasklist") return TASKLIST_SAMPLE;
        throw new Error("unexpected command");
      },
    });
    expect(calls.map((call) => call.file)).toEqual(["netstat", "tasklist"]);
    expect(calls.every((call) => call.timeoutMs === 123)).toBe(true);
    expect(result).toEqual([
      { pid: 4242, ports: [48620, 48621], processName: "Kura.exe", kind: "kura" },
      { pid: 9999, ports: [48622], processName: "chrome.exe", kind: "other" },
    ]);
  });

  test("命令失败/超时/取不到进程名都静默降级, 不抛错", async () => {
    expect(
      await diagnoseWindowsLanPortOccupancy({
        ports: [48620],
        platform: "win32",
        exec: async () => {
          throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        },
      }),
    ).toBeNull();

    let tasklistCalled = false;
    expect(
      await diagnoseWindowsLanPortOccupancy({
        ports: [48620],
        platform: "win32",
        exec: async (file) => {
          if (file === "tasklist") {
            tasklistCalled = true;
            throw new Error("tasklist failed");
          }
          return "  TCP    0.0.0.0:48620    0.0.0.0:0    LISTENING    4242";
        },
      }),
    ).toEqual([{ pid: 4242, ports: [48620], processName: null, kind: "unknown" }]);
    expect(tasklistCalled).toBe(true);

    // 没有任何目标端口监听时不需要再查 tasklist
    let second = false;
    expect(
      await diagnoseWindowsLanPortOccupancy({
        ports: [48620],
        platform: "win32",
        exec: async (file) => {
          if (file === "tasklist") second = true;
          return "  TCP    0.0.0.0:445    0.0.0.0:0    LISTENING    4";
        },
      }),
    ).toEqual([]);
    expect(second).toBe(false);
  });

  test("超时预算被钳制在合理上限内", async () => {
    const seen: number[] = [];
    await diagnoseWindowsLanPortOccupancy({
      ports: [48620],
      platform: "win32",
      timeoutMs: 999999,
      exec: async (_file, _args, timeoutMs) => {
        seen.push(timeoutMs);
        return "";
      },
    });
    expect(seen).toEqual([2000]);
  });
});
