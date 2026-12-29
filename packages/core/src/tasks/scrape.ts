import { AppError, EXIT, exitCodeName } from "../exit";
import { needsTranslation } from "../llm/translate";
import { aggregate, mergeWithPinned } from "../domain/aggregate";
import { saveItemImages, type ImageSaveResult } from "./resources";
import type { ItemKey, Metadata, SourceRecord } from "../domain/types";
import { metadataColumns, parseJson, pinnedFields, rowToMetadata, stringify, type ItemRow } from "../db/rows";
import { pruneActors, syncItemActors } from "../db/actors";
import { normalizeActorName } from "../domain/actors";
import type { Runtime } from "../runtime";
import { createTask, runTask, type TaskRow } from "./queue";
import { PLOT_FALLBACK_SOURCES, routeFor, sourceAvailability, type Registry, type Source } from "../sources";
import type { Translator } from "../llm/translate";

export interface ScrapeOptions {
  key: ItemKey;
  registry: Registry;
  fixturesDir?: string | null;
  /** 显式覆盖路由, 顺序即优先级。`--source fixture` 用它。 */
  sources?: string[];
  dryRun?: boolean;
  /** 传了就在落库前翻译 title/plot; 失败保留原值, 不影响刮削。 */
  translator?: Translator | null;
  /** 用户取消: 传给每个请求, 已发出的请求会立刻中断。 */
  signal?: AbortSignal;
  /**
   * 单条目的总预算(毫秒)。默认 20s。
   * 没有它时, 一个源卡住会走满 "15s 超时 × 3 次重试" ≈ 45s, 批量跑时就是灾难。
   */
  itemBudgetMs?: number;
  /**
   * 顺手把图存进本地缓存。默认**关** —— 由调度层(任务/CLI)按设置里的 `saveImages` 打开。
   * 干跑永远不下载。
   */
  saveImages?: boolean;
}

export interface ScrapeReport {
  key: string;
  contentType: string;
  /** 实际参与的来源(按优先级)。 */
  route: string[];
  /** 路由里声明了但未实现或缺配置、未参与请求的来源。 */
  skipped: string[];
  filled: string[];
  empty: string[];
  failures: { site: string; error: string; code?: string }[];
  metadata: Metadata | null;
  dryRun: boolean;
  /** 顺手存的图 (缓存)。失败不影响刮削结果, 所以这里只是"附赠品做了没"。 */
  images?: ImageSaveResult;
  /** 翻译失败的原因 (模型不通/配置错)。刮削照常成功, 但这里必须有话说。 */
  translateErrors?: string[];
}

/**
 * SCRAPE: 只读网络, 不动文件。
 * 一个源失败不让整次刮削失败 —— 这是"站点是易碎品"的直接体现。
 */
export async function scrape(rt: Runtime, opts: ScrapeOptions): Promise<ScrapeReport> {
  try {
    const report = await scrapeOnce(rt, opts);
    return report;
  } catch (err) {
    // 取消不算一次失败尝试; dry-run 不动数据库。
    // 影视身份不该记番号刮削的失败次数 —— 它走的是另一个刮削器, 记了会让"需手动重试"虚高。
    //
    // 配置类问题 (NEEDS_INPUT: JavDB 要登录 / 要换节点) 同样**不算这条的失败**:
    // 条目本身没问题, 是凭据没配。以前照扣不误, 于是填好 cookie 之前就把无码条目试满 3 次
    // 送进「已达上限」, 得手动重试才回来。
    const configProblem = err instanceof AppError && err.exitCode === EXIT.NEEDS_INPUT;
    if (!opts.dryRun && !opts.signal?.aborted && !configProblem && !opts.key.value.startsWith("tmdb:")) {
      recordFailure(rt, opts.key.value, err instanceof Error ? err.message : String(err));
    }
    throw err;
  }
}

/** 单条目默认总预算 (毫秒)。串行时的默认值; 并发时按条数放大。 */
const DEFAULT_ITEM_BUDGET_MS = 20_000;

/** 默认重试上限: 到顶后不再自动进待刮队列, 需显式 --retry-failed。 */
export const MAX_SCRAPE_ATTEMPTS = 3;

/** 聚合后 plot 是否已经有值 (有值就不用补)。 */
function incomingHasPlot(records: SourceRecord[], routing: string[]): boolean {
  return Boolean(aggregate(records, routing).fields.plot);
}

/**
 * 只在缺简介时请求的补缺来源。返回实际拿到结果的来源 id (有结果才进路由顺序末尾)。
 *
 * 失败一律当"补不到", 不抛 —— 简介是锦上添花, 不能因为它让整次刮削失败。
 * 预算比主路由短: 它是第二轮, 用户已经等过一次了。
 */
async function fetchPlotFallback(
  opts: ScrapeOptions,
  usable: Source[],
  records: SourceRecord[],
  failures: { site: string; error: string; code?: string }[],
  outerSignal?: AbortSignal,
): Promise<string[]> {
  const already = new Set(usable.map((source) => source.id));
  const candidates = PLOT_FALLBACK_SOURCES.map((id) => opts.registry.get(id)).filter(
    (source): source is Source =>
      Boolean(source) &&
      sourceAvailability(source!).status === "ready" &&
      !already.has(source!.id) &&
      // 类型不匹配就不问: 补缺源也只服务它声明支持的类型
      (source!.contentTypes === "all" || source!.contentTypes.includes(opts.key.contentType)),
  );
  if (candidates.length === 0) return [];

  const budget = AbortSignal.timeout(8_000);
  const parent = outerSignal ?? opts.signal;
  const signal = parent ? AbortSignal.any([parent, budget]) : budget;
  const settled = await Promise.allSettled(
    candidates.map((source) => source.fetch(opts.key, { fixturesDir: opts.fixturesDir ?? null, signal })),
  );

  const used: string[] = [];
  settled.forEach((result, index) => {
    const site = candidates[index]!.id;
    if (result.status === "rejected") {
      failures.push({ site, error: result.reason instanceof Error ? result.reason.message : String(result.reason) });
      return;
    }
    if (result.value) {
      records.push({ site, fields: result.value });
      used.push(site);
    }
  });
  return used;
}

function recordFailure(rt: Runtime, key: string, message: string): void {
  rt.db.run(
    "update items set scrape_attempts = scrape_attempts + 1, last_error = ? where number = ?",
    [message, key],
  );
}

async function scrapeOnce(rt: Runtime, opts: ScrapeOptions): Promise<ScrapeReport> {
  const dryRun = opts.dryRun ?? false;
  const declared = routeFor(opts.registry, opts.key.contentType, opts.sources);
  const availability = declared.map((source) => ({ source, ...sourceAvailability(source) }));
  const usable = availability.filter((entry) => entry.status === "ready").map((entry) => entry.source);
  const skipped = availability.filter((entry) => entry.status !== "ready").map((entry) => entry.source.id);
  const missing = availability.filter((entry) => entry.status === "missing-config")
    .map((entry) => ({ site: entry.source.id, missing: entry.missing }));

  // 默认路由的可选源可跳过; 用户点名的源缺配置时必须明确拒绝, 不能悄悄换源。
  if (opts.sources && missing.length > 0) {
    throw new AppError(
      `指定来源缺少配置: ${missing.map((entry) => `${entry.site}: ${entry.missing.join(", ")}`).join("; ")}`,
      EXIT.NEEDS_INPUT,
      { missing, skipped },
    );
  }

  if (usable.length === 0) {
    // 本地条目(手动加入的 UGC): 没有任何来源能刮到它, 这不是配置问题
    if (opts.key.contentType === "ugc") {
      throw new AppError(
        `本地条目没有来源可刮: ${opts.key.value}`,
        EXIT.USAGE,
        {
          key: opts.key.value,
          hint: "手动加入的条目 (local:) 只能自己补字段: kura item title/plot/tag " + opts.key.value,
        },
      );
    }
    // 影视条目(tmdb:tv:… / 空内容类型)没有番号来源, 走错路时要说清楚该去哪
    if (!opts.key.contentType || opts.key.value.startsWith("tmdb:")) {
      throw new AppError(
        `影视条目要用 TMDB 刮削, 不是番号来源: ${opts.key.value}`,
        EXIT.USAGE,
        { key: opts.key.value, hint: "界面点「重新刮削」, 或 kura scrape <影视库>" },
      );
    }
    throw new AppError(
      `没有可用来源 (路由: ${declared.map((s) => s.id).join(" → ") || "空"})${
        missing.length ? `; 缺少配置: ${missing.map((entry) => `${entry.site}: ${entry.missing.join(", ")}`).join("; ")}` : ""
      }`,
      EXIT.NEEDS_INPUT,
      { contentType: opts.key.contentType, skipped, missing },
    );
  }

  if (opts.signal?.aborted) throw new AppError("已取消", EXIT.RETRYABLE);

  // 单条目的总预算: 卡住的源不该拖住整批。
  const budget = AbortSignal.timeout(opts.itemBudgetMs ?? 20_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, budget]) : budget;

  // 主路由里一个能提供简介的源都没有 (javbus / javdb 详情页就没有简介栏) 时,
  // 补简介那次请求反正一定会打 —— 与其等主路由跑完再串一次往返 (实测 1.4~2.5s,
  // 占单条三成), 不如现在就并发出去。有能提供简介的源 (如 dmm) 时仍按需才打。
  const records: SourceRecord[] = [];
  const failures: { site: string; error: string; code?: string }[] = [];
  const speculative =
    !opts.sources && !usable.some((source) => source.providesPlot !== false)
      ? fetchPlotFallback(opts, usable, records, failures, signal)
      : null;

  const settled = await Promise.allSettled(
    usable.map((source) => source.fetch(opts.key, { fixturesDir: opts.fixturesDir ?? null, signal })),
  );

  const notFound: string[] = [];

  settled.forEach((result, index) => {
    const site = usable[index]!.id;
    if (result.status === "rejected") {
      const reason = result.reason;
      failures.push({
        site,
        error: reason instanceof Error ? reason.message : String(reason),
        code: exitCodeName(reason instanceof AppError ? reason.exitCode : EXIT.INTERNAL),
      });
      return;
    }
    if (result.value) records.push({ site, fields: result.value });
    else notFound.push(site);
  });

  // 一条记录都没拿到时不能落一个空条目: 那会让"缺凭据"看起来像"刮削成功但没字段"。
  if (records.length === 0) {
    if (failures.length > 0) {
      const reasons = [
        ...failures.map((failure) => `${failure.site}(${failure.code}: ${failure.error})`),
        ...notFound.map((site) => `${site}(NOT_FOUND)`),
      ];
      // 还有可重试的来源就不能要求用户只处理登录/凭据, 更不能断言番号不存在。
      const code = failures.some((failure) => failure.code === "RETRYABLE")
        ? EXIT.RETRYABLE
        : failures.some((failure) => failure.code === "NEEDS_INPUT") ? EXIT.NEEDS_INPUT : EXIT.RETRYABLE;
      throw new AppError(`未取得刮削记录: ${reasons.join("; ")}`, code, { failures, notFound, skipped, missing });
    }
    throw new AppError(`来源里没有这个番号: ${opts.key.value}`, EXIT.NOT_FOUND, { key: opts.key.value, notFound, skipped, missing });
  }

  // 简介补缺: javbus / javdb 的详情页**没有简介栏**, 全站都是这个情况。
  // 聚合完 plot 还是空, 才去 jav321 补一次 —— 有简介的条目不多打一个请求。
  // 显式指定了 --source 时不补: 用户点名要哪几个源, 就只跑哪几个。
  const fallbackIds = speculative
    ? await speculative
    : opts.sources || incomingHasPlot(records, usable.map((source) => source.id))
      ? []
      : await fetchPlotFallback(opts, usable, records, failures, signal);

  const incoming = aggregate(records, [...usable.map((source) => source.id), ...fallbackIds]);

  const existingRow = rt.db.get<ItemRow>("select * from items where number = ?", [opts.key.value]);
  const existing = existingRow ? rowToMetadata(existingRow) : null;
  const pinned = existing ? pinnedFields(rt.db, opts.key.value) : [];
  const merged = mergeWithPinned(incoming, existing ?? {}, pinned, existing?.fieldSources ?? {});

  const metadata: Metadata = {
    key: opts.key.value,
    number: opts.key.number,
    contentType: opts.key.contentType,
    ...merged.fields,
    fieldSources: merged.fieldSources,
  };

  // 译文不是来源字段, 重新刮削不能把它冲掉。
  // 有 *_original 就说明 title/plot 是译文 —— 保留译文与原文, 让 translateMetadata
  // 从原文重新翻 (否则已翻过的条目会被打回"待翻译", 目录名也会跟着漂)。
  if (existing?.titleOriginal) {
    metadata.title = existing.title;
    metadata.titleOriginal = existing.titleOriginal;
  }
  if (existing?.plotOriginal) {
    metadata.plot = existing.plot;
    metadata.plotOriginal = existing.plotOriginal;
  }

  const errorsBefore = opts.translator?.errors.length ?? 0;
  if (opts.translator) await translateMetadata(metadata, opts.translator);
  const translateErrors = opts.translator?.errors.slice(errorsBefore) ?? [];
  if (!dryRun) persist(rt, metadata, records);
  // 默认**不**存图: 这是调度层的选择(看设置里的 saveImages), 核心刮削只管取字段。
  // 让核心默认去下一张图, 单测就会真的打网络 —— 那是把副作用藏进纯函数里。
  const images = dryRun || opts.saveImages !== true ? undefined : await saveItemImages(rt, metadata);

  const filled = Object.entries(merged.fields)
    .filter(([, value]) => value !== undefined && (!Array.isArray(value) || value.length > 0))
    .map(([key]) => key);

  return {
    key: opts.key.value,
    contentType: opts.key.contentType,
    route: [...usable.map((source) => source.id), ...fallbackIds],
    skipped,
    filled,
    empty: ["title", "plot", "release_date", "duration_min", "studio", "label", "series", "directors", "actors", "tags"].filter(
      (key) => !filled.includes(key),
    ),
    failures,
    metadata: dryRun ? null : metadata,
    dryRun,
    ...(images ? { images } : {}),
    ...(translateErrors.length > 0 ? { translateErrors } : {}),
  };
}

/**
 * 覆盖显示值, 原文进 *_original; 任一字段失败只影响该字段。
 *
 * 翻译的输入永远是**原文**: 已经有了 *_original 就从它翻, 不是拿上次的译文再翻一遍
 * (那样会二次污染, 而且重复刮削时译文会越翻越偏)。
 */
async function translateMetadata(metadata: Metadata, translator: Translator): Promise<void> {
  const titleSource = metadata.titleOriginal ?? metadata.title;
  const plotSource = metadata.plotOriginal ?? metadata.plot;

  // 两个字段互不依赖 —— 串着等就是白等一倍 (实测 1.7~5.5s → 约一半)。
  const [title, plot] = await Promise.all([
    titleSource && needsTranslation(titleSource) ? translator.translate("title", titleSource) : null,
    plotSource && needsTranslation(plotSource) ? translator.translate("plot", plotSource) : null,
  ]);
  if (!title && !plot) return;

  metadata.titleOriginal = titleSource;
  metadata.plotOriginal = plotSource;
  if (title) metadata.title = title;
  if (plot) metadata.plot = plot;
}

function persist(rt: Runtime, metadata: Metadata, records: SourceRecord[]): void {
  // 成功即清零, 让"曾经失败过"不会永久留在条目上。
  rt.db.run("update items set scrape_attempts = 0, last_error = null where number = ?", [metadata.key]);
  const columns = metadataColumns(metadata);
  const names = Object.keys(columns);

  rt.db.exec("begin");
  try {
    rt.db.run(
      `insert into items (${names.join(", ")}, updated_at) values (${names.map(() => "?").join(", ")}, unixepoch())
       on conflict(number) do update set ${names
         .filter((name) => name !== "number")
         .map((name) => `${name} = excluded.${name}`)
         .join(", ")}, updated_at = unixepoch()`,
      names.map((name) => columns[name]),
    );

    for (const record of records) {
      rt.db.run(
        `insert into snapshots (number, site, fields, fetched_at) values (?, ?, ?, unixepoch())
         on conflict(number, site) do update set fields = excluded.fields, fetched_at = unixepoch()`,
        [metadata.key, record.site, JSON.stringify(record.fields)],
      );
    }

    // 演员索引是 items.actors 的派生物: 条目写完了就重建, 顺带清掉没人指向的演员。
    syncItemActors(rt.db, metadata.key);
    pruneActors(rt.db);

    rt.db.exec("commit");
  } catch (err) {
    rt.db.exec("rollback");
    throw err;
  }
}

/** 待刮削 = 有番号但还没有标题的条目。 */
export interface ScrapeProgress {
  index: number;
  total: number;
  key: string;
  ok: boolean;
  filled: number;
  error?: string;
}

export interface ScrapePendingOptions extends Omit<ScrapeOptions, "key"> {
  limit?: number;
  /** 连已经到重试上限的条目一起重试 (--retry-failed)。 */
  includeFailed?: boolean;
  /**
   * 同时跑几条。默认 1 (单条语义不变), 批量路径由调度层传设置里的值。
   *
   * 单条要串 4 个请求 + 一次翻译, 时间几乎全在等网络 —— 并发才是唯一的数量级收益。
   * 上限不在这里管: HttpClient 有按 host 的漏桶, 真正防打挂站点的是它。
   */
  concurrency?: number;
  onProgress?: (progress: ScrapeProgress) => void;
}

export interface TaskScrapeResult extends ScrapePendingResult {
  taskId: number;
}

export interface TaskScrapeOptions extends ScrapePendingOptions {}

/**
 * 把批量刮削跑成一条可追溯的任务: 写 tasks 表 + 每任务日志, 退出后仍能看到进度。
 * 逐条逻辑仍复用 scrapePending, 不复制第二份循环。
 */
export async function scrapePendingTask(
  rt: Runtime,
  options: TaskScrapeOptions,
  signal: AbortSignal,
): Promise<{ task: TaskRow; result: TaskScrapeResult | null }> {
  const total = pendingKeys(rt, options.limit ?? 50, { includeFailed: options.includeFailed }).length;
  const task = createTask(rt, {
    type: "scrape.pending",
    payload: { limit: options.limit ?? 50, sources: options.sources ?? null, includeFailed: Boolean(options.includeFailed) },
    total,
  });

  return runTask(rt, task, signal, async (run) => {
    // 用外部 signal 时, run.signal 就是它
    const result = await scrapePending(rt, {
      ...options,
      saveImages: options.saveImages ?? rt.settings.saveImages !== false,
      signal: run.signal,
      onProgress: (progress) => {
        run.progress(progress.index, progress.ok ? 0 : 1, progress.total);
        run.log.write("item", progress as unknown as Record<string, unknown>);
        options.onProgress?.(progress);
      },
    });
    const failed = result.reports.filter((report) => !report.ok).length;
    return { result: { ...result, taskId: task.id }, processed: result.reports.length, failed };
  });
}

/** 番号 → 刮削用的 key (类型来自库里, 不是猜的)。 */
function keyFromValue(rt: Runtime, value: string): ItemKey {
  const row = rt.db.get<{ number: string; content_type: string }>("select number, content_type from items where number = ?", [
    value,
  ]);
  return row
    ? { value: row.number, number: row.number, contentType: row.content_type as ItemKey["contentType"] }
    : { value, number: value, contentType: "censored" };
}

export interface ScrapeKeysResult {
  taskId: number;
  total: number;
  reports: { key: string; ok: boolean; filled: number; error?: string }[];
  cancelled: boolean;
}

/**
 * 勾选条目批量刮削。
 *
 * 早先这条路径(界面里的「刮削选中」)直接在主进程里 for 循环调 scrape, 不写任务 ——
 * 于是"我刮过很多次, 任务页一直空"。现在与「刮削待处理」共用一套任务/日志/进度。
 */
export async function scrapeKeysTask(
  rt: Runtime,
  options: Omit<ScrapeOptions, "key"> & { keys: string[]; concurrency?: number },
  signal: AbortSignal,
): Promise<{ task: TaskRow; result: ScrapeKeysResult | null }> {
  const { keys, ...rest } = options;
  const task = createTask(rt, { type: "scrape.keys", payload: { keys, count: keys.length }, total: keys.length });

  return runTask(rt, task, signal, async (run) => {
    const reports: ScrapeKeysResult["reports"] = [];
    const width = rest.concurrency ?? 1;
    let failed = 0;
    let done = 0;
    await forEachConcurrent(keys, width, async (key) => {
      if (run.signal.aborted) return;
      let report: ScrapeKeysResult["reports"][number];
      try {
        const result = await scrape(rt, {
          ...rest,
          saveImages: rest.saveImages ?? rt.settings.saveImages !== false,
          // 与 scrapePending 同理: 排队等 host 槽位的时间不该算成"卡住"
          itemBudgetMs: (rest.itemBudgetMs ?? DEFAULT_ITEM_BUDGET_MS) * Math.max(1, width),
          key: keyFromValue(rt, key),
        });
        report = { key, ok: true, filled: result.filled.length };
      } catch (err) {
        report = { key, ok: false, filled: 0, error: err instanceof Error ? err.message : String(err) };
      }
      if (!report.ok) failed++;
      done++;
      reports.push(report);
      run.log.write("item", { index: done, total: keys.length, key, ok: report.ok, filled: report.filled, error: report.error ?? null });
      run.progress(done, failed, keys.length);
    });
    return {
      result: { taskId: task.id, total: keys.length, reports, cancelled: run.signal.aborted },
      processed: reports.length,
      failed,
    };
  });
}

export interface ScrapePendingResult {
  total: number;
  reports: ScrapeProgress[];
  cancelled: boolean;
}

/**
 * 批量刮削。逐条落库、逐条回报进度, 并在每条之间检查取消信号。
 * CLI 与 GUI 都走这里 —— 之前两边各写一份循环, 进度与取消的语义必然会漂。
 */
export async function scrapePending(
  rt: Runtime,
  options: ScrapePendingOptions,
): Promise<ScrapePendingResult> {
  const keys = pendingKeys(rt, options.limit ?? 50, { includeFailed: options.includeFailed });
  const reports: ScrapeProgress[] = [];
  // 先报总数: 否则第一条请求的几秒里界面只能显示"准备中"。
  options.onProgress?.({ index: 0, total: keys.length, key: "", ok: true, filled: 0 });

  const width = options.concurrency ?? 1;
  let done = 0;
  await forEachConcurrent(keys, width, async (key) => {
    if (options.signal?.aborted) return;
    let progress: ScrapeProgress;
    try {
      const report = await scrape(rt, {
        ...options,
        saveImages: options.saveImages ?? rt.settings.saveImages !== false,
        // 并发时单条要排队等同一个 host 的槽位 —— 那段时间也计入 itemBudget, 不放大
        // 就会把"没卡住的条目"判成超时 (实测 conc=3 时 8 条里有 1 条因此失败)。
        itemBudgetMs: (options.itemBudgetMs ?? DEFAULT_ITEM_BUDGET_MS) * Math.max(1, width),
        key,
      });
      progress = { index: done + 1, total: keys.length, key: key.value, ok: true, filled: report.filled.length };
    } catch (err) {
      progress = {
        index: done + 1,
        total: keys.length,
        key: key.value,
        ok: false,
        filled: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    done++;
    // 序号是**完成**序号: 并发下按发起顺序报会看到 1,2,3 却已跑完 5 条。
    progress.index = done;
    reports.push(progress);
    options.onProgress?.(progress);
  });

  return { total: keys.length, reports, cancelled: Boolean(options.signal?.aborted) };
}

/**
 * 固定并发跑一批任务, 结果顺序不重要(调用方各自收集)。
 *
 * 自己写 10 行而不是引 p-limit: 参数只有一个数字, 取消靠调用方在回调里查 signal。
 */
async function forEachConcurrent<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  const width = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length || 1));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (;;) {
        const index = cursor++;
        if (index >= items.length) return;
        await worker(items[index]!);
      }
    }),
  );
}
/**
 * "还没从网络刮过"的判据。
 *
 * 不能只看 `title` 是否为空: 从旧库回读的 NFO 会先把标题种进去, 这些条目一次网络请求
 * 都没发过, 却被当成"已刮削", 于是永远显示 NFO 里的旧演员 —— 而这正是不该发生的:
 * NFO 只是种子, 网络来源应该盖掉它。
 *
 * `field_sources` 里除了 `nfo` 再没有别的来源, 就算没刮过。
 */
function pendingWhere(prefix = ""): string {
  // 本地条目(ugc)永远不会有来源把它刮干净, 留在待刮清单里只会把批次卡在失败计数上。
  //
  // 判据只有一条: **没有标题**。两个域一样。
  //
  // 为什么不再看别的:
  //  - 简介: **本来就可以为空** —— 不少条目来源就是没给简介 (素人/无码/FC2 尤其常见)。
  //    把它算成待刮, 那些条目就永远刮不完, 每次批量都白跑一遍。
  //  - 来源是不是 nfo: 番号域以前要"nfo 之外还有来源"才算刮过, 于是从旧库 nfo 迁移
  //    过来的整库永远挂在待刮削里 (真机 2602 条 / 2592 条只有 nfo), 而刮削未必跑得通
  //    (站点封 IP / 需登录) —— 那一行于是变成永远消不掉的噪音。
  //  - 图: 查图要么逐条读盘, 要么维护索引列, 而待办页的计数只能是纯 SQL
  //    (known-issues #8 那次假死)。缺图有自己的一行:「缺封面 N」筛选 + 批量下载。
  //
  // 标题是唯一不能没有的东西: 没有它就什么都认不出来。
  return `(${prefix}content_type <> 'ugc' and (${prefix}title is null or ${prefix}title = ''))`;
}

export function pendingKeys(
  rt: Runtime,
  limit = 50,
  options: { includeFailed?: boolean } = {},
): ItemKey[] {
  const exhausted = options.includeFailed ? "" : ` and scrape_attempts < ${MAX_SCRAPE_ATTEMPTS}`;
  const rows = rt.db.all<{ number: string; content_type: string }>(
    `select number, content_type from items where ${pendingWhere()}${exhausted} order by number limit ?`,
    [limit],
  );
  return rows.map((row) => ({
    value: row.number,
    number: row.number,
    contentType: row.content_type as ItemKey["contentType"],
  }));
}

export interface ItemView extends Metadata {
  pinned: string[];
  /** 收藏时间 (unix 秒); null / undefined = 没收藏。 */
  favoritedAt?: number | null;
  /** 破解版: 名下任一文件的**原始文件名**带关键字。 */
  cracked?: boolean;
}

export function getItem(rt: Runtime, key: string): ItemView | null {
  const row = rt.db.get<ItemRow>("select * from items where number = ?", [key]);
  if (!row) return null;
  return {
    ...rowToMetadata(row),
    pinned: pinnedFields(rt.db, key),
    favoritedAt: row.favorited_at ?? null,
    ...(crackedKeys(rt, [key]).has(key) ? { cracked: true } : {}),
  };
}

export interface ListItemOptions {
  limit?: number;
  offset?: number;
  type?: string;
  /**
   * 只看 `content_type` 为空 / NULL 的条目 —— 影视域(电影/剧集)没有番号分类,
   * 它们的 content_type 是空串; 界面用「影视」表示这一组。
   * 与 `type` 同时给时两条条件都生效(AND): 空串不等于任何具体类型, 结果为 0 条。
   */
  untyped?: boolean;
  /** 按演员过滤(单个)。接受任意写法, 内部按 normalizeActorName 归一后匹配。 */
  actor?: string;
  /**
   * 多个演员: **任一**命中即可 (找"这两个女优的片子")。
   * 与 `actor` 同时给时会一起算进这一组。
   */
  actors?: string[];
  /** 只看这个媒体库里的条目 (按 media_files 反查)。 */
  libraryId?: number;
  /** 关键词: 番号/标题/原名/片商/系列/演员/标签 都算命中。 */
  q?: string;
  /**
   * 刮削状态。`unscraped` 就是"有番号但还没标题" —— 界面上最常用的一个筛选,
   * 因为刮削失败、排队、抓不到源的条目都堆在这一堆里。
   */
  state?: "unscraped" | "scraped" | "exhausted";
  studio?: string;
  label?: string;
  series?: string;
  director?: string;
  /** 单个标签 (= `tags` 只有一个元素)。 */
  tag?: string;
  /**
   * 多个标签: **同时包含**(AND) —— 越选越窄, 这是筛片的用法。
   * 演员那边是"任一", 两边语义不同是因为问题不同: 标签是收窄, 演员是找同类。
   */
  tags?: string[];
  /** 只看收藏 / 只看没收藏。不给就两边都要。 */
  favorite?: boolean;
  /**
   * 只看**还没下到图**的条目。
   *
   * 只支持 `poster`: 缩略图与背景都是海报的副产品(裁切/同源), 单独缺一个的情况
   * 不存在, 所以不给第二个值 —— 多选题会让界面和 CLI 各写一套口径。
   */
  missing?: "poster";
  /**
   * 只看破解版 (原始文件名里带「无码/破解/UC/LTX…」这类关键字)。
   *
   * 判定落在 `media_files.cracked` —— 扫描时按**原始文件名**算好存下来的,
   * 所以这里只是一条 in 子查询, 不去翻文件名(整理改名后就翻不到了)。
   */
  cracked?: boolean;
  /**
   * 排序。不给就按**文件加入顺序倒序**: 条目最新文件的 seen_at 最大值越大越前
   * (刚入库/刚变更的文件排最前); 没有文件的条目排最后。
   */
  sort?: ItemSort;
}

/**
 * 可排序字段的**白名单**。
 *
 * 字段名会拼进 SQL, 所以只能是这张表里的固定字符串 —— 不接受调用方传列名。
 */
export type ItemSortField = "updated" | "number" | "title" | "release" | "studio" | "duration" | "favorited";

export interface ItemSort {
  field: ItemSortField;
  /** true = 从大到小 / 从后到前。默认升序。 */
  desc?: boolean;
}

const SORT_COLUMNS: Record<ItemSortField, string> = {
  updated: "items.updated_at",
  number: "items.number",
  title: "items.title",
  release: "items.release_date",
  studio: "items.studio",
  duration: "items.duration_min",
  favorited: "items.favorited_at",
};

/** 文本列排序时把空值排到最后: 否则"未刮削"的条目会占满第一页。 */
const SORT_TEXT_FIELDS = new Set<ItemSortField>(["number", "title", "studio", "release"]);

export function isItemSortField(value: string): value is ItemSortField {
  // 不用 `in`: 那会把 toString / __proto__ 这类继承属性也当成白名单字段。
  return Object.prototype.hasOwnProperty.call(SORT_COLUMNS, value);
}

interface ItemOrderBy {
  sql: string;
  params: unknown[];
}

/**
 * 默认排序 = 文件加入顺序倒序。
 *
 * `media_files.seen_at` 在扫描时只在文件新增/变更后写 `unixepoch()`, 没变的文件保留
 * 原值 —— 正好是"加入/变更顺序"。一个条目可能挂多个文件(分集/多个版本), 取最大值。
 * 只有 `items.updated_at` 是不够的: 同步 NFO / 翻译 / 改字段都会把它推到前面, 列表
 * 会莫名其妙跳序。
 *
 * 走 `media_files_number` 相关子查询 (按库过滤时用 `media_files_library_number`),
 * 每个条目一次索引查找, 不扫全表。没有文件的条目 `coalesce(..., 0)` 沉底; 同一秒入库
 * 时再用 `items.updated_at` / `items.number` 兜底, 保证翻页顺序稳定。
 *
 * `libraryId` 给定时只取**该库内**文件的最新加入时间 —— 同一个条目在别的库也有文件时,
 * 按库看列表的口径与库内文件一致。
 */
export function itemOrderBy(sort: ItemSort | undefined, libraryId?: number): ItemOrderBy {
  if (!sort) {
    const scoped = libraryId !== undefined;
    const sql = `order by coalesce((
      select max(m.seen_at) from media_files m
      where m.number = items.number${scoped ? " and m.library_id = ?" : ""}
    ), 0) desc, items.updated_at desc, items.number asc`;
    return { sql, params: scoped ? [libraryId] : [] };
  }
  const column = SORT_COLUMNS[sort.field];
  const direction = sort.desc ? "desc" : "asc";
  if (!SORT_TEXT_FIELDS.has(sort.field)) return { sql: `order by ${column} ${direction}`, params: [] };
  // 空值固定排最后, 与方向无关
  return {
    sql: `order by (${column} is null or ${column} = '') asc, ${column} collate nocase ${direction}`,
    params: [],
  };
}

/**
 * 「缺封面」的谓词。
 *
 * 口径与 `cachedPoster()` 一致: 展开图裁出来的两份(`#cover` / `#cover-left`)或原图,
 * 任何一份在 `resources` 表里就算"有海报"。**不碰文件系统** —— 缓存本身就是 resources
 * 表里的一行, 逐条 stat 在 2 万条目上会把列表拖死(见 known-issues #1)。
 *
 * 导出是给查询计划测试用的: 那里的断言必须针对**真实这段 SQL**, 抄一份进测试就成了
 * 两处会各自漂移的代码。
 */
export const MISSING_POSTER_WHERE = (() => {
  const cached = (column: "poster_urls" | "cover_urls") => `exists (
    select 1 from json_each(items.${column}) u
    where exists (
      select 1 from resources r
      where r.url = u.value or r.url = u.value || '#cover' or r.url = u.value || '#cover-left'
    )
  )`;
  return `not (${cached("poster_urls")} or ${cached("cover_urls")})`;
})();

/**
 * 过滤条件集中在一处: listItems 与 countItems 必须用同一套 where,
 * 否则"共 N 条"和列表长度会对不上。
 */
function itemFilters(options: Omit<ListItemOptions, "limit" | "offset">): { where: string[]; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];

  if (options.type) {
    where.push("items.content_type = ?");
    params.push(options.type);
  }

  if (options.untyped) {
    // 空串是影视域条目的正常值, NULL 兼容更老的脏行; 两种都算「没有类型」。
    where.push("(items.content_type is null or items.content_type = '')");
  }

  if (options.libraryId !== undefined) {
    where.push("items.number in (select number from media_files where library_id = ? and number is not null)");
    params.push(options.libraryId);
  }

  const actorList = [...new Set([...(options.actors ?? []), ...(options.actor ? [options.actor] : [])].map(normalizeActorName).filter(Boolean))];
  if (actorList.length > 0) {
    // 演员是实体索引, 所以这里是 join 而不是 like —— 名字里的空白/全半角差异不该影响命中。
    // 多选是**任一**(OR): 想看的是"这几个女优的片子", 不是"同时出演她们的片子"。
    where.push(
      `items.number in (select ia.number from item_actors ia join actors a on a.id = ia.actor_id where a.normalized in (${actorList.map(() => "?").join(", ")}))`,
    );
    params.push(...actorList);
  }

  for (const [field, column] of [
    ["studio", "studio"],
    ["label", "label"],
    ["series", "series"],
  ] as const) {
    const value = options[field];
    if (value) {
      where.push(`${column} = ? collate nocase`);
      params.push(value);
    }
  }

  // 多值字段是 JSON 数组, 用 json_each 拆开精确比对 (LIKE 会把 "甲" 匹配到 "甲乙")
  if (options.director) {
    where.push(`exists (select 1 from json_each(items.directors) where value = ? collate nocase)`);
    params.push(options.director);
  }

  // 标签多选 = 每一个都要有 (AND): 一个条件一条 exists, 越选越窄
  const tagList = [...new Set([...(options.tags ?? []), ...(options.tag ? [options.tag] : [])].filter(Boolean))];
  for (const tag of tagList) {
    where.push(`exists (select 1 from json_each(items.tags) where value = ? collate nocase)`);
    params.push(tag);
  }

  // 列表筛选必须与 countPending / countExhausted **逐字一致**, 否则"未刮削 0"点进去却是 76 条。
  // 三个状态现在是互斥的: 未刮削 = 还能自动跑的, 已达上限 = 试满次数需要人重试的。
  if (options.state === "unscraped") {
    where.push(`(${pendingWhere("items.")} and items.scrape_attempts < ${MAX_SCRAPE_ATTEMPTS})`);
  } else if (options.state === "scraped") {
    // 本地条目(ugc)既不是"未刮削"也不是"已刮削" —— 它没有来源, 单列在全部里
    where.push(`items.content_type <> 'ugc' and not ${pendingWhere("items.")}`);
  } else if (options.state === "exhausted") {
    where.push(`(${pendingWhere("items.")} and items.scrape_attempts >= ${MAX_SCRAPE_ATTEMPTS})`);
  }

  if (options.favorite !== undefined) {
    // 收藏时间存的是 unix 秒, 取消收藏写回 null —— 所以“收藏”是一个谓词, 不是一个布尔列
    where.push(options.favorite ? "items.favorited_at is not null" : "items.favorited_at is null");
  }

  if (options.missing === "poster") where.push(MISSING_POSTER_WHERE);

  if (options.cracked) {
    where.push("items.number in (select number from media_files where cracked = 1 and number is not null)");
  }

  if (options.q) {
    const like = `%${options.q}%`;
    where.push(`(
      items.number like ? collate nocase
      or items.title like ?
      or items.title_original like ?
      or items.studio like ?
      or items.label like ?
      or items.series like ?
      or exists (select 1 from json_each(items.actors) where value like ?)
      or exists (select 1 from json_each(items.tags) where value like ?)
      or exists (select 1 from json_each(items.directors) where value like ?)
    )`);
    params.push(like, like, like, like, like, like, like, like, like);
  }

  return { where, params };
}

export function listItems(rt: Runtime, options: ListItemOptions = {}): ItemView[] {
  const { where, params } = itemFilters(options);
  const order = itemOrderBy(options.sort, options.libraryId);
  const sql = `select items.* from items${where.length > 0 ? ` where ${where.join(" and ")}` : ""} ${order.sql} limit ? offset ?`;
  const rows = rt.db.all<ItemRow>(sql, [...params, ...order.params, options.limit ?? 50, options.offset ?? 0]);
  // 破解标记一页查一次, 不是逐条 correlated exists —— 列表 100 条就是 100 次点查。
  const cracked = crackedKeys(rt, rows.map((row) => row.number));
  return rows.map((row) => ({
    ...rowToMetadata(row),
    pinned: parseJson<string[]>(row.pinned) ?? [],
    favoritedAt: row.favorited_at ?? null,
    ...(cracked.has(row.number) ? { cracked: true } : {}),
  }));
}

/** 这一批 key 里哪些是破解版 (按 media_files.cracked 标记, 走部分索引)。 */
function crackedKeys(rt: Runtime, keys: string[]): Set<string> {
  if (keys.length === 0) return new Set();
  const rows = rt.db.all<{ number: string }>(
    `select distinct number from media_files where cracked = 1 and number in (${keys.map(() => "?").join(", ")})`,
    keys,
  );
  return new Set(rows.map((row) => row.number));
}

/**
 * 当前筛选条件下的**全部**条目 key (不分页)。
 *
 * 只给"跨页全选"用: 界面一页 100 条, 想把筛出来的 2856 条一起下载图片, 就得先拿到
 * 这份清单。只回 key 不回字段, 否则一次要传几 MB 的结构化克隆。
 */
export function listItemKeys(rt: Runtime, options: Omit<ListItemOptions, "limit" | "offset"> = {}): string[] {
  const { where, params } = itemFilters(options);
  const order = itemOrderBy(options.sort, options.libraryId);
  const sql = `select items.number from items${where.length > 0 ? ` where ${where.join(" and ")}` : ""} ${order.sql}`;
  return rt.db.all<{ number: string }>(sql, [...params, ...order.params]).map((row) => row.number);
}

/**
 * 筛选抽屉要的候选值: 每个维度有哪些取值、各有多少条。
 *
 * 只给**当前库**里的 (选了什么库就统计什么库), 否则"演员 A 12 条"点进去只有 0 条。
 * 每个维度按条数倒序取前 `limit` 个 —— 标签/演员在真库里有几百个, 全列出来是灾难。
 * `types` / `state` 这些是有限集合, 一起给出来省得界面再自己数一遍。
 */
export interface Facet {
  value: string;
  count: number;
}

export interface ItemFacets {
  type: Facet[];
  tags: Facet[];
  actors: Facet[];
  studios: Facet[];
  labels: Facet[];
  series: Facet[];
  directors: Facet[];
  /** 三个状态互斥, 与 listItems 的 state 筛选同口径 */
  unscraped: number;
  scraped: number;
  exhausted: number;
  favorites: number;
  missingPoster: number;
  cracked: number;
}

export function itemFacets(rt: Runtime, options: { libraryId?: number; limit?: number } = {}): ItemFacets {
  const limit = options.limit ?? 200;
  const scoped =
    options.libraryId !== undefined
      ? "and items.number in (select number from media_files where library_id = ? and number is not null)"
      : "";
  const scopeParams = options.libraryId !== undefined ? [options.libraryId] : [];

  /** 单值列: 直接 group by */
  const byColumn = (column: string): Facet[] =>
    rt.db
      .all<Facet>(
        `select items.${column} as value, count(*) as count from items
         where items.${column} is not null and items.${column} <> '' ${scoped}
         group by items.${column} order by count(*) desc, items.${column} collate nocase limit ?`,
        [...scopeParams, limit],
      );

  /** JSON 数组列: json_each 拆开数 */
  const byJsonArray = (column: string): Facet[] =>
    rt.db.all<Facet>(
      `select value, count(*) as count from items, json_each(items.${column})
       where 1 = 1 ${scoped}
       group by value order by count(*) desc, value collate nocase limit ?`,
      [...scopeParams, limit],
    );

  const actors = rt.db.all<Facet>(
    `select a.name as value, count(*) as count
     from item_actors ia join actors a on a.id = ia.actor_id
     join items on items.number = ia.number
     where 1 = 1 ${scoped}
     group by a.id order by count(*) desc, a.name collate nocase limit ?`,
    [...scopeParams, limit],
  );

  const type = rt.db.all<Facet>(
    `select items.content_type as value, count(*) as count from items where 1 = 1 ${scoped}
     group by items.content_type order by count(*) desc, items.content_type limit ?`,
    [...scopeParams, limit],
  );

  const stateCount = (clause: string): number =>
    (rt.db.get<{ c: number }>(`select count(*) c from items where ${clause} ${scoped}`, scopeParams)?.c ?? 0);

  return {
    type,
    tags: byJsonArray("tags"),
    actors,
    studios: byColumn("studio"),
    labels: byColumn("label"),
    series: byColumn("series"),
    directors: byJsonArray("directors"),
    unscraped: stateCount(`(${pendingWhere("items.")} and items.scrape_attempts < ${MAX_SCRAPE_ATTEMPTS})`),
    scraped: stateCount(`items.content_type <> 'ugc' and not ${pendingWhere("items.")}`),
    exhausted: stateCount(`(${pendingWhere("items.")} and items.scrape_attempts >= ${MAX_SCRAPE_ATTEMPTS})`),
    favorites: stateCount("items.favorited_at is not null"),
    missingPoster:
      options.libraryId !== undefined
        ? countMissingPoster(rt, { libraryId: options.libraryId })
        : countMissingPoster(rt),
    cracked: countCracked(rt, { libraryId: options.libraryId }),
  };
}

/** 「破解 N」那个入口的数字: 与 `cracked: true` 的筛选同口径 (= 那个列表的长度)。 */
export function countCracked(rt: Runtime, options: { libraryId?: number } = {}): number {
  const row =
    options.libraryId !== undefined
      ? rt.db.get<{ c: number }>(
          "select count(*) c from items where items.number in (select number from media_files where cracked = 1 and number is not null and library_id = ?)",
          [options.libraryId],
        )
      : rt.db.get<{ c: number }>("select count(*) c from items where items.number in (select number from media_files where cracked = 1 and number is not null)");
  return row?.c ?? 0;
}

/** 分页要显示"第 x/共 N 条", 所以总数得单独算一次。 */
export function countItems(rt: Runtime, options: Omit<ListItemOptions, "limit" | "offset"> = {}): number {
  const { where, params } = itemFilters(options);
  const row = rt.db.get<{ c: number }>(
    `select count(*) c from items${where.length > 0 ? ` where ${where.join(" and ")}` : ""}`,
    params,
  );
  return row?.c ?? 0;
}

/**
 * 按库限定条目: 条目的库归属是派生的, 只能反查 media_files。
 * 界面侧栏选中某个库时, 计数必须与列表口径一致 —— 否则"共 3883 条"会把
 * 别的库也算进来, 而扫描只扫选中的那个库。
 *
 * 用 `in (子查询)` 而不是 correlated `exists`: 语义一样, 但 SQLite 会把子查询
 * 物化一次。`exists` 版本会被优化器挑中只有 library_id 的索引, 变成 items 每行
 * 都扫一遍这个库的 media_files —— 2 万条目 10.6 秒(已知问题 #1 的"假死")。
 * schema v17 补了 (library_id, number) 复合索引, 但两种写法同时保留是对的:
 * 这里和 itemFilters() 里同一个条件必须同一种形状, 否则会各自漂移。
 */
function libraryClause(libraryId: number | undefined): { sql: string; params: unknown[] } {
  if (libraryId === undefined) return { sql: "", params: [] };
  return {
    sql: " and items.number in (select number from media_files where library_id = ? and number is not null)",
    params: [libraryId],
  };
}

/**
 * 缓存里没有海报的条目数。
 *
 * 刻意走 countItems 而不是另写一句 count: 界面上的「缺封面 N」和点进去的列表
 * 必须同口径(尤其"按库"这条), 分两处写迟早对不上。
 */
export function countMissingPoster(rt: Runtime, options: { libraryId?: number } = {}): number {
  return countItems(rt, { missing: "poster", libraryId: options.libraryId });
}

export function countPending(rt: Runtime, options: { libraryId?: number } = {}): number {
  const scope = libraryClause(options.libraryId);
  const row = rt.db.get<{ c: number }>(
    `select count(*) c from items where ${pendingWhere()} and scrape_attempts < ${MAX_SCRAPE_ATTEMPTS}${scope.sql}`,
    scope.params,
  );
  return row?.c ?? 0;
}

/** 已到重试上限、不再自动重试的条目数。 */
export function countExhausted(rt: Runtime, options: { libraryId?: number } = {}): number {
  const scope = libraryClause(options.libraryId);
  const row = rt.db.get<{ c: number }>(
    `select count(*) c from items where ${pendingWhere()} and scrape_attempts >= ${MAX_SCRAPE_ATTEMPTS}${scope.sql}`,
    scope.params,
  );
  return row?.c ?? 0;
}
