/**
 * 跨进程长任务锁 (ADR 0017 决策 4)。
 *
 * 为什么需要: 桌面版与服务端可以同时开同一个 `kura.db` (WAL 允许一写多读),
 * 而 `organize` 是唯一不可逆的动作 —— 进程内的 `exclusive()` 变量拦不住另一个进程。
 * 所以把桌面原有的「同一时刻只允许一个长任务」升级成 SQLite 里的一张租约表:
 * 同一份语义, 只是多了跨进程那一半。
 *
 * 口径与桌面旧 `exclusive()` 一致:
 *  - 抢不到立刻回 `EXIT.RETRYABLE` (退出码 3), 不排队也不阻塞;
 *  - 锁只有一把 (`LONG_TASK_LOCK`): scan / organize / nfo sync / translate / scrape 共用;
 *  - 进程内那一半仍然是内存里的 AbortController —— 「停止」按钮靠它中断在途请求。
 *
 * 租约: 持有者每 15s 写一次 `heartbeat_at`, 60s 没心跳视为过期, 别人可接管;
 * 同一台机器上 `owner_pid` 已经不在时也算过期 (与 tasks.owner_pid / recoverInterrupted 同口径),
 * 这样桌面版崩了重启不用等满 60 秒。
 */
import os from "node:os";
import type { Runtime } from "../runtime";
import { AppError, EXIT } from "../exit";

/** 全局唯一的锁名 —— scan / organize / nfo sync / translate / scrape 共用这一把。 */
export const LONG_TASK_LOCK = "long-task";
/** 心跳写库间隔 (秒)。远小于 TTL, 一次慢 IO 不会让在跑的任务被误接管。 */
export const LOCK_HEARTBEAT_MS = 15_000;
/** 租约过期时间 (秒): 超过这么久没有心跳, 别的进程可以接管。 */
export const LOCK_TTL_MS = 60_000;

export interface LongTaskLockRow {
  name: string;
  ownerPid: number;
  host: string;
  acquiredAt: number;
  heartbeatAt: number;
}

interface RawLockRow {
  name: string;
  owner_pid: number;
  host: string;
  acquired_at: number;
  heartbeat_at: number;
}

interface ActiveLock {
  label: string;
  controller: AbortController;
}

/** 每个 Runtime 当前在跑的长任务 (内存里那一半, 与旧 exclusive() 同语义)。 */
const activeLocks = new WeakMap<Runtime, ActiveLock>();

function currentHost(): string {
  return os.hostname();
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function isPidAlive(pid: number): boolean {
  if (!pid) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function toRow(row: RawLockRow): LongTaskLockRow {
  return {
    name: row.name,
    ownerPid: row.owner_pid,
    host: row.host,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
  };
}

/** 读当前租约 (没有就 null); 诊断 / 测试用。 */
export function readLongTaskLock(rt: Runtime, name = LONG_TASK_LOCK): LongTaskLockRow | null {
  const row = rt.db.get<RawLockRow>("select * from locks where name = ?", [name]);
  return row ? toRow(row) : null;
}

/** 租约是不是可以接管: 过期, 或同机器上持有者进程已不在。 */
function isStale(row: LongTaskLockRow, now: number): boolean {
  if (now - row.heartbeatAt >= LOCK_TTL_MS / 1000) return true;
  if (row.host === currentHost() && !isPidAlive(row.ownerPid)) return true;
  return false;
}

function busyError(row: LongTaskLockRow): AppError {
  return new AppError(`已有任务在进行 (进程 ${row.ownerPid}@${row.host})`, EXIT.RETRYABLE, {
    lock: row.name,
    ownerPid: row.ownerPid,
    host: row.host,
    acquiredAt: row.acquiredAt,
  });
}

/**
 * 清掉可以接管的租约 (过期 / 宿主进程已死)。
 *
 * `openRuntime()` 在 `recoverInterrupted()` 之后调用它: 上次被强杀的宿主既留下
 * `running` 的任务行, 也可能留下一条没人续心跳的租约, 两处一起兜底。
 */
export function releaseStaleLocks(rt: Runtime): number {
  const rows = rt.db.all<RawLockRow>("select * from locks");
  const now = nowSec();
  let released = 0;
  for (const raw of rows) {
    const row = toRow(raw);
    if (!isStale(row, now)) continue;
    rt.db.run("delete from locks where name = ? and owner_pid = ? and acquired_at = ?", [
      row.name,
      row.ownerPid,
      row.acquiredAt,
    ]);
    released += 1;
  }
  return released;
}

/** 抢租约。成功返回本次的 acquired_at (释放/续心跳时用它确认还是自己的租约)。 */
function acquireLease(rt: Runtime, name: string): number {
  const now = nowSec();
  const existing = readLongTaskLock(rt, name);
  if (existing) {
    if (!isStale(existing, now)) throw busyError(existing);
    // 过期 / 持有者已不在: 删掉旧租约再抢。并发接管时由 name 主键决出唯一赢家。
    rt.db.run("delete from locks where name = ? and owner_pid = ? and acquired_at = ?", [
      name,
      existing.ownerPid,
      existing.acquiredAt,
    ]);
  }
  try {
    rt.db.run("insert into locks (name, owner_pid, host, acquired_at, heartbeat_at) values (?, ?, ?, ?, ?)", [
      name,
      process.pid,
      currentHost(),
      now,
      now,
    ]);
  } catch (err) {
    // 另一个进程刚好抢先插入: 仍然按「已有任务在进行」回 RETRYABLE, 不把 PRIMARY KEY 冲突漏出去。
    const raced = readLongTaskLock(rt, name);
    if (raced) throw busyError(raced);
    throw err;
  }
  return now;
}

function touchLease(rt: Runtime, name: string, acquiredAt: number): void {
  rt.db.run("update locks set heartbeat_at = ? where name = ? and owner_pid = ? and acquired_at = ?", [
    nowSec(),
    name,
    process.pid,
    acquiredAt,
  ]);
}

function releaseLease(rt: Runtime, name: string, acquiredAt: number): void {
  rt.db.run("delete from locks where name = ? and owner_pid = ? and acquired_at = ?", [
    name,
    process.pid,
    acquiredAt,
  ]);
}

/**
 * 拿全局长任务锁跑一段活。
 *
 * 两层:
 *  1. 进程内 (内存): 同一 Runtime 上已有长任务 → 沿用桌面原来的错误文案与 `{ busy }`;
 *  2. 跨进程 (locks 表): 别的宿主持有租约 → `EXIT.RETRYABLE`。
 * 回调拿到 AbortSignal —— 宿主的「停止」按钮通过 `cancelActiveLongTask` 中断它。
 */
export async function withLongTaskLock<T>(
  rt: Runtime,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const running = activeLocks.get(rt);
  if (running) {
    throw new AppError(`已有任务在进行: ${running.label}`, EXIT.RETRYABLE, { busy: running.label });
  }
  const acquiredAt = acquireLease(rt, LONG_TASK_LOCK);
  const controller = new AbortController();
  const entry: ActiveLock = { label, controller };
  activeLocks.set(rt, entry);
  const timer = setInterval(() => {
    try {
      touchLease(rt, LONG_TASK_LOCK, acquiredAt);
    } catch {
      // 心跳写不进去 (库被锁住/已关) 不该打断正在跑的任务; 租约到期由接管方兜底。
    }
  }, LOCK_HEARTBEAT_MS);
  (timer as { unref?: () => void }).unref?.();
  try {
    return await fn(controller.signal);
  } finally {
    clearInterval(timer);
    if (activeLocks.get(rt) === entry) activeLocks.delete(rt);
    try {
      releaseLease(rt, LONG_TASK_LOCK, acquiredAt);
    } catch {
      // Runtime 可能已经被 close (关窗即退); 租约过期后自愈。
    }
  }
}

/** 当前本进程在跑的长任务标签 (没有就 null)。 */
export function activeLongTask(rt: Runtime): { label: string } | null {
  const running = activeLocks.get(rt);
  return running ? { label: running.label } : null;
}

/**
 * 中断当前长任务 (「停止」/ cancel 端点)。返回是否真的有任务被中断 ——
 * 没有守护进程, 别的进程发起的任务停不了, 调用方要说清楚而不是假装成功。
 */
export function cancelActiveLongTask(rt: Runtime): boolean {
  const running = activeLocks.get(rt);
  if (!running) return false;
  running.controller.abort();
  return true;
}
