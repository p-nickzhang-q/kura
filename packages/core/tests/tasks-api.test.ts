import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import hostname from "node:os";
import { join } from "node:path";
import {
  AppError,
  EXIT,
  LOCK_TTL_MS,
  LONG_TASK_LOCK,
  activeLongTask,
  cancelActiveLongTask,
  createLibrary,
  createTask,
  getTask,
  getTaskDetailApi,
  listTasksApi,
  nfoSyncApi,
  openRuntime,
  organize,
  organizeApplyApi,
  organizePreviewApi,
  readLongTaskLock,
  releaseStaleLocks,
  retryTaskApi,
  scanStartApi,
  scrapeCancelApi,
  scrapePendingApi,
  stopTaskApi,
  translateCancelApi,
  translatePendingApi,
  updateLibraryOrganize,
  findLibrary,
  withLongTaskLock,
  type ApiEvent,
  type Runtime,
} from "../src/index";
import { hostname as osHostname } from "node:os";

/**
 * 任务型写操作 service + 跨进程长任务锁的离线单测 (ADR 0017 P1)。
 * HTTP 层 (真 server + fetch) 的行为在 packages/server/tests/tasks-http.test.ts。
 */

/** 拿一个已经退出的进程 pid: 用它扮演「被强杀的宿主」。 */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  return child.pid ?? 999_999;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

let root: string;
let dataDir: string;
let rt: Runtime;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-tasks-api-"));
  dataDir = join(root, "data");
  rt = await openRuntime({ dataDir });
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("跨进程长任务锁 (locks 租约)", () => {
  test("同一 Runtime 上第二个长任务立刻 RETRYABLE, 文案与旧 exclusive() 一致", async () => {
    await withLongTaskLock(rt, "扫描", async () => {
      expect(activeLongTask(rt)?.label).toBe("扫描");
      let caught: unknown;
      try {
        await withLongTaskLock(rt, "整理", async () => undefined);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).exitCode).toBe(EXIT.RETRYABLE);
      expect((caught as AppError).message).toBe("已有任务在进行: 扫描");
      expect((caught as AppError).details).toEqual({ busy: "扫描" });
    });
    expect(activeLongTask(rt)).toBeNull();
    expect(readLongTaskLock(rt)).toBeNull();
  });

  test("同库两个 Runtime 抢锁: 一个成功一个 RETRYABLE, 释放后另一个能抢到", async () => {
    const other = await openRuntime({ dataDir });
    try {
      await withLongTaskLock(rt, "整理", async () => {
        const lock = readLongTaskLock(other);
        expect(lock?.name).toBe(LONG_TASK_LOCK);
        expect(lock?.ownerPid).toBe(process.pid);

        let caught: unknown;
        try {
          await withLongTaskLock(other, "整理", async () => undefined);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(AppError);
        expect((caught as AppError).exitCode).toBe(EXIT.RETRYABLE);
        expect((caught as AppError).details?.ownerPid).toBe(process.pid);
      });

      // 释放后另一个 Runtime 就能跑
      const result = await withLongTaskLock(other, "整理", async () => "ok");
      expect(result).toBe("ok");
    } finally {
      other.close();
    }
  });

  test("租约过期 (心跳超过 TTL) 可被接管; 心跳新鲜时抢不到", async () => {
    rt.db.run("insert into locks (name, owner_pid, host, acquired_at, heartbeat_at) values (?, ?, ?, ?, ?)", [
      LONG_TASK_LOCK,
      process.pid,
      osHostname(),
      1000,
      nowSec(),
    ]);
    await expect(withLongTaskLock(rt, "扫描", async () => undefined)).rejects.toMatchObject({ exitCode: EXIT.RETRYABLE });

    // 心跳过期: 把 heartbeat_at 推回 TTL 之前 —— 旧租约可接管
    const stale = nowSec() - Math.ceil(LOCK_TTL_MS / 1000) - 5;
    rt.db.run("update locks set heartbeat_at = ? where name = ?", [stale, LONG_TASK_LOCK]);
    const result = await withLongTaskLock(rt, "扫描", async () => "taken-over");
    expect(result).toBe("taken-over");
    expect(readLongTaskLock(rt)).toBeNull();
  });

  test("持有者进程已不在 (同机) 时可立刻接管, 不用等 60 秒", async () => {
    const dead = deadPid();
    rt.db.run("insert into locks (name, owner_pid, host, acquired_at, heartbeat_at) values (?, ?, ?, ?, ?)", [
      LONG_TASK_LOCK,
      dead,
      osHostname(),
      nowSec(),
      nowSec(),
    ]);
    expect(await withLongTaskLock(rt, "整理", async () => "ok")).toBe("ok");
    expect(readLongTaskLock(rt)).toBeNull();
  });

  test("releaseStaleLocks 清掉过期/死进程的租约, 但保留活着的持有者", () => {
    rt.db.run("insert into locks (name, owner_pid, host, acquired_at, heartbeat_at) values (?, ?, ?, ?, ?)", [
      LONG_TASK_LOCK,
      process.pid,
      osHostname(),
      nowSec(),
      nowSec(),
    ]);
    expect(releaseStaleLocks(rt)).toBe(0);
    expect(readLongTaskLock(rt)).not.toBeNull();

    const dead = deadPid();
    rt.db.run("update locks set owner_pid = ?, host = ? where name = ?", [dead, osHostname(), LONG_TASK_LOCK]);
    expect(releaseStaleLocks(rt)).toBe(1);
    expect(readLongTaskLock(rt)).toBeNull();
  });

  test("被杀后 recoverInterrupted 仍生效: 孤儿任务变 interrupted, 遗留租约被清掉", async () => {
    const dead = deadPid();
    const task = createTask(rt, { type: "nfo.sync", payload: { libraryId: 1 }, total: 10 });
    rt.db.run("update tasks set status = 'running', owner_pid = ?, started_at = unixepoch() where id = ?", [dead, task.id]);
    rt.db.run("insert into locks (name, owner_pid, host, acquired_at, heartbeat_at) values (?, ?, ?, ?, ?)", [
      LONG_TASK_LOCK,
      dead,
      osHostname(),
      nowSec(),
      nowSec(),
    ]);

    // 下一个宿主启动: openRuntime 里 recoverInterrupted + releaseStaleLocks 一起兜底
    const next = await openRuntime({ dataDir });
    try {
      expect(getTask(next, task.id)?.status).toBe("interrupted");
      expect(readLongTaskLock(next)).toBeNull();
      expect(await withLongTaskLock(next, "扫描", async () => "ok")).toBe("ok");
    } finally {
      next.close();
    }
  });

  test("cancelActiveLongTask 中断在跑的 signal; 没有任务时返回 false", async () => {
    expect(cancelActiveLongTask(rt)).toBe(false);
    let aborted = false;
    await withLongTaskLock(rt, "翻译", async (signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      expect(cancelActiveLongTask(rt)).toBe(true);
    });
    expect(aborted).toBe(true);
  });
});

describe("任务型写操作 service: scan / scrape / translate / nfo / organize", () => {
  async function makeLibrary(name = "片库") {
    const movies = join(root, name);
    const library = createLibrary(rt.db, { name, root: movies, domain: "av" });
    await mkdir(join(movies, "ABC-001"), { recursive: true });
    await writeFile(join(movies, "ABC-001", "ABC-001.mp4"), Buffer.alloc(64, 1));
    return library;
  }

  test("scanStartApi: 扫出文件, 事件走注入的 sink, 任务状态以 tasks 表/扫描结果为准", async () => {
    const library = await makeLibrary();
    const events: ApiEvent[] = [];
    const report = (await scanStartApi(rt, {
      libraryId: library.id,
      deps: { sink: (event) => events.push(event) },
    })) as { libraryId: number; counts: { added: number; unparsed: number }; root: string };
    expect(report.libraryId).toBe(library.id);
    expect(report.counts.added).toBe(1);
    expect(report.root).toBe(library.root);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.channel === "scan:event")).toBe(true);
    expect(events.some((event) => (event.payload as { type?: string }).type === "file.added")).toBe(true);

    // 不存在的库 → NOT_FOUND (文案与桌面 mustLibrary 一致)
    await expect(scanStartApi(rt, { libraryId: 9999 })).rejects.toMatchObject({
      exitCode: EXIT.NOT_FOUND,
      message: "媒体库不存在: 9999",
    });
  });

  test("scanStartApi 在别的宿主持有锁时 RETRYABLE", async () => {
    const library = await makeLibrary();
    const other = await openRuntime({ dataDir });
    try {
      await withLongTaskLock(other, "整理", async () => {
        await expect(scanStartApi(rt, { libraryId: library.id })).rejects.toMatchObject({ exitCode: EXIT.RETRYABLE });
      });
    } finally {
      other.close();
    }
  });

  test("scrapePendingApi: 没有待刮条目也留一行任务, 返回形状与 IPC 一致", async () => {
    const events: ApiEvent[] = [];
    const result = (await scrapePendingApi(rt, { limit: 5, deps: { sink: (event) => events.push(event) } })) as {
      total: number;
      reports: unknown[];
      cancelled: boolean;
      taskId: number;
    };
    expect(result.total).toBe(0);
    expect(result.cancelled).toBe(false);
    expect(Array.isArray(result.reports)).toBe(true);
    const task = getTask(rt, result.taskId);
    expect(task?.type).toBe("scrape.pending");
    expect(task?.status).toBe("done");
    // 进度事件通道是桌面现有的 scrape:progress (准备阶段就报一次总数)
    expect(events.every((event) => event.channel === "scrape:progress")).toBe(true);
    // 锁已释放
    expect(readLongTaskLock(rt)).toBeNull();
  });

  test("scrapeCancelApi / translateCancelApi 没有在跑的任务时 cancelled=false", () => {
    expect(scrapeCancelApi(rt)).toEqual({ cancelled: false });
    expect(translateCancelApi(rt)).toEqual({ cancelled: false });
  });

  test("translatePendingApi: 没配 LLM 时 NEEDS_INPUT (与桌面文案一致)", async () => {
    let caught: unknown;
    try {
      await translatePendingApi(rt, { deps: { translator: async () => null } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).exitCode).toBe(EXIT.NEEDS_INPUT);
    expect((caught as AppError).message).toBe("未配置 LLM 或未开启翻译");
    expect(readLongTaskLock(rt)).toBeNull();
  });

  test("nfoSyncApi: 干跑不建任务行, apply 建任务行并推进度事件", async () => {
    const library = await makeLibrary();
    const events: ApiEvent[] = [];
    const dry = (await nfoSyncApi(rt, { libraryId: library.id, deps: { sink: (event) => events.push(event) } })) as {
      dryRun: boolean;
      scanned: number;
      taskId?: number;
    };
    expect(dry.dryRun).toBe(true);
    expect(dry.taskId).toBeUndefined();
    expect(listTasksApi(rt, { limit: 10 })).toEqual([]);

    const applied = (await nfoSyncApi(rt, {
      libraryId: library.id,
      apply: true,
      deps: { sink: (event) => events.push(event) },
    })) as { dryRun: boolean; cancelled: boolean };
    expect(applied.dryRun).toBe(false);
    const tasks = listTasksApi(rt, { limit: 10 }) as { id: number; type: string; status: string }[];
    expect(tasks.length).toBe(1);
    expect(tasks[0]!.type).toBe("nfo.sync");
    expect(tasks[0]!.status).toBe("done");
    expect(events.every((event) => event.channel === "nfo:progress")).toBe(true);
  });

  test("organizePreviewApi 与 organize() 同源; organizeApplyApi 走锁并返回 taskId", async () => {
    const library = await makeLibrary();
    // 先扫一遍登记文件; 没标题的条目不整理, 所以再把它当成已刮削的 (有 title 才会进计划)
    await scanStartApi(rt, { libraryId: library.id });
    rt.db.run("update items set title = '标题', studio = 'S1' where number = 'ABC-001'");

    const preview = (await organizePreviewApi(rt, { libraryId: library.id })) as {
      plan: { entries: unknown[]; summary: { move: number } };
      applied: unknown;
    };
    const direct = await organize(rt, { library: findLibrary(rt.db, String(library.id))! });
    expect(preview).toEqual(direct as never);
    expect(preview.applied).toBeNull();
    expect(preview.plan.summary.move).toBe(1);
    expect(preview.plan.entries.length).toBeGreaterThan(0);

    // 只索引库: apply 不动任何文件, 但记账 (taskId) 与桌面一致
    const locked = findLibrary(rt.db, String(library.id))!;
    updateLibraryOrganize(rt.db, locked.id, false);
    const applied = (await organizeApplyApi(rt, { libraryId: library.id })) as { skipped: boolean; taskId: number };
    expect(applied.skipped).toBe(true);
    expect(typeof applied.taskId).toBe("number");
    expect(getTask(rt, applied.taskId)?.type).toBe("organize");
    expect(readLongTaskLock(rt)).toBeNull();

    await expect(organizePreviewApi(rt, { libraryId: 9999 })).rejects.toMatchObject({ exitCode: EXIT.NOT_FOUND });
  });
});

describe("任务 service: 列表 / 详情 / 取消 / 重跑", () => {
  test("listTasksApi / getTaskDetailApi 带失败项 (来自任务 jsonl 日志)", async () => {
    const task = createTask(rt, { type: "nfo.sync", payload: { libraryId: 1 }, total: 3 });
    const dir = join(rt.paths.logDir, "tasks");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${String(task.id).padStart(6, "0")}-2026-01-01-task-nfo.sync.jsonl`),
      [
        JSON.stringify({ at: "2026-01-01T00:00:00.000Z", event: "item", key: "ABC-001", ok: true, changed: [] }),
        JSON.stringify({ at: "2026-01-01T00:00:01.000Z", event: "item", key: "ABC-002", ok: false, error: "写盘失败", index: 2 }),
      ].join("\n") + "\n",
      "utf8",
    );

    expect((listTasksApi(rt, { limit: 10 }) as { id: number }[]).map((row) => row.id)).toEqual([task.id]);

    const detail = getTaskDetailApi(rt, { id: task.id }) as {
      task: { id: number; type: string; status: string };
      failures: { key: string; error: string; index: number }[];
    };
    expect(detail.task.id).toBe(task.id);
    expect(detail.task.type).toBe("nfo.sync");
    expect(detail.failures).toEqual([{ key: "ABC-002", error: "写盘失败", index: 2 }]);

    expect(() => getTaskDetailApi(rt, { id: 9999 })).toThrow(/任务不存在/);
  });

  test("stopTaskApi: queued 直接取消, 已结束回 USAGE, running 但不是本进程发起回 USAGE", () => {
    const queued = createTask(rt, { type: "scrape.pending", payload: {} });
    expect(stopTaskApi(rt, { id: queued.id })).toEqual({ stopped: true, reason: null });
    expect(getTask(rt, queued.id)?.status).toBe("cancelled");
    expect(() => stopTaskApi(rt, { id: queued.id })).toThrow(/任务已经结束/);

    const running = createTask(rt, { type: "scrape.pending", payload: {} });
    rt.db.run("update tasks set status = 'running', owner_pid = ? where id = ?", [process.pid, running.id]);
    let caught: unknown;
    try {
      stopTaskApi(rt, { id: running.id });
    } catch (err) {
      caught = err;
    }
    expect((caught as AppError).exitCode).toBe(EXIT.USAGE);
    expect((caught as AppError).message).toBe("这个任务不是本界面发起的, 停不了");

    expect(() => stopTaskApi(rt, { id: 9999 })).toThrow(/任务不存在/);
  });

  test("retryTaskApi: 未结束的任务 RETRYABLE; 不支持的类型 USAGE; nfo.sync 重跑真的新建任务", async () => {
    const running = createTask(rt, { type: "scrape.pending", payload: {} });
    rt.db.run("update tasks set status = 'running', owner_pid = ? where id = ?", [process.pid, running.id]);
    await expect(retryTaskApi(rt, { id: running.id })).rejects.toMatchObject({ exitCode: EXIT.RETRYABLE });

    const organizeRow = createTask(rt, { type: "organize", payload: { libraryId: 1 } });
    rt.db.run("update tasks set status = 'done' where id = ?", [organizeRow.id]);
    await expect(retryTaskApi(rt, { id: organizeRow.id })).rejects.toMatchObject({ exitCode: EXIT.USAGE });

    // nfo.sync 整批重跑: 用同一份 payload 新建一条任务并真的跑完
    const nfoRow = createTask(rt, { type: "nfo.sync", payload: { libraryId: 1 }, total: 0 });
    rt.db.run("update tasks set status = 'done' where id = ?", [nfoRow.id]);
    const retried = (await retryTaskApi(rt, { id: nfoRow.id })) as { taskId: number; type: string; count: number };
    expect(retried.type).toBe("nfo.sync");
    expect(retried.taskId).not.toBe(nfoRow.id);
    expect(getTask(rt, retried.taskId)?.status).toBe("done");

    // onlyFailed 没有失败项 → USAGE
    await expect(retryTaskApi(rt, { id: nfoRow.id, onlyFailed: true })).rejects.toMatchObject({ exitCode: EXIT.USAGE });
  });
});
