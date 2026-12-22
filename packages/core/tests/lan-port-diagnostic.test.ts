import { describe, expect, test } from "bun:test";
import {
  SYSTEM_PIDS,
  buildLanPortOccupants,
  buildLanStartFailureMessage,
  buildOldKuraCleanupFailureMessage,
  classifyLanPortProcessName,
  collectProtectedPids,
  decideOldKuraCleanup,
  diagnoseWindowsLanPortOccupancy,
  parseLinuxProcStatParentPid,
  parseWindowsNetstatListeners,
  parseWindowsTasklistProcesses,
  resolveLanCleanupTimeouts,
  sanitizeProcessName,
  terminateLanProcess,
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
});

describe("旧 Kura 清理决策: 纯函数, 只认确认是 Kura 且不在保护名单", () => {
  const range = Array.from({ length: 20 }, (_, i) => 48620 + i);

  test("确认 Kura 选中; Electron/其它/未知/系统进程永不选中", () => {
    const decision = decideOldKuraCleanup({
      selfPid: 100,
      protectedPids: [50, 10],
      allowTerminate: true,
      occupants: [
        { pid: 4242, ports: [48620, 48621], processName: "Kura.exe", kind: "kura" },
        { pid: 4243, ports: [48622], processName: "kura.exe", kind: "kura" },
        { pid: 777, ports: [48623], processName: "electron.exe", kind: "electron" },
        { pid: 9999, ports: [48624], processName: "chrome.exe", kind: "other" },
        { pid: 321, ports: [48625], processName: null, kind: "unknown" },
        { pid: 4, ports: [48626], processName: "Kura.exe", kind: "kura" },
        { pid: 0, ports: [48627], processName: "Kura.exe", kind: "kura" },
      ],
    });
    expect(decision.targets).toEqual([
      { pid: 4242, processName: "Kura.exe", ports: [48620, 48621] },
      { pid: 4243, processName: "kura.exe", ports: [48622] },
    ]);
    expect(decision.refused).toEqual([
      { pid: 4, processName: "Kura.exe", ports: [48626], reason: "system-pid" },
      { pid: 0, processName: "Kura.exe", ports: [48627], reason: "system-pid" },
    ]);
    expect(decision.ignored.map((o) => o.pid)).toEqual([777, 9999, 321]);
    expect(SYSTEM_PIDS).toEqual([0, 4]);
    expect(range[0]).toBe(48620);
  });

  test("当前进程/父祖先 PID 一律拒绝, 不结束", () => {
    const decision = decideOldKuraCleanup({
      selfPid: 4242,
      protectedPids: [4100, 4000],
      allowTerminate: true,
      occupants: [
        { pid: 4242, ports: [48620], processName: "Kura.exe", kind: "kura" },
        { pid: 4100, ports: [48621], processName: "Kura.exe", kind: "kura" },
        { pid: 4000, ports: [48622], processName: "Kura.exe", kind: "kura" },
        { pid: 5555, ports: [48623], processName: "Kura.exe", kind: "kura" },
      ],
    });
    expect(decision.targets).toEqual([{ pid: 5555, processName: "Kura.exe", ports: [48623] }]);
    expect(decision.refused).toEqual([
      { pid: 4242, processName: "Kura.exe", ports: [48620], reason: "protected-pid" },
      { pid: 4100, processName: "Kura.exe", ports: [48621], reason: "protected-pid" },
      { pid: 4000, processName: "Kura.exe", ports: [48622], reason: "protected-pid" },
    ]);
  });

  test("调试/仅诊断模式 (allowTerminate=false) 全部拒绝并标明原因", () => {
    const decision = decideOldKuraCleanup({
      selfPid: 100,
      allowTerminate: false,
      occupants: [{ pid: 4242, ports: [48620], processName: "Kura.exe", kind: "kura" }],
    });
    expect(decision.targets).toEqual([]);
    expect(decision.refused).toEqual([
      { pid: 4242, processName: "Kura.exe", ports: [48620], reason: "termination-disabled" },
    ]);
  });

  test("进程名属于 Kura 但 kind 不是 kura 时不冒险当 Kura 杀", () => {
    const decision = decideOldKuraCleanup({
      selfPid: 100,
      allowTerminate: true,
      occupants: [{ pid: 4242, ports: [48620], processName: "Kura.exe", kind: "other" }],
    });
    expect(decision.targets).toEqual([]);
    expect(decision.ignored).toHaveLength(1);
  });
});

describe("失败文案: 清晰诊断且不泄漏路径/token", () => {
  test("清理失败: 调试模式/保护 PID/无权限各有明确原因", () => {
    const target = { pid: 4242, processName: "Kura.exe", ports: [48620, 48621] };
    const debug = buildOldKuraCleanupFailureMessage({ targets: [target], reason: "termination-disabled" });
    expect(debug).toContain("Kura.exe (PID 4242，占用端口 48620–48621)");
    expect(debug).toContain("调试/仅诊断模式");
    expect(debug).toContain("未自动结束");

    const protectedMsg = buildOldKuraCleanupFailureMessage({ targets: [target], reason: "protected-pid" });
    expect(protectedMsg).toContain("当前进程/父祖先进程/系统进程");
    expect(protectedMsg).toContain("Kura 不会结束它");

    const denied = buildOldKuraCleanupFailureMessage({
      targets: [target],
      reason: "terminate-failed",
      detail: "permission",
    });
    expect(denied).toContain("自动结束失败");
    expect(denied).toContain("权限不足");
    expect(denied).toContain("管理员身份");
  });

  test("固定范围全部失败: 列出 Kura/Electron/其它/未知占用者与 Windows 保留端口提示", () => {
    const message = buildLanStartFailureMessage({
      rangeStart: 48620,
      rangeEnd: 48639,
      lastCode: "EADDRINUSE",
      platform: "win32",
      cleanupAttempted: true,
      occupants: [
        { pid: 4242, ports: [48620, 48621], processName: "Kura.exe", kind: "kura" },
        { pid: 777, ports: [48622], processName: "electron.exe", kind: "electron" },
        { pid: 9999, ports: [48623], processName: "chrome.exe", kind: "other" },
        { pid: 321, ports: [48624], processName: null, kind: "unknown" },
      ],
    });
    expect(message).toContain("局域网播放端口 48620–48639 均不可用，无法启动 (EADDRINUSE)");
    expect(message).toContain("已尝试结束旧 Kura 后仍检测到 Kura 进程占用");
    expect(message).toContain("Kura.exe (PID 4242，占用端口 48620–48621)");
    expect(message).toContain("electron.exe (PID 777，占用端口 48622)");
    expect(message).toContain("不会自动结束 Electron 进程");
    expect(message).toContain("chrome.exe (PID 9999，占用端口 48623)");
    expect(message).toContain("不会自动结束无关进程");
    expect(message).toContain("无法确认占用进程身份");
    expect(message).toContain("netsh interface ipv4 show excludedportrange protocol=tcp");
    expect(message).not.toContain("系统分配端口");
    expect(message).not.toContain("token=");
    expect(message).not.toContain("/home/");
    expect(message).not.toContain("C:\\\\");
  });

  test("没有识别到监听者时提示 Windows 保留端口/netsh 与退出旧进程", () => {
    const message = buildLanStartFailureMessage({
      rangeStart: 48620,
      rangeEnd: 48639,
      lastCode: "EACCES",
      platform: "win32",
      occupants: [],
    });
    expect(message).toContain("48620–48639");
    expect(message).toContain("EACCES");
    expect(message).toContain("Windows 保留了这些端口");
    expect(message).toContain("netsh interface ipv4 show excludedportrange protocol=tcp");
    expect(message).toContain("完全退出所有 Kura 进程后重试");
    expect(message).not.toContain("系统分配");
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

describe("保护 PID 收集: 当前/父/祖先/系统 PID", () => {
  test("/proc/<pid>/stat 解析支持带空格/括号的进程名", () => {
    expect(parseLinuxProcStatParentPid("4242 (Kura) S 4100 1 1 0 -1")).toBe(4100);
    expect(parseLinuxProcStatParentPid("42 (weird (name)) R 7 1 1")).toBe(7);
    expect(parseLinuxProcStatParentPid("garbage")).toBeNull();
  });

  test("沿父链收集 (有界, 遇环停止), 始终包含 self/ppid/系统 PID", async () => {
    const chain: Record<number, number | null> = { 500: 400, 400: 300, 300: 1, 1: null };
    const looked: number[] = [];
    const pids = await collectProtectedPids({
      selfPid: 500,
      parentPid: 400,
      platform: "linux",
      readParentPid: (pid) => {
        looked.push(pid);
        return chain[pid] ?? null;
      },
      maxDepth: 8,
    });
    expect(pids).toContain(500);
    expect(pids).toContain(400);
    expect(pids).toContain(300);
    expect(pids).toContain(1);
    expect(pids).toContain(0);
    expect(pids).toContain(4);
    expect(looked).toEqual([400, 300, 1]);

    const cycle = await collectProtectedPids({
      selfPid: 10,
      parentPid: 20,
      platform: "linux",
      readParentPid: (pid) => (pid === 20 ? 21 : pid === 21 ? 20 : null),
      maxDepth: 16,
    });
    expect(cycle.filter((pid) => pid === 20)).toHaveLength(1);
    expect(cycle.filter((pid) => pid === 21)).toHaveLength(1);
  });
});

describe("旧 Kura 结束执行器: 先优雅后强制, 全程有界", () => {
  test("优雅退出成功: 只调 taskkill /PID, 不立即 /F", async () => {
    let alive = true;
    const calls: string[][] = [];
    const result = await terminateLanProcess(4242, {
      platform: "win32",
      exec: async (file, args) => {
        expect(file).toBe("taskkill");
        calls.push([...args]);
        alive = false;
        return "";
      },
      isAlive: () => alive,
      sleep: async () => {},
      gracefulTimeoutMs: 50,
      forceTimeoutMs: 50,
      pollIntervalMs: 5,
    });
    expect(result).toEqual({ pid: 4242, ok: true, method: "graceful" });
    expect(calls).toEqual([["/PID", "4242"]]);
  });

  test("优雅等待超时后强制结束: 调 taskkill /PID /T /F 并确认进程消失", async () => {
    let alive = true;
    const calls: string[][] = [];
    const result = await terminateLanProcess(4242, {
      platform: "win32",
      exec: async (_file, args) => {
        calls.push([...args]);
        if (args.includes("/F")) alive = false;
        return "";
      },
      isAlive: () => alive,
      sleep: async () => {},
      gracefulTimeoutMs: 10,
      forceTimeoutMs: 50,
      pollIntervalMs: 2,
    });
    expect(result).toEqual({ pid: 4242, ok: true, method: "forced" });
    expect(calls).toEqual([
      ["/PID", "4242"],
      ["/PID", "4242", "/T", "/F"],
    ]);
  });

  test("进程已不存在: 不执行任何命令", async () => {
    let called = 0;
    const result = await terminateLanProcess(4242, {
      platform: "win32",
      exec: async () => {
        called += 1;
        return "";
      },
      isAlive: () => false,
    });
    expect(result).toEqual({ pid: 4242, ok: true, method: "not-running" });
    expect(called).toBe(0);
  });

  test("无权限/进程受保护: 不抛错, 返回 permission 且总时长有界", async () => {
    const started = Date.now();
    const result = await terminateLanProcess(4242, {
      platform: "win32",
      exec: async () => {
        throw new Error("ERROR: Access is denied.");
      },
      isAlive: () => true,
      sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
      gracefulTimeoutMs: 10,
      forceTimeoutMs: 10,
      pollIntervalMs: 2,
      commandTimeoutMs: 100,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("permission");
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("超时参数被钳制在合理范围", () => {
    const timeouts = resolveLanCleanupTimeouts({
      diagnoseTimeoutMs: 999999,
      commandTimeoutMs: 1,
      gracefulTimeoutMs: -5,
      forceTimeoutMs: 999999,
      pollIntervalMs: 0,
    });
    expect(timeouts).toEqual({
      diagnoseTimeoutMs: 2000,
      commandTimeoutMs: 100,
      gracefulTimeoutMs: 0,
      forceTimeoutMs: 3000,
      pollIntervalMs: 10,
    });
  });
});
