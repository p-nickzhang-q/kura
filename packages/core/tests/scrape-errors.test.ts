import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, EXIT } from "../src/exit";
import { openRuntime, type Runtime } from "../src/runtime";
import { HttpClient } from "../src/net/http";
import { createRegistry, sourceAvailability, type Source } from "../src/sources";
import { createDmmSource } from "../src/sources/dmm";
import { scrape, scrapeKeysTask } from "../src/tasks/scrape";
import { taskFailures } from "../src/tasks/queue";

let root: string;
let rt: Runtime;
const key = { value: "ZZZZ-99999", number: "ZZZZ-99999", contentType: "censored" as const };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-errors-"));
  rt = await openRuntime({ dataDir: root });
});
afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

function source(id: string, fetch: Source["fetch"]): Source {
  return { id, label: id, status: "ready", contentTypes: "all", requirements: () => [], fetch };
}
const unconfiguredDmm = () => createDmmSource(new HttpClient(), {});
async function failure(sources: Source[], override?: string[]): Promise<AppError> {
  try {
    await scrape(rt, { key, registry: createRegistry(sources), sources: override, dryRun: true });
    throw new Error("应当刮削失败");
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return err as AppError;
  }
}

describe("刮削失败诊断", () => {
  test("来源可用性区分已实现、未配置与未实现", () => {
    const dmm = unconfiguredDmm();
    expect(dmm.status).toBe("ready");
    expect(sourceAvailability(dmm)).toEqual({ status: "missing-config", missing: ["KURA_DMM_API_ID", "KURA_DMM_AFFILIATE_ID"] });
    expect(sourceAvailability(createDmmSource(new HttpClient(), { apiId: "test", affiliateId: "test" }))).toEqual({ status: "ready", missing: [] });
    expect(sourceAvailability({ ...source("todo", async () => null), status: "todo" }).status).toBe("todo");
  });

  test("默认路由跳过未配置 DMM, 查无记录仍是 NOT_FOUND", async () => {
    const err = await failure([unconfiguredDmm(), source("javbus", async () => null), source("javdb", async () => null)]);
    expect(err.exitCode).toBe(EXIT.NOT_FOUND);
    expect(err.message).toContain("来源里没有这个番号");
    expect(err.message).not.toContain("DMM 缺少凭据");
  });

  test("网络失败不会被未配置 DMM 遮盖, 各来源原因完整显示", async () => {
    const err = await failure([
      unconfiguredDmm(),
      source("javbus", async () => { throw new AppError("连接失败", EXIT.RETRYABLE); }),
      source("javdb", async () => { throw new AppError("请求超时", EXIT.RETRYABLE); }),
    ]);
    expect(err.exitCode).toBe(EXIT.RETRYABLE);
    expect(err.message).toContain("javbus(RETRYABLE: 连接失败)");
    expect(err.message).toContain("javdb(RETRYABLE: 请求超时)");
    expect(err.message).not.toContain("DMM 缺少凭据");
  });

  test("登录阻断与网络错误并存时都展示, 保留可重试语义", async () => {
    const err = await failure([
      source("javbus", async () => { throw new AppError("连接失败", EXIT.RETRYABLE); }),
      source("javdb", async () => { throw new AppError("需要登录", EXIT.NEEDS_INPUT); }),
    ]);
    expect(err.exitCode).toBe(EXIT.RETRYABLE);
    expect(err.message).toContain("javbus(RETRYABLE: 连接失败)");
    expect(err.message).toContain("javdb(NEEDS_INPUT: 需要登录)");
  });

  test("部分查无记录、部分失败不谎报番号不存在", async () => {
    const err = await failure([
      source("javbus", async () => null),
      source("javdb", async () => { throw new AppError("需要登录", EXIT.NEEDS_INPUT); }),
    ]);
    expect(err.exitCode).toBe(EXIT.NEEDS_INPUT);
    expect(err.message).toContain("javdb(NEEDS_INPUT: 需要登录)");
    expect(err.message).toContain("javbus(NOT_FOUND)");
    expect(err.message).not.toContain("来源里没有这个番号");
  });

  test("显式只用 DMM 时仍提示缺哪些配置, 不发网络请求", async () => {
    const err = await failure([unconfiguredDmm()], ["dmm"]);
    expect(err.exitCode).toBe(EXIT.NEEDS_INPUT);
    expect(err.message).toContain("dmm");
    expect(err.message).toContain("KURA_DMM_API_ID");
    expect(err.message).toContain("KURA_DMM_AFFILIATE_ID");
  });

  test("正常来源成功时未配置 DMM 只记为跳过, 不记失败", async () => {
    const report = await scrape(rt, {
      key, dryRun: true,
      registry: createRegistry([unconfiguredDmm(), source("javbus", async () => ({ title: "离线标题", plot: "离线简介" }))]),
    });
    expect(report.route).toEqual(["javbus"]);
    expect(report.skipped).toEqual(["dmm"]);
    expect(report.failures).toEqual([]);
  });

  test("所有默认来源都缺配置时列明配置项而非报查无记录", async () => {
    const err = await failure([unconfiguredDmm()]);
    expect(err.exitCode).toBe(EXIT.NEEDS_INPUT);
    expect(err.message).toContain("没有可用来源");
    expect(err.message).toContain("KURA_DMM_API_ID");
  });

  test("缺配置的默认源不会调用 fetch", async () => {
    let called = false;
    const dmm = { ...unconfiguredDmm(), fetch: async () => { called = true; return null; } };
    await failure([dmm, source("javbus", async () => null)]);
    expect(called).toBe(false);
  });

  test("简介补缺也跳过缺配置的来源", async () => {
    let called = false;
    const fallback: Source = {
      ...source("jav321", async () => { called = true; return { plot: "不应请求" }; }),
      requirements: () => ["TEST_KEY"],
    };
    const report = await scrape(rt, { key, dryRun: true, registry: createRegistry([
      source("javbus", async () => ({ title: "离线标题" })), fallback,
    ]) });
    expect(called).toBe(false);
    expect(report.route).toEqual(["javbus"]);
  });

  test("任务返回与失败日志保留所有来源原因", async () => {
    const { result } = await scrapeKeysTask(rt, {
      keys: [key.value], saveImages: false,
      registry: createRegistry([
        unconfiguredDmm(),
        source("javbus", async () => { throw new AppError("连接失败", EXIT.RETRYABLE); }),
        source("javdb", async () => { throw new AppError("需要登录", EXIT.NEEDS_INPUT); }),
      ]),
    }, new AbortController().signal);
    expect(result?.reports[0]?.error).toContain("javbus(RETRYABLE: 连接失败)");
    expect(result?.reports[0]?.error).toContain("javdb(NEEDS_INPUT: 需要登录)");
    const failures = taskFailures(rt, result!.taskId);
    expect(failures[0]?.error).toBe(result?.reports[0]?.error);
  });

  test("非 AppError 也标明来源和错误类型", async () => {
    const err = await failure([source("javbus", async () => { throw new Error("boom"); })]);
    expect(err.message).toContain("javbus(INTERNAL: boom)");
  });
});
