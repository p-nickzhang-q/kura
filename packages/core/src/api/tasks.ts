/**
 * 任务型写操作的传输无关 service (ADR 0028 P1)。
 *
 * 覆盖: scan 启动 / scrape pending + cancel / nfo sync / translate pending + cancel /
 * organize preview + apply / tasks 列表·详情·取消·重跑。
 * 桌面 IPC handler 与服务端 HTTP 路由都只做参数解包 + 错误映射, 业务在这里只有一份。
 *
 * 宿主差异 (Chromium 网络栈与 cookie 仓 / 事件出口) 通过 `deps` 注入; 不传时按 core
 * 默认走 Node 的 HttpClient —— 服务端与 CLI 就是这条路。
 */
import type { Runtime } from "../runtime";
import { AppError, EXIT } from "../exit";
import { normalizeScrapeConcurrency, resolveDmmEnv, resolveJavdbCookie, resolveLlm, translateEnabled, type Settings } from "../config";
import { findLibrary } from "../db/rows";
import type { Library } from "../domain/materialize";
import { defaultSources, type Registry } from "../sources";
import { openTranslator, type Translator } from "../llm/translate";
import { scan as runScan } from "../tasks/scan";
import { scrapeKeysTask, scrapePendingTask } from "../tasks/scrape";
import { repairTranslations, translateItemsTask, translatePendingTask } from "../tasks/translate";
import { syncNfo, syncNfoTask } from "../tasks/nfo-sync";
import { exportTvNfo, exportTvNfoTask } from "../tasks/nfo-tv";
import { organize } from "../tasks/organize";
import { organizeVideo } from "../tasks/organize-video";
import { organizeTask } from "../tasks/organize-task";
import { cancelTask, getTask, listTasks, taskFailures } from "../tasks/queue";
import { emitApiEvent, type ApiEventSink } from "./events";
import { cancelActiveLongTask, withLongTaskLock } from "./locks";
import type { JsonValue } from "./types";
import { httpFor, type ApiDeps } from "./deps";

/**
 * 宿主注入的依赖 (全部可选)。
 *
 * - `sources` / `translator`: 桌面版必须传 —— 它走 Chromium 的 net.fetch + cookie 仓
 *   (JavDB 302 会丢手工 Cookie 头, 只有 Chromium 的仓认得); 服务端不传, 用 core 默认的
 *   Node HttpClient (ADR 0028 决策 4)。
 * - `sink`: 事件出口 —— 桌面接 `webContents.send`, 服务端接 SSE。
 */
export interface TaskServiceDeps extends ApiDeps {}

function defaultSourcesFor(rt: Runtime, deps: TaskServiceDeps, settings: Settings = rt.settings): Registry {
  return defaultSources({
    http: httpFor(rt, deps),
    dmm: resolveDmmEnv(settings),
    javdbCookie: resolveJavdbCookie(settings),
  });
}

async function defaultTranslatorFor(rt: Runtime, deps: TaskServiceDeps): Promise<Translator | null> {
  if (!translateEnabled(rt.settings)) return null;
  return openTranslator(rt, httpFor(rt, deps), resolveLlm(rt.settings));
}

function resolveSources(rt: Runtime, deps: TaskServiceDeps): Registry {
  return deps.sources ? deps.sources() : defaultSourcesFor(rt, deps);
}

async function resolveTranslator(rt: Runtime, deps: TaskServiceDeps): Promise<Translator | null> {
  return deps.translator ? deps.translator() : defaultTranslatorFor(rt, deps);
}

function resolveConcurrency(rt: Runtime, deps: TaskServiceDeps): number {
  return deps.concurrency ?? normalizeScrapeConcurrency(rt.settings.scrapeConcurrency);
}

function fixtureSources(fixturesDir: string | null): { fixturesDir: string | null; sources?: string[] } {
  // 桌面与 CLI 的既有约定: 有 fixture 目录就只跑 fixture 源 (离线测试/演示)。
  return fixturesDir ? { fixturesDir, sources: ["fixture"] } : { fixturesDir };
}

/** 与桌面 mustLibrary 同一条错误 (文案不变, 渲染层按它提示)。 */
export function requireLibrary(rt: Runtime, id: number): Library {
  const library = findLibrary(rt.db, String(id));
  if (!library) throw new AppError(`媒体库不存在: ${id}`, EXIT.NOT_FOUND, { id });
  return library;
}

function requireTranslatorOrThrow(translator: Translator | null): Translator {
  if (!translator) {
    throw new AppError("未配置 LLM 或未开启翻译", EXIT.NEEDS_INPUT, {
      hint: "到「设置」填 LLM 地址/Key/模型, 并打开翻译开关",
    });
  }
  return translator;
}

/* ---------------- scan ---------------- */

export interface ScanStartInput {
  libraryId: number;
  force?: boolean;
  deps?: TaskServiceDeps;
}

/** `scan:start` / `POST /api/scan`: 扫描一个库 (长任务锁: 「扫描」)。 */
export async function scanStartApi(rt: Runtime, input: ScanStartInput): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "扫描", async () => {
    const report = await runScan(rt, {
      library: requireLibrary(rt, input.libraryId),
      force: input.force === true,
      onEvent: (event) => emitApiEvent(deps.sink, "scan:event", event),
    });
    return report as unknown as JsonValue;
  });
}

/* ---------------- scrape ---------------- */

export interface ScrapePendingApiInput {
  limit?: number;
  deps?: TaskServiceDeps;
}

/** `scrape:pending` / `POST /api/scrape`: 刮削待处理条目 (长任务锁: 「刮削」)。 */
export async function scrapePendingApi(rt: Runtime, input: ScrapePendingApiInput = {}): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "刮削", async (signal) => {
    // 顺序与旧 IPC handler 一致: registry() 会先刷新设置, 再读并发数。
    const registry = resolveSources(rt, deps);
    const translator = await resolveTranslator(rt, deps);
    const { task, result } = await scrapePendingTask(
      rt,
      {
        registry,
        ...fixtureSources(deps.fixturesDir ?? null),
        translator,
        limit: input.limit ?? 20,
        concurrency: resolveConcurrency(rt, deps),
        signal,
        onProgress: (progress) => emitApiEvent(deps.sink, "scrape:progress", progress),
      },
      signal,
    );
    return (result ?? { total: 0, reports: [], cancelled: true, taskId: task.id }) as unknown as JsonValue;
  });
}

/* ---------------- translate ---------------- */

export interface TranslatePendingApiInput {
  limit?: number;
  deps?: TaskServiceDeps;
}

/** `translate:pending` / `POST /api/translate`: 翻译待处理条目 (长任务锁: 「翻译」)。 */
export async function translatePendingApi(rt: Runtime, input: TranslatePendingApiInput = {}): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "翻译", async (signal) => {
    const translator = requireTranslatorOrThrow(await resolveTranslator(rt, deps));
    // 先白嫖一次本地缓存: 早期版本把 title_original 冲掉的条目可以零成本恢复
    const repaired = repairTranslations(rt, translator);
    const { task, result } = await translatePendingTask(
      rt,
      {
        translator,
        limit: input.limit ?? 1000,
        signal,
        onProgress: (progress) => emitApiEvent(deps.sink, "translate:progress", progress),
      },
      signal,
    );
    return {
      ...(result ?? { count: 0, cancelled: true, reports: [], translated: 0, failed: 0, skipped: 0, taskId: task.id }),
      repaired: repaired.repaired,
    } as unknown as JsonValue;
  });
}

/** `scrape:cancel` / `POST /api/scrape/cancel` (全局只有一把锁, 取消的就是当前那个长任务)。 */
export function scrapeCancelApi(rt: Runtime): JsonValue {
  return { cancelled: cancelActiveLongTask(rt) };
}

/** `translate:cancel` / `POST /api/translate/cancel`。 */
export function translateCancelApi(rt: Runtime): JsonValue {
  return { cancelled: cancelActiveLongTask(rt) };
}

/* ---------------- nfo sync ---------------- */

export interface NfoSyncApiInput {
  libraryId?: number;
  number?: string;
  numbers?: string[];
  apply?: boolean;
  includeUnscraped?: boolean;
  writeOnly?: boolean;
  deps?: TaskServiceDeps;
}

/**
 * `nfo:sync` / `POST /api/nfo-sync`: NFO 双向同步 (长任务锁: 「同步 NFO」)。
 *
 * 影视库与番号制是两套 nfo: 影视只写(剧级 tvshow.nfo + 集级 episodedetails), 番号制双向。
 * 影视的返回值统一成渲染进程已经认识的那套字段 (新建/写回/跳过/失败 与清单)。
 */
export async function nfoSyncApi(rt: Runtime, input: NfoSyncApiInput = {}): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "同步 NFO", async (signal) => {
    const target = input.libraryId !== undefined ? findLibrary(rt.db, String(input.libraryId)) : undefined;
    if (target && target.domain !== "av") {
      const tvOptions = {
        libraryId: target.id,
        apply: input.apply === true,
        ...(Array.isArray(input.numbers) ? { keys: input.numbers } : {}),
        onProgress: (progress: { index: number; total: number; key: string; action: string }) =>
          emitApiEvent(deps.sink, "nfo:progress", progress),
      };
      // 真写盘要留任务行(历史里能看跑到哪、失败在哪), 干跑不留
      const report =
        input.apply === true
          ? ((await exportTvNfoTask(rt, tvOptions, signal)).result ?? (await exportTvNfo(rt, tvOptions)))
          : await exportTvNfo(rt, tvOptions);
      return {
        dryRun: report.dryRun,
        scanned: report.shows,
        imported: 0,
        written: report.updated,
        created: report.created,
        skipped: report.skipped,
        errors: report.errors,
        cancelled: report.cancelled,
        entries: report.entries.map((entry) => ({
          number: entry.key,
          path: entry.path,
          nfoPath: entry.path,
          action: entry.action,
          changed: entry.changed,
          ...(entry.error ? { error: entry.error } : {}),
        })),
      } as unknown as JsonValue;
    }
    const options = {
      ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
      ...(input.number ? { number: input.number } : {}),
      ...(Array.isArray(input.numbers) ? { numbers: input.numbers.filter((key): key is string => typeof key === "string") } : {}),
      includeUnscraped: input.includeUnscraped === true,
      writeOnly: input.writeOnly === true,
    };
    const onProgress = (progress: { index: number; total: number; key: string; action: string }): void => {
      emitApiEvent(deps.sink, "nfo:progress", progress);
    };
    // 干跑不写任务行: 它不改库、不写盘, 只是"看看要做什么"。同一次同步在历史里
    // 只该有一条 —— 以前预览和写入各建一条, 看起来像跑了两次。
    if (input.apply !== true) {
      return (await syncNfo(rt, { ...options, signal, onProgress })) as unknown as JsonValue;
    }
    const { task, result } = await syncNfoTask(rt, { ...options, apply: true }, signal, onProgress);
    return (
      result ?? { dryRun: false, scanned: 0, imported: 0, written: 0, created: 0, skipped: 0, errors: 0, cancelled: true, entries: [], taskId: task.id }
    ) as unknown as JsonValue;
  });
}

/* ---------------- organize ---------------- */

/** `organize:preview` / `POST /api/organize/preview`: 只算计划 (dry-run, 不占锁不改任何东西)。 */
export async function organizePreviewApi(rt: Runtime, input: { libraryId: number }): Promise<JsonValue> {
  const library = requireLibrary(rt, input.libraryId);
  const report = library.domain === "av" ? await organize(rt, { library }) : await organizeVideo(rt, { library });
  return report as unknown as JsonValue;
}

/** `organize:apply` / `POST /api/organize/apply`: 真搬运 (长任务锁: 「整理」, 唯一不可逆). */
export async function organizeApplyApi(rt: Runtime, input: { libraryId: number; deps?: TaskServiceDeps }): Promise<JsonValue> {
  const deps = input.deps ?? {};
  return withLongTaskLock(rt, "整理", async (signal) => {
    const { task, report } = await organizeTask(
      rt,
      { libraryId: input.libraryId, apply: true },
      signal,
      (progress) => emitApiEvent(deps.sink, "organize:progress", progress),
    );
    return { ...(report ?? {}), taskId: task.id } as unknown as JsonValue;
  });
}

/* ---------------- tasks ---------------- */

/** `tasks:list` / `GET /api/tasks`: 最近的任务行 (状态以 tasks 表为准, SSE 只负责实时)。 */
export function listTasksApi(rt: Runtime, input: { limit?: number } = {}): JsonValue {
  return listTasks(rt, { limit: input.limit ?? 20 }) as unknown as JsonValue;
}

export interface TaskDetailApiResult {
  task: ReturnType<typeof getTask>;
  failures: ReturnType<typeof taskFailures>;
}

/** `tasks:failures` / `GET /api/tasks/:id/failures`: 只读任务 jsonl 里的失败项。 */
export function taskFailuresApi(rt: Runtime, input: { id: number; limit?: number }): JsonValue {
  const task = getTask(rt, input.id);
  if (!task) throw new AppError(`任务不存在: ${input.id}`, EXIT.NOT_FOUND, { id: input.id });
  return taskFailures(rt, input.id, input.limit ?? 200) as unknown as JsonValue;
}

/** `GET /api/tasks/:id`: 任务行 + 失败项 (失败详情在 jsonl 日志里, 不在数据库)。 */
export function getTaskDetailApi(rt: Runtime, input: { id: number; failureLimit?: number }): JsonValue {
  const task = getTask(rt, input.id);
  if (!task) throw new AppError(`任务不存在: ${input.id}`, EXIT.NOT_FOUND, { id: input.id });
  return {
    task,
    failures: taskFailures(rt, input.id, input.failureLimit ?? 200),
  } as unknown as JsonValue;
}

/**
 * `tasks:stop` / `POST /api/tasks/:id/cancel`: 停一个任务。
 *
 * 两段路: 还没开始的 `queued` 直接改状态; 正在跑的只能 abort 进程内的那个信号 ——
 * 没有守护进程, 所以"停一个别的进程发起的任务"是做不到的, 这时要说清楚而不是假装成功。
 */
export function stopTaskApi(rt: Runtime, input: { id: number }): JsonValue {
  const task = getTask(rt, input.id);
  if (!task) throw new AppError(`任务不存在: ${input.id}`, EXIT.NOT_FOUND, { id: input.id });
  if (task.status === "queued") return { stopped: cancelTask(rt, input.id), reason: null };
  if (task.status !== "running") {
    throw new AppError(`任务已经结束 (${task.status})`, EXIT.USAGE, { id: input.id, status: task.status });
  }
  if (!cancelActiveLongTask(rt)) {
    throw new AppError("这个任务不是本界面发起的, 停不了", EXIT.USAGE, {
      id: input.id,
      hint: "别的进程里跑的任务要在那个宿主里停 (命令行按 Ctrl+C)",
    });
  }
  return { stopped: true, reason: null };
}

/**
 * `tasks:retry` / `POST /api/tasks/:id/retry`: 重跑一条历史任务。
 *
 * 两个模式: 整批重跑 / **只重跑失败项**(默认给界面的那个按钮)。后者读任务的 jsonl,
 * 拿到失败番号再跑 —— 21 个失败不该逼着人重扫 2641 个文件。
 * 必须真的跑起来: 没有守护进程, 没有人在消费 `queued` 行。
 */
export async function retryTaskApi(
  rt: Runtime,
  input: { id: number; onlyFailed?: boolean; deps?: TaskServiceDeps },
): Promise<JsonValue> {
  const deps = input.deps ?? {};
  const onlyFailed = input.onlyFailed === true;
  const task = getTask(rt, input.id);
  if (!task) throw new AppError(`任务不存在: ${input.id}`, EXIT.NOT_FOUND, { id: input.id });
  if (task.status === "running" || task.status === "queued") {
    throw new AppError(`任务 #${input.id} 还没结束 (${task.status})`, EXIT.RETRYABLE, { id: input.id, status: task.status });
  }

  const payload = (task.payload ?? {}) as {
    limit?: number;
    includeFailed?: boolean;
    keys?: string[];
    libraryId?: number;
    number?: string;
  };
  const failures = onlyFailed ? taskFailures(rt, input.id) : [];
  if (onlyFailed && failures.length === 0) {
    throw new AppError(`任务 #${input.id} 没有失败项`, EXIT.USAGE, { id: input.id });
  }
  const failedKeys = failures.map((failure) => failure.key);

  if (task.type === "scrape.pending" && !onlyFailed) {
    return withLongTaskLock(rt, "重跑刮削", async (signal) => {
      const registry = resolveSources(rt, deps);
      const translator = await resolveTranslator(rt, deps);
      const { task: fresh } = await scrapePendingTask(
        rt,
        {
          registry,
          ...fixtureSources(deps.fixturesDir ?? null),
          translator,
          limit: payload.limit ?? 20,
          includeFailed: payload.includeFailed === true,
          concurrency: resolveConcurrency(rt, deps),
          signal,
          onProgress: (progress) => emitApiEvent(deps.sink, "scrape:progress", progress),
        },
        signal,
      );
      return { taskId: fresh.id, type: fresh.type, count: fresh.total } as unknown as JsonValue;
    });
  }

  if (task.type === "scrape.pending" || task.type === "scrape.keys") {
    const keys = onlyFailed ? failedKeys : (payload.keys ?? []);
    return withLongTaskLock(rt, "重跑刮削", async (signal) => {
      const registry = resolveSources(rt, deps);
      const translator = await resolveTranslator(rt, deps);
      const { task: fresh } = await scrapeKeysTask(
        rt,
        {
          keys,
          registry,
          ...fixtureSources(deps.fixturesDir ?? null),
          translator,
          concurrency: resolveConcurrency(rt, deps),
        },
        signal,
      );
      return { taskId: fresh.id, type: fresh.type, count: keys.length } as unknown as JsonValue;
    });
  }

  if (task.type === "translate.pending" && !onlyFailed) {
    return withLongTaskLock(rt, "重跑翻译", async (signal) => {
      const translator = requireTranslatorOrThrow(await resolveTranslator(rt, deps));
      const { task: fresh } = await translatePendingTask(
        rt,
        {
          translator,
          limit: payload.limit ?? 1000,
          signal,
          onProgress: (progress) => emitApiEvent(deps.sink, "translate:progress", progress),
        },
        signal,
      );
      return { taskId: fresh.id, type: fresh.type, count: fresh.total } as unknown as JsonValue;
    });
  }

  if (task.type === "translate.pending" || task.type === "translate.items") {
    const keys = onlyFailed ? failedKeys : (payload.keys ?? []);
    return withLongTaskLock(rt, "重跑翻译", async (signal) => {
      const translator = requireTranslatorOrThrow(await resolveTranslator(rt, deps));
      const { task: fresh } = await translateItemsTask(rt, { keys, translator }, signal);
      return { taskId: fresh.id, type: fresh.type, count: keys.length } as unknown as JsonValue;
    });
  }

  if (task.type === "nfo.sync") {
    return withLongTaskLock(rt, "重跑同步 NFO", async (signal) => {
      const { task: fresh } = await syncNfoTask(
        rt,
        onlyFailed
          ? { ...(payload.libraryId !== undefined ? { libraryId: payload.libraryId } : {}), numbers: failedKeys, apply: true }
          : { ...(payload.libraryId !== undefined ? { libraryId: payload.libraryId } : {}), apply: true },
        signal,
        (progress) => emitApiEvent(deps.sink, "nfo:progress", progress),
      );
      return { taskId: fresh.id, type: fresh.type, count: onlyFailed ? failedKeys.length : fresh.total } as unknown as JsonValue;
    });
  }

  throw new AppError(`这个任务不支持重跑: ${task.type}`, EXIT.USAGE, { type: task.type });
}
