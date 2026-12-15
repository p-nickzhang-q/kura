import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRuntime, type Runtime } from "../src/runtime";
import { createRegistry, type Source } from "../src/sources";
import { scrape, scrapePending } from "../src/tasks/scrape";
import { normalizeScrapeConcurrency } from "../src/config";

let root: string;
let rt: Runtime;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-speed-"));
  rt = await openRuntime({ dataDir: root });
});
afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

function source(id: string, fetch: Source["fetch"], extra: Partial<Source> = {}): Source {
  return { id, label: id, status: "ready", contentTypes: "all", requirements: () => [], fetch, ...extra };
}
const key = (n: string) => ({ value: n, number: n, contentType: "censored" as const });

describe("补简介不再等主路由跑完", () => {
  test("路由里的源都不返回简介时, jav321 与主路由同时发出", async () => {
    // 主路由的源卡在自己手里: 只有它放行, 才会 resolve
    let releaseMain!: () => void;
    const mainGate = new Promise<void>((resolve) => {
      releaseMain = resolve;
    });
    const events: string[] = [];
    const slowMain = source(
      "javbus",
      async () => {
        events.push("javbus:start");
        await mainGate;
        events.push("javbus:end");
        return { title: "标题" };
      },
      { providesPlot: false },
    );
    const fallback = source("jav321", async () => {
      events.push("jav321");
      return { plot: "简介" };
    });

    const pending = scrape(rt, {
      key: key("ABC-001"),
      registry: createRegistry([slowMain, fallback]),
      // 不传 sources: 走默认路由语义 (sources 显式点名时不提前并发)
      saveImages: false,
    });
    // 主路由还卡着的时候, 补简介那次请求就该已经发出去了
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toContain("jav321");
    expect(events).not.toContain("javbus:end");

    releaseMain();
    const report = await pending;
    expect(report.route).toEqual(["javbus", "jav321"]);
    // 两条记录合起来: 标题来自 javbus, 简介来自 jav321
    expect(rt.db.get<{ title: string; plot: string }>("select title, plot from items where number = 'ABC-001'")).toEqual({
      title: "标题",
      plot: "简介",
    });
  });

  test("路由里有能返回简介的源时, 不提前打补缺请求", async () => {
    const events: string[] = [];
    const withPlot = source("dmm", async () => {
      events.push("dmm");
      return { title: "标题", plot: "dmm 的简介" };
    });
    const fallback = source("jav321", async () => {
      events.push("jav321");
      return { plot: "补的简介" };
    });

    const report = await scrape(rt, {
      key: key("ABC-002"),
      registry: createRegistry([withPlot, fallback]),
      saveImages: false,
    });
    expect(report.route).toEqual(["dmm"]);
    expect(events).toEqual(["dmm"]);
  });
});

describe("批量刮削并发", () => {
  test("concurrency=3 时三条同时在跑, 报出的序号是完成顺序", async () => {
    const numbers = ["ABC-101", "ABC-102", "ABC-103", "ABC-104"];
    for (const number of numbers) {
      rt.db.run("insert into items (number, content_type, domain, field_sources) values (?, 'censored', 'av', '{}')", [number]);
    }
    let inFlight = 0;
    let peak = 0;
    const slow = source("javbus", async (k) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      return { title: `标题 ${k.value}` };
    });

    const seen: number[] = [];
    const result = await scrapePending(rt, {
      registry: createRegistry([slow]),
      limit: 4,
      concurrency: 3,
      saveImages: false,
      onProgress: (progress) => {
        if (progress.index > 0) seen.push(progress.index);
      },
    });

    // 并发真的发生: 串行时 peak 永远是 1
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(result.reports.length).toBe(4);
    // 序号 1..4 各报一次, 不重不漏
    expect([...seen].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  test("默认 concurrency 是 1: 不传就还是串行", async () => {
    rt.db.run("insert into items (number, content_type, domain, field_sources) values ('ABC-201', 'censored', 'av', '{}')");
    rt.db.run("insert into items (number, content_type, domain, field_sources) values ('ABC-202', 'censored', 'av', '{}')");
    let inFlight = 0;
    let peak = 0;
    const slow = source("javbus", async (k) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      return { title: `标题 ${k.value}` };
    });
    await scrapePending(rt, { registry: createRegistry([slow]), limit: 2, saveImages: false });
    expect(peak).toBe(1);
  });

  test("取消后不再开工剩下的条目", async () => {
    for (const number of ["ABC-301", "ABC-302", "ABC-303", "ABC-304", "ABC-305"]) {
      rt.db.run("insert into items (number, content_type, domain, field_sources) values (?, 'censored', 'av', '{}')", [number]);
    }
    const controller = new AbortController();
    let calls = 0;
    const slow = source("javbus", async (k) => {
      calls++;
      if (calls === 1) controller.abort();
      return { title: `标题 ${k.value}` };
    });

    const result = await scrapePending(rt, {
      registry: createRegistry([slow]),
      limit: 5,
      concurrency: 2,
      saveImages: false,
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(result.reports.length).toBeLessThan(5);
  });
});

describe("并发设置值", () => {
  test("手写的数字被收进 1..8, 非法值退回默认 3", () => {
    expect(normalizeScrapeConcurrency(undefined)).toBe(3);
    expect(normalizeScrapeConcurrency("abc")).toBe(3);
    expect(normalizeScrapeConcurrency(0)).toBe(1);
    expect(normalizeScrapeConcurrency(-5)).toBe(1);
    expect(normalizeScrapeConcurrency(100)).toBe(8);
    expect(normalizeScrapeConcurrency(2.9)).toBe(2);
  });

  test("配置里没这一项时按 3 加载", () => {
    expect(rt.settings.scrapeConcurrency).toBe(3);
  });
});
