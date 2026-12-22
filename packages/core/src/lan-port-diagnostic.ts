import { execFile } from "node:child_process";

/**
 * Windows 局域网播放端口冲突诊断 (ADR 0022)。
 *
 * 只在固定端口全部绑不上、最终又启动失败时使用; 目的只是把"可能被旧 Kura 占着"
 * 变成有依据的提示, 不修改系统、不结束任何进程。所有解析/分类都是纯函数,
 * 真实执行只在 win32 且命令短超时 + 失败静默降级, 不阻塞启动或系统分配端口回退。
 */

export type LanPortProcessKind = "kura" | "electron" | "other" | "unknown";

export interface WindowsPortListener {
  port: number;
  pid: number;
  localAddress: string;
  state: string;
}

export interface LanPortOccupant {
  pid: number;
  ports: number[];
  processName: string | null;
  kind: LanPortProcessKind;
}

function parseEndpointPort(localAddress: string): number | null {
  const trimmed = localAddress.trim();
  const colon = trimmed.lastIndexOf(":");
  if (colon < 0) return null;
  const portText = trimmed.slice(colon + 1);
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/**
 * 解析 `netstat -ano` 的 TCP 监听行。
 *
 * 只收 LISTENING 且 PID 为正整数的行; Established/TimeWait 的本地端口不算"占用监听"。
 * 不依赖表头语言 —— 表头在中文 Windows 上会被本地化, 只认行内固定列。
 */
export function parseWindowsNetstatListeners(output: string): WindowsPortListener[] {
  const listeners: WindowsPortListener[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 5) continue;
    if (cols[0]?.toUpperCase() !== "TCP") continue;
    const localAddress = cols[1] ?? "";
    const state = cols[3] ?? "";
    const pid = Number(cols[cols.length - 1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!/LISTEN/i.test(state) && state !== "侦听") continue;
    const port = parseEndpointPort(localAddress);
    if (port === null) continue;
    listeners.push({ port, pid, localAddress, state });
  }
  return listeners;
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (ch === "," && !quoted) {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

/** 解析 `tasklist /FO CSV /NH` 的 `"name","pid",...` 输出。 */
export function parseWindowsTasklistProcesses(output: string): Map<number, string> {
  const processes = new Map<number, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cells = parseCsvLine(line);
    if (cells.length < 2) continue;
    const name = cells[0]?.trim() ?? "";
    const pidText = cells[1]?.trim() ?? "";
    if (!name || !/^\d+$/.test(pidText)) continue;
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    processes.set(pid, sanitizeProcessName(name) ?? "");
  }
  return processes;
}

/** 进程名只保留文件名本身并压掉控制字符, 避免把路径/异常输出带进界面。 */
export function sanitizeProcessName(name: string | null | undefined): string | null {
  if (!name) return null;
  const base = String(name)
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f"]/g, "")
    .trim();
  if (!base) return null;
  return base.slice(0, 80);
}

/**
 * 分类占用者是不是 Kura / Electron。
 *
 * 只根据进程名保守判断: 未知/其他程序一律返回 other/unknown, 绝不臆测成 Kura,
 * 也绝不据此自动结束进程。
 */
export function classifyLanPortProcessName(name: string | null | undefined): LanPortProcessKind {
  const clean = sanitizeProcessName(name);
  if (!clean) return "unknown";
  const base = clean.toLowerCase().replace(/\.exe$/i, "");
  if (base === "kura" || base.startsWith("kura-") || base.startsWith("kura_") || base.startsWith("kura ")) {
    return "kura";
  }
  if (base === "electron" || base.startsWith("electron-") || base.startsWith("electron_") || base.startsWith("electron ")) {
    return "electron";
  }
  return "other";
}

/** 把监听行按 PID 合并成占用者, 只保留目标端口。 */
export function buildLanPortOccupants(input: {
  listeners: readonly WindowsPortListener[];
  ports: readonly number[];
  processNames?: ReadonlyMap<number, string> | Record<number, string>;
}): LanPortOccupant[] {
  const wanted = new Set(input.ports);
  const portsByPid = new Map<number, Set<number>>();
  for (const listener of input.listeners) {
    if (!wanted.has(listener.port)) continue;
    let set = portsByPid.get(listener.pid);
    if (!set) {
      set = new Set();
      portsByPid.set(listener.pid, set);
    }
    set.add(listener.port);
  }
  const nameOf = (pid: number): string | null => {
    const names = input.processNames;
    if (!names) return null;
    if (names instanceof Map) return sanitizeProcessName(names.get(pid));
    const record = names as Record<number, string>;
    return sanitizeProcessName(record[pid]);
  };
  const occupants: LanPortOccupant[] = [];
  for (const [pid, ports] of portsByPid) {
    const processName = nameOf(pid);
    occupants.push({
      pid,
      ports: [...ports].sort((a, b) => a - b),
      processName,
      kind: classifyLanPortProcessName(processName),
    });
  }
  occupants.sort((a, b) => (a.ports[0] ?? 0) - (b.ports[0] ?? 0) || a.pid - b.pid);
  return occupants;
}

function formatPorts(ports: readonly number[]): string {
  if (ports.length === 0) return "";
  const ranges: string[] = [];
  let start = ports[0]!;
  let prev = start;
  for (let i = 1; i < ports.length; i++) {
    const port = ports[i]!;
    if (port === prev + 1) {
      prev = port;
      continue;
    }
    ranges.push(start === prev ? String(start) : `${start}–${prev}`);
    start = port;
    prev = port;
  }
  ranges.push(start === prev ? String(start) : `${start}–${prev}`);
  return ranges.join("、");
}

export interface LanStartFailureInput {
  preferredPort?: number | null;
  rangeStart: number;
  rangeEnd: number;
  systemPortTried: boolean;
  lastCode?: string | null;
  occupants?: readonly LanPortOccupant[];
}

/**
 * 启动彻底失败时的用户文案。
 *
 * 不包含配置路径、token 或原始异常堆栈; 进程名/PID 只来自有界诊断且明确区分
 * "可能相关的 Kura/Electron" 与"其他/无法识别占用者"。
 */
export function buildLanStartFailureMessage(input: LanStartFailureInput): string {
  const parts: string[] = [];
  const attempts: string[] = [];
  if (input.preferredPort && input.preferredPort > 0) attempts.push(`优先端口 ${input.preferredPort}`);
  if (input.rangeEnd >= input.rangeStart) attempts.push(`端口范围 ${input.rangeStart}–${input.rangeEnd}`);
  if (input.systemPortTried) attempts.push("系统分配端口");
  const suffix = input.lastCode ? ` (${input.lastCode})` : "";
  parts.push(`局域网播放端口已尝试${attempts.join("、") || "可用端口"}，均未能监听${suffix}。`);

  const occupants = input.occupants ?? [];
  const related = occupants.filter((o) => o.kind === "kura" || o.kind === "electron");
  if (related.length > 0) {
    const desc = related
      .map((o) => {
        const name = o.processName ?? (o.kind === "electron" ? "electron" : "Kura");
        return `${name} (PID ${o.pid}，占用端口 ${formatPorts(o.ports)})`;
      })
      .join("；");
    parts.push(`检测到可能占用端口的相关进程：${desc}。`);
    parts.push("请先完全退出所有 Kura 进程（包括系统托盘/后台未退出的旧实例）后重试；确认无用后也可以结束上述 PID。");
    parts.push("若仍无法启动，请重启电脑。");
  } else {
    const others = occupants.filter((o) => o.kind === "other" || o.kind === "unknown");
    if (others.length > 0) {
      const desc = others
        .map((o) => `${o.processName ?? "无法识别的进程"} (PID ${o.pid}，占用端口 ${formatPorts(o.ports)})`)
        .join("；");
      parts.push(`这些端口目前由其他程序占用：${desc}。Kura 不会自动结束无关进程，请关闭对应程序后重试。`);
    }
    parts.push("可能原因：另一个 Kura 进程仍在运行并占用这些端口，或端口被系统保留。");
    parts.push("建议：完全退出所有 Kura 进程后重试，或重启电脑。");
  }
  return parts.join("");
}

export type ExecFileText = (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;

function defaultExecFileText(file: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) rejectRun(err);
        else resolveRun(String(stdout ?? ""));
      },
    );
  });
}

export interface LanPortDiagnosticOptions {
  ports: readonly number[];
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** 测试注入; 默认 node execFile。 */
  exec?: ExecFileText;
}

/**
 * 有界的 Windows 端口占用诊断。
 *
 * - 非 win32 直接返回 null, 不执行任何命令;
 * - 每个命令最多 timeoutMs (总时长有界), 超时/失败/解析不到都静默返回 null 或 [];
 * - 只读 netstat/tasklist, 绝不结束进程、不修改端口。
 */
export async function diagnoseWindowsLanPortOccupancy(
  options: LanPortDiagnosticOptions,
): Promise<LanPortOccupant[] | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return null;
  const exec = options.exec ?? defaultExecFileText;
  const timeoutMs = Math.max(50, Math.min(Math.floor(options.timeoutMs ?? 800), 2000));
  let netstatOutput: string;
  try {
    netstatOutput = await exec("netstat", ["-ano"], timeoutMs);
  } catch {
    return null;
  }
  const wanted = new Set(options.ports);
  const listeners = parseWindowsNetstatListeners(netstatOutput).filter((listener) => wanted.has(listener.port));
  if (listeners.length === 0) return [];
  let processNames: Map<number, string> | undefined;
  try {
    const tasklistOutput = await exec("tasklist", ["/FO", "CSV", "/NH"], timeoutMs);
    processNames = parseWindowsTasklistProcesses(tasklistOutput);
  } catch {
    // 取进程名失败只降级为 PID, 不影响主流程。
  }
  return buildLanPortOccupants({ listeners, ports: options.ports, processNames });
}
