import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * 局域网播放固定端口的占用诊断与旧 Kura 清理 (ADR 0022)。
 *
 * 只在固定范围 (默认 48620–48639) 出现 EADDRINUSE/EACCES 时使用:
 * - 识别占用 PID + 镜像名是只读、有界、可失败的 (Windows 用 netstat/tasklist);
 * - 只有纯决策函数确认进程名属于 Kura, 且不是当前进程/父祖先进程/系统 PID 时,
 *   才交给可注入执行器先优雅后强制结束;
 * - 非 Kura、无法确认身份、系统保留端口一律不结束进程, 只给清晰诊断。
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
 * 只根据进程名保守判断: 未知/其他程序一律返回 other/unknown, 绝不臆测成 Kura。
 * 自动结束只允许 kind === "kura" (Electron 也不杀)。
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

function describeTarget(target: { pid: number; processName?: string | null; ports: readonly number[] }): string {
  const name = target.processName || "无法识别的进程";
  return `${name} (PID ${target.pid}，占用端口 ${formatPorts(target.ports)})`;
}

// ---------------------------------------------------------------------------
// 纯决策: 哪些占用者允许结束, 哪些必须拒绝
// ---------------------------------------------------------------------------

export interface OldKuraCleanupTarget {
  pid: number;
  processName: string;
  ports: number[];
}

export type OldKuraCleanupRefusalReason = "system-pid" | "protected-pid" | "termination-disabled";

export interface OldKuraCleanupRefused extends OldKuraCleanupTarget {
  reason: OldKuraCleanupRefusalReason;
}

export interface OldKuraCleanupDecision {
  /** 确认是旧 Kura、且不在保护名单/系统 PID/调试策略内的目标。 */
  targets: OldKuraCleanupTarget[];
  /** 确认是 Kura 但按策略不能结束的目标 (用于给出明确错误, 不静默跳过)。 */
  refused: OldKuraCleanupRefused[];
  /** 非 Kura / 无法确认身份的占用者, 永不结束。 */
  ignored: LanPortOccupant[];
}

/** Windows: PID 0 = System Idle, 4 = System; 1 等低号也按系统保留保护。 */
export const SYSTEM_PIDS: readonly number[] = [0, 4];

/**
 * 纯决策: 从只读诊断出的占用者里选出唯一允许自动结束的旧 Kura 进程。
 *
 * 规则:
 * - 只认 kind === "kura" 且进程名非空; Electron/其他/未知一律 ignored;
 * - 系统 PID、当前进程 PID、父/祖先进程 (protectedPids) 一律 refused;
 * - allowTerminate === false (调试/仅诊断模式) 时, Kura 也 refused;
 * - 不修改任何状态, 不执行任何 IO。
 */
export function decideOldKuraCleanup(input: {
  occupants: readonly LanPortOccupant[];
  selfPid?: number;
  protectedPids?: readonly number[];
  allowTerminate?: boolean;
}): OldKuraCleanupDecision {
  const selfPid = input.selfPid ?? process.pid;
  const protectedSet = new Set<number>(input.protectedPids ?? []);
  if (Number.isInteger(selfPid) && selfPid > 0) protectedSet.add(selfPid);
  const systemSet = new Set<number>(SYSTEM_PIDS);
  const allowTerminate = input.allowTerminate !== false;

  const result: OldKuraCleanupDecision = { targets: [], refused: [], ignored: [] };
  for (const occupant of input.occupants) {
    const pid = occupant.pid;
    const ports = [...occupant.ports].sort((a, b) => a - b);
    const name = occupant.processName;
    const confirmedKura =
      occupant.kind === "kura" && typeof name === "string" && sanitizeProcessName(name) !== null;
    if (!confirmedKura) {
      result.ignored.push({ pid, ports, processName: name, kind: occupant.kind });
      continue;
    }
    const target: OldKuraCleanupTarget = { pid, processName: sanitizeProcessName(name)!, ports };
    if (!Number.isInteger(pid) || pid <= 0 || systemSet.has(pid) || pid <= 4) {
      result.refused.push({ ...target, reason: "system-pid" });
      continue;
    }
    if (pid === selfPid || protectedSet.has(pid)) {
      result.refused.push({ ...target, reason: "protected-pid" });
      continue;
    }
    if (!allowTerminate) {
      result.refused.push({ ...target, reason: "termination-disabled" });
      continue;
    }
    result.targets.push(target);
  }
  return result;
}

export type OldKuraCleanupFailureReason = OldKuraCleanupRefusalReason | "terminate-failed";
export type TerminateFailureDetail = "permission" | "timeout" | "failed" | null;

export function buildOldKuraCleanupFailureMessage(input: {
  targets: readonly OldKuraCleanupTarget[];
  reason: OldKuraCleanupFailureReason;
  detail?: TerminateFailureDetail;
}): string {
  const desc = input.targets.map((target) => describeTarget(target)).join("；");
  if (input.reason === "termination-disabled") {
    return `检测到占用局域网播放端口的旧 Kura 进程：${desc}。当前为调试/仅诊断模式，未自动结束这些进程；请手动完全退出旧 Kura 后重试。`;
  }
  if (input.reason === "protected-pid" || input.reason === "system-pid") {
    return `检测到占用局域网播放端口的进程：${desc}，但它属于当前进程/父祖先进程/系统进程，Kura 不会结束它；请手动完全退出旧 Kura 后重试。`;
  }
  const why =
    input.detail === "permission"
      ? "权限不足"
      : input.detail === "timeout"
        ? "等待旧进程退出超时"
        : "进程可能受保护或权限不足";
  return `检测到占用局域网播放端口的旧 Kura 进程：${desc}，自动结束失败（${why}）。请手动完全退出旧 Kura 后重试，或以管理员身份运行/重启电脑。`;
}

export interface LanStartFailureInput {
  rangeStart: number;
  rangeEnd: number;
  lastCode?: string | null;
  occupants?: readonly LanPortOccupant[];
  platform?: NodeJS.Platform;
  /** 是否已尝试过自动结束旧 Kura。 */
  cleanupAttempted?: boolean;
}

/**
 * 固定端口范围全部失败时的用户文案。
 *
 * 不包含配置路径、token 或原始异常堆栈; 进程名/PID 只来自有界诊断且区分
 * 已确认的 Kura、Electron、其它程序与无法识别占用者; 无法归因时提示 Windows 保留端口
 * 与 netsh 查看命令。不再以系统随机/临时端口作退路。
 */
export function buildLanStartFailureMessage(input: LanStartFailureInput): string {
  const range = input.rangeStart === input.rangeEnd ? `${input.rangeStart}` : `${input.rangeStart}–${input.rangeEnd}`;
  const suffix = input.lastCode ? ` (${input.lastCode})` : "";
  const parts: string[] = [`局域网播放端口 ${range} 均不可用，无法启动${suffix}。`];

  const occupants = input.occupants ?? [];
  const kura = occupants.filter((o) => o.kind === "kura");
  const electron = occupants.filter((o) => o.kind === "electron");
  const others = occupants.filter((o) => o.kind === "other");
  const unknown = occupants.filter((o) => o.kind === "unknown");

  if (kura.length > 0) {
    const lead = input.cleanupAttempted ? "已尝试结束旧 Kura 后仍检测到" : "检测到";
    parts.push(`${lead} Kura 进程占用：${kura.map((o) => describeTarget(o)).join("；")}。`);
  }
  if (electron.length > 0) {
    parts.push(
      `检测到 Electron 进程占用：${electron.map((o) => describeTarget(o)).join("；")}（Kura 不会自动结束 Electron 进程）。`,
    );
  }
  if (others.length > 0) {
    parts.push(
      `这些端口由其它程序占用：${others.map((o) => describeTarget(o)).join("；")}。Kura 不会自动结束无关进程，请关闭对应程序后重试。`,
    );
  }
  if (unknown.length > 0) {
    parts.push(
      `无法确认占用进程身份：${unknown.map((o) => describeTarget({ ...o, processName: null })).join("；")}，Kura 不会结束未知进程。`,
    );
  }
  if (kura.length === 0 && electron.length === 0 && others.length === 0 && unknown.length === 0) {
    if (input.platform === "win32") {
      parts.push("可能是 Windows 保留了这些端口、旧 Kura 进程残留，或诊断命令超时/无权限。");
    } else {
      parts.push("可能被其它进程占用或被系统保留，或占用诊断不可用。");
    }
  }

  const suggestions: string[] = [];
  if (input.platform === "win32") {
    suggestions.push("用 `netsh interface ipv4 show excludedportrange protocol=tcp` 查看 Windows 保留端口");
  }
  suggestions.push("完全退出所有 Kura 进程后重试");
  suggestions.push("重启电脑");
  parts.push(`建议：${suggestions.join("，或")}。`);
  return parts.join("");
}

// ---------------------------------------------------------------------------
// 有界只读诊断 (Windows netstat/tasklist)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 保护 PID 集合 (当前进程 + 父/祖先进程 + 系统 PID)
// ---------------------------------------------------------------------------

export function parseLinuxProcStatParentPid(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  // /proc/<pid>/stat: (comm) state ppid ...; close+1 后的 fields[0]=state, fields[1]=ppid
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

async function defaultReadParentPid(
  pid: number,
  platform: NodeJS.Platform,
  exec: ExecFileText,
  timeoutMs: number,
): Promise<number | null> {
  if (platform === "linux") {
    try {
      return parseLinuxProcStatParentPid(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return null;
    }
  }
  if (platform === "win32") {
    try {
      const out = await exec(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`,
        ],
        timeoutMs,
      );
      const value = Number(out.trim());
      return Number.isInteger(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }
  try {
    const out = await exec("ps", ["-o", "ppid=", "-p", String(pid)], timeoutMs);
    const value = Number(out.trim());
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export interface CollectProtectedPidsOptions {
  selfPid?: number;
  parentPid?: number;
  platform?: NodeJS.Platform;
  exec?: ExecFileText;
  /** 测试注入; 返回给定 pid 的父 pid, null 结束。 */
  readParentPid?: (pid: number) => Promise<number | null> | number | null;
  maxDepth?: number;
  timeoutMs?: number;
}

/**
 * 收集当前进程及父/祖先进程 PID (最多 maxDepth 层, 每步有界)。
 * 失败静默停在该层, 至少始终包含 selfPid、process.ppid 与系统 PID。
 */
export async function collectProtectedPids(options: CollectProtectedPidsOptions = {}): Promise<number[]> {
  const selfPid = options.selfPid ?? process.pid;
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? defaultExecFileText;
  const rawDepth = Math.floor(options.maxDepth ?? 8);
  const maxDepth = Math.max(0, Math.min(Number.isFinite(rawDepth) ? rawDepth : 8, 16));
  const timeoutMs = Math.max(50, Math.min(Math.floor(options.timeoutMs ?? 800), 2000));
  const protectedSet = new Set<number>([...SYSTEM_PIDS]);
  if (Number.isInteger(selfPid) && selfPid > 0) protectedSet.add(selfPid);

  const reader = options.readParentPid
    ? async (pid: number) => options.readParentPid!(pid)
    : async (pid: number) => defaultReadParentPid(pid, platform, exec, timeoutMs);

  const seen = new Set<number>();
  let current = options.parentPid ?? process.ppid;
  for (let depth = 0; depth < maxDepth; depth++) {
    if (!Number.isInteger(current) || current <= 0 || seen.has(current)) break;
    seen.add(current);
    protectedSet.add(current);
    let next: number | null = null;
    try {
      next = await reader(current);
    } catch {
      next = null;
    }
    if (next === null || next === undefined || !Number.isInteger(next) || next <= 0) break;
    current = next;
  }
  return [...protectedSet];
}

// ---------------------------------------------------------------------------
// 结束已确认的旧 Kura 进程: 先优雅等待, 再强制, 全程有界
// ---------------------------------------------------------------------------

export interface LanCleanupTimeouts {
  diagnoseTimeoutMs: number;
  commandTimeoutMs: number;
  gracefulTimeoutMs: number;
  forceTimeoutMs: number;
  pollIntervalMs: number;
}

export const DEFAULT_LAN_CLEANUP_TIMEOUTS: LanCleanupTimeouts = {
  diagnoseTimeoutMs: 800,
  commandTimeoutMs: 1000,
  gracefulTimeoutMs: 900,
  forceTimeoutMs: 900,
  pollIntervalMs: 80,
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(Math.floor(value), max));
}

export function resolveLanCleanupTimeouts(overrides?: Partial<LanCleanupTimeouts>): LanCleanupTimeouts {
  return {
    diagnoseTimeoutMs: clampInt(overrides?.diagnoseTimeoutMs, DEFAULT_LAN_CLEANUP_TIMEOUTS.diagnoseTimeoutMs, 50, 2000),
    commandTimeoutMs: clampInt(overrides?.commandTimeoutMs, DEFAULT_LAN_CLEANUP_TIMEOUTS.commandTimeoutMs, 100, 3000),
    gracefulTimeoutMs: clampInt(overrides?.gracefulTimeoutMs, DEFAULT_LAN_CLEANUP_TIMEOUTS.gracefulTimeoutMs, 0, 3000),
    forceTimeoutMs: clampInt(overrides?.forceTimeoutMs, DEFAULT_LAN_CLEANUP_TIMEOUTS.forceTimeoutMs, 0, 3000),
    pollIntervalMs: clampInt(overrides?.pollIntervalMs, DEFAULT_LAN_CLEANUP_TIMEOUTS.pollIntervalMs, 10, 500),
  };
}

export type TerminateMethod = "graceful" | "forced" | "not-running" | "none";
export type TerminateFailureReason = "permission" | "timeout" | "failed";

export interface TerminateLanProcessResult {
  pid: number;
  ok: boolean;
  method: TerminateMethod;
  reason?: TerminateFailureReason;
}

export interface TerminateLanProcessOptions {
  platform?: NodeJS.Platform;
  /** 仅用于诊断文案; 不会拼进命令。 */
  processName?: string | null;
  commandTimeoutMs?: number;
  gracefulTimeoutMs?: number;
  forceTimeoutMs?: number;
  pollIntervalMs?: number;
  /** 测试注入; 默认 execFile。 */
  exec?: ExecFileText;
  /** 测试注入; 默认 process.kill(pid, 0)。 */
  isAlive?: (pid: number) => Promise<boolean> | boolean;
  /** 测试注入; 默认 setTimeout。 */
  sleep?: (ms: number) => Promise<void>;
}

export type TerminateLanProcessContext = Required<
  Pick<TerminateLanProcessOptions, "platform" | "commandTimeoutMs" | "gracefulTimeoutMs" | "forceTimeoutMs" | "pollIntervalMs">
> & { processName: string | null };

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function describeExecError(err: unknown): TerminateFailureReason {
  if (err && typeof err === "object") {
    const candidate = err as { code?: unknown; killed?: unknown; message?: unknown };
    if (candidate.code === "ETIMEDOUT" || candidate.killed === true) return "timeout";
    const message = typeof candidate.message === "string" ? candidate.message : "";
    if (/access is denied|拒绝访问|permission|not enough permissions|权限/i.test(message)) return "permission";
  }
  return "failed";
}

async function waitUntilGone(
  pid: number,
  isAlive: (pid: number) => Promise<boolean> | boolean,
  timeoutMs: number,
  pollIntervalMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive = true;
    try {
      alive = await isAlive(pid);
    } catch {
      // 查询存活失败按仍存活处理, 交给外层有界超时。
      alive = true;
    }
    if (!alive) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(pollIntervalMs, remaining));
  }
}

/**
 * 结束一个已经由纯决策确认的旧 Kura PID (仅应在 Windows 上由 startLanServer 默认调用)。
 *
 * 先`taskkill /PID` (或 POSIX SIGTERM) 优雅请求, 在有界时间内轮询退出;
 * 仍存活才`taskkill /PID /T /F` (或 SIGKILL), 再在有界时间内确认消失。
 * 返回结果明确区分优雅/强制/已不存在/失败原因; 不抛异常、不拼接 shell。
 */
export async function terminateLanProcess(
  pid: number,
  options: TerminateLanProcessOptions = {},
): Promise<TerminateLanProcessResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { pid, ok: false, method: "none", reason: "failed" };
  }
  const platform = options.platform ?? process.platform;
  const timeouts = resolveLanCleanupTimeouts({
    commandTimeoutMs: options.commandTimeoutMs,
    gracefulTimeoutMs: options.gracefulTimeoutMs,
    forceTimeoutMs: options.forceTimeoutMs,
    pollIntervalMs: options.pollIntervalMs,
  });
  const runCommand = options.exec ?? defaultExecFileText;
  const aliveCheck = options.isAlive ?? defaultIsAlive;
  const sleep = options.sleep ?? defaultSleep;

  const alive = async (): Promise<boolean> => {
    try {
      return await aliveCheck(pid);
    } catch {
      return true;
    }
  };

  if (!(await alive())) return { pid, ok: true, method: "not-running" };

  let gracefulFailure: TerminateFailureReason | null = null;
  if (platform === "win32") {
    try {
      await runCommand("taskkill", ["/PID", String(pid)], timeouts.commandTimeoutMs);
    } catch (err) {
      gracefulFailure = describeExecError(err);
    }
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return { pid, ok: true, method: "not-running" };
      if (code === "EPERM") gracefulFailure = "permission";
    }
  }
  if (await waitUntilGone(pid, aliveCheck, timeouts.gracefulTimeoutMs, timeouts.pollIntervalMs, sleep)) {
    return { pid, ok: true, method: "graceful" };
  }

  let forceFailure: TerminateFailureReason | null = null;
  if (platform === "win32") {
    try {
      await runCommand("taskkill", ["/PID", String(pid), "/T", "/F"], timeouts.commandTimeoutMs);
    } catch (err) {
      forceFailure = describeExecError(err);
    }
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return { pid, ok: true, method: "forced" };
      if (code === "EPERM") forceFailure = "permission";
    }
  }
  if (await waitUntilGone(pid, aliveCheck, timeouts.forceTimeoutMs, timeouts.pollIntervalMs, sleep)) {
    return { pid, ok: true, method: "forced" };
  }
  const reason: TerminateFailureReason =
    forceFailure === "permission" || gracefulFailure === "permission"
      ? "permission"
      : forceFailure === "timeout" || gracefulFailure === "timeout"
        ? "timeout"
        : "failed";
  return { pid, ok: false, method: "none", reason };
}
