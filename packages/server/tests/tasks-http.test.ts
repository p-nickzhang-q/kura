import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLibrary,
  createTask,
  generateLanToken,
  openRuntime,
  withLongTaskLock,
  type ApiEvent,
  type Runtime,
} from "@kura/core";
import { EventHub } from "../src/events";
import { startKuraServer } from "../src/server";

/**
 * 服务端 P1 HTTP 层 (ADR 0028): 任务型写操作 + `/api/tasks` + SSE。
 * 真 listener + fetch, 不需要 Docker, 不依赖网络 (刮削/翻译都走"无事可做/缺凭据"的路)。
 */
const TOKEN = generateLanToken();
const VERSION = "9.9.9-p1";

function auth(route: string, token = TOKEN): string {
  const sep = route.includes("?") ? "&" : "?";
  return `${route}${sep}token=${encodeURIComponent(token)}`;
}

function postJson(base: string, route: string, body: unknown = {}, token = TOKEN): Promise<Response> {
  return fetch(`${base}${auth(route, token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 一个够用的 SSE 客户端: 收集 data 事件与注释行 (心跳), 支持等待与断开。 */
interface SseClient {
  res: Response;
  events: ApiEvent[];
  comments: string[];
  closed: boolean;
  close(): Promise<void>;
  waitFor(predicate: (events: ApiEvent[]) => boolean, timeoutMs?: number): Promise<boolean>;
  waitForComment(predicate: (comments: string[]) => boolean, timeoutMs?: number): Promise<boolean>;
}

async function openSse(url: string): Promise<SseClient> {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: ApiEvent[] = [];
  const comments: string[] = [];
  const client: SseClient = {
    res,
    events,
    comments,
    closed: false,
    async close() {
      if (client.closed) return;
      client.closed = true;
      try {
        await reader.cancel();
      } catch {
        // 已经断了
      }
      controller.abort();
      await pump.catch(() => undefined);
    },
    async waitFor(predicate, timeoutMs = 3000) {
      return waitUntil(() => predicate(events), timeoutMs, () => client.closed);
    },
    async waitForComment(predicate, timeoutMs = 3000) {
      return waitUntil(() => predicate(comments), timeoutMs, () => client.closed);
    },
  };
  const pump = (async () => {
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n\n");
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of frame.split("\n")) {
            if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)) as ApiEvent);
            else if (line.startsWith(":")) comments.push(line);
          }
          index = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // abort / 连接断开
    }
  })();
  return client;
}

async function waitUntil(check: () => boolean, timeoutMs: number, aborted: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    if (aborted()) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe("服务端 P1: /api/tasks / 任务写入口 / SSE", () => {
  let root: string;
  let dataDir: string;
  let rt: Runtime;
  let hub: EventHub;
  let info: Awaited<ReturnType<typeof startKuraServer>>;
  let base: string;
  let libraryId: number;
  const sseClients: SseClient[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-server-tasks-"));
    dataDir = join(root, "data");
    rt = await openRuntime({ dataDir });
    const movies = join(root, "movies");
    const library = createLibrary(rt.db, { name: "片库", root: movies, domain: "av" });
    libraryId = library.id;
    await mkdir(join(movies, "ABC-001"), { recursive: true });
    await writeFile(join(movies, "ABC-001", "ABC-001.mp4"), Buffer.alloc(128, 3));
    hub = new EventHub({ keepaliveMs: 30 });
    info = await startKuraServer(rt, { token: TOKEN, version: VERSION, port: 0, host: "127.0.0.1", events: hub });
    base = `http://127.0.0.1:${info.port}`;
  });

  afterEach(async () => {
    for (const client of sseClients.splice(0)) await client.close();
    await info.close();
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  test("新路由无 token / 错 token 一律 404 (先鉴权再路由)", async () => {
    const routes: [string, string][] = [
      ["GET", "/api/tasks"],
      ["GET", "/api/tasks/1"],
      ["GET", "/api/events"],
      ["POST", "/api/scan"],
      ["POST", "/api/scrape"],
      ["POST", "/api/scrape/cancel"],
      ["POST", "/api/nfo-sync"],
      ["POST", "/api/translate"],
      ["POST", "/api/translate/cancel"],
      ["POST", "/api/organize/preview"],
      ["POST", "/api/organize/apply"],
      ["POST", "/api/tasks/1/cancel"],
      ["POST", "/api/tasks/1/retry"],
    ];
    for (const [method, route] of routes) {
      const init: RequestInit = { method, ...(method === "POST" ? { body: "{}", headers: { "Content-Type": "application/json" } } : {}) };
      expect((await fetch(`${base}${route}`, init)).status).toBe(404);
      expect((await fetch(`${base}${auth(route, "wrong-token")}`, init)).status).toBe(404);
      // 错 Bearer 同样不能放行
      expect(
        (await fetch(`${base}${route}`, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: "Bearer wrong" } })).status,
      ).toBe(404);
    }
  });

  test("GET 绝不改库: 写端点对 GET 回 405 + Allow: POST; /api/tasks 对 POST 回 405", async () => {
    const before = rt.db.get<{ n: number }>("select (select count(*) from tasks) as n")?.n ?? 0;
    for (const route of [
      "/api/scan",
      "/api/scrape",
      "/api/scrape/cancel",
      "/api/nfo-sync",
      "/api/translate",
      "/api/translate/cancel",
      "/api/organize/preview",
      "/api/organize/apply",
      "/api/tasks/1/cancel",
      "/api/tasks/1/retry",
    ]) {
      const res = await fetch(`${base}${auth(route)}`);
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      await res.arrayBuffer();
    }
    const listPost = await fetch(`${base}${auth("/api/tasks")}`, { method: "POST", body: "{}" });
    expect(listPost.status).toBe(405);
    expect(listPost.headers.get("allow")).toBe("GET, HEAD");
    const detailPost = await fetch(`${base}${auth("/api/tasks/1")}`, { method: "POST", body: "{}" });
    expect(detailPost.status).toBe(405);
    expect((await fetch(`${base}${auth("/api/events")}`, { method: "POST", body: "{}" })).status).toBe(405);
    const after = rt.db.get<{ n: number }>("select (select count(*) from tasks) as n")?.n ?? 0;
    expect(after).toBe(before);
  });

  test("POST /api/scan 启动扫描: 真扫磁盘, 返回 ScanReport; Bearer 与 ?token= 都行", async () => {
    const res = await fetch(`${base}${auth("/api/scan")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ libraryId }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const report = (await res.json()) as { libraryId: number; root: string; counts: { added: number }; dryRun: boolean };
    expect(report.libraryId).toBe(libraryId);
    expect(report.counts.added).toBe(1);
    expect(report.dryRun).toBe(false);

    // Bearer 方式
    const viaBearer = await fetch(`${base}/api/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ libraryId }),
    });
    expect(viaBearer.status).toBe(200);
    expect(((await viaBearer.json()) as { counts: { added: number } }).counts.added).toBe(0);

    // 非法参数 / 不存在的库 / 非 JSON 请求体
    const bad = await postJson(base, "/api/scan", { libraryId: "abc" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code: string }).code).toBe("USAGE");
    const missing = await postJson(base, "/api/scan", { libraryId: 9999 });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { code: string }).code).toBe("NOT_FOUND");
    const notJson = await fetch(`${base}${auth("/api/scan")}`, { method: "POST", body: "not json" });
    expect(notJson.status).toBe(400);
  });

  test("桌面/另一个宿主同时抢锁: 后到的拿 409 + RETRYABLE (退出码 3)", async () => {
    const other = await openRuntime({ dataDir });
    try {
      await withLongTaskLock(other, "整理", async () => {
        const res = await postJson(base, "/api/scan", { libraryId });
        expect(res.status).toBe(409);
        const body = (await res.json()) as { code: string; exitCode: number; error: string };
        expect(body.code).toBe("RETRYABLE");
        expect(body.exitCode).toBe(3);
        expect(body.error).toContain("已有任务在进行");
        expect(body.error).not.toContain(TOKEN);
        await expect(res).resolves.toBeDefined;
      });
      // 锁释放后同一个请求成功
      const ok = await postJson(base, "/api/scan", { libraryId });
      expect(ok.status).toBe(200);
      await ok.arrayBuffer();
    } finally {
      other.close();
    }
  });

  test("/api/tasks 列表与详情 (含失败项) / 取消 / 重跑", async () => {
    const created = createTask(rt, { type: "nfo.sync", payload: { libraryId }, total: 2 });
    const dir = join(rt.paths.logDir, "tasks");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${String(created.id).padStart(6, "0")}-2026-02-02-task-nfo.sync.jsonl`),
      `${JSON.stringify({ at: "2026-02-02T00:00:00.000Z", event: "item", key: "ABC-001", ok: false, error: "写盘失败", index: 1 })}\n`,
      "utf8",
    );

    const list = await fetch(`${base}${auth("/api/tasks?limit=5")}`);
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { tasks: { id: number; type: string; status: string }[] };
    expect(listed.tasks.map((row) => row.id)).toEqual([created.id]);
    expect(listed.tasks[0]!.type).toBe("nfo.sync");

    const detail = await fetch(`${base}${auth(`/api/tasks/${created.id}`)}`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      task: { id: number; status: string };
      failures: { key: string; error: string; index: number }[];
    };
    expect(detailBody.task.id).toBe(created.id);
    expect(detailBody.failures).toEqual([{ key: "ABC-001", error: "写盘失败", index: 1 }]);
    expect((await fetch(`${base}${auth("/api/tasks/9999")}`)).status).toBe(404);
    expect((await fetch(`${base}${auth("/api/tasks/abc")}`)).status).toBe(400);

    // queued → 取消
    const queued = createTask(rt, { type: "scrape.pending", payload: {} });
    const cancel = await postJson(base, `/api/tasks/${queued.id}/cancel`, {});
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({ stopped: true, reason: null });
    // 已结束的任务再取消 → 400 USAGE
    const again = await postJson(base, `/api/tasks/${queued.id}/cancel`, {});
    expect(again.status).toBe(400);
    expect(((await again.json()) as { code: string }).code).toBe("USAGE");

    // 重跑 nfo.sync: 整批; onlyFailed 用 jsonl 里的失败番号
    rt.db.run("update tasks set status = 'done' where id = ?", [created.id]);
    const retry = await postJson(base, `/api/tasks/${created.id}/retry`, {});
    expect(retry.status).toBe(200);
    const retried = (await retry.json()) as { taskId: number; type: string; count: number };
    expect(retried.type).toBe("nfo.sync");
    expect(retried.taskId).not.toBe(created.id);

    const retryFailed = await postJson(base, `/api/tasks/${created.id}/retry`, { onlyFailed: true });
    expect(retryFailed.status).toBe(200);
    const retriedFailed = (await retryFailed.json()) as { taskId: number; type: string; count: number };
    expect(retriedFailed.count).toBe(1);
  });

  test("scrape / translate / nfo-sync / organize preview 的 HTTP 形状与错误码", async () => {
    // 没配 LLM: translate → 400 NEEDS_INPUT
    rt.settings = { ...rt.settings, translate: false, llm: { baseUrl: "", apiKey: "", model: "" } };
    const translate = await postJson(base, "/api/translate", { limit: 1 });
    expect(translate.status).toBe(400);
    const translateBody = (await translate.json()) as { code: string; exitCode: number };
    expect(translateBody.code).toBe("NEEDS_INPUT");
    expect(translateBody.exitCode).toBe(4);
    // body 里不得出现 token
    expect(JSON.stringify(translateBody)).not.toContain(TOKEN);

    // cancel 端点没有在跑的任务: cancelled=false
    expect(await (await postJson(base, "/api/scrape/cancel", {})).json()).toEqual({ cancelled: false });
    expect(await (await postJson(base, "/api/translate/cancel", {})).json()).toEqual({ cancelled: false });

    // scrape: 没有待刮条目 → 任务行 + 空报告 (离线, 不发任何网络请求)
    const scrape = await postJson(base, "/api/scrape", { limit: 2 });
    expect(scrape.status).toBe(200);
    const scrapeBody = (await scrape.json()) as { total: number; reports: unknown[]; cancelled: boolean; taskId: number };
    expect(scrapeBody.total).toBe(0);
    expect(scrapeBody.cancelled).toBe(false);
    expect(typeof scrapeBody.taskId).toBe("number");

    // nfo sync 干跑: 不留任务行
    const dry = await postJson(base, "/api/nfo-sync", { libraryId });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as { dryRun: boolean; scanned: number };
    expect(dryBody.dryRun).toBe(true);
    const dryTasks = (await (await fetch(`${base}${auth("/api/tasks?limit=50")}`)).json()) as { tasks: { type: string }[] };
    expect(dryTasks.tasks.some((row) => row.type === "nfo.sync")).toBe(false);

    // organize preview / apply 与桌面同源
    await postJson(base, "/api/scan", { libraryId });
    rt.db.run("update items set title = '标题', studio = 'S1' where number = 'ABC-001'");
    const preview = await postJson(base, "/api/organize/preview", { libraryId });
    expect(preview.status).toBe(200);
    const plan = (await preview.json()) as { plan: { entries: unknown[]; summary: { move: number } }; applied: unknown };
    expect(plan.applied).toBeNull();
    expect(plan.plan.summary.move).toBe(1);
  });

  test("POST /api/organize/apply 必须显式 confirm:true, 否则 400 且不动磁盘", async () => {
    await postJson(base, "/api/scan", { libraryId });
    rt.db.run("update items set title = '标题', studio = 'S1' where number = 'ABC-001'");

    const withoutConfirm = await postJson(base, "/api/organize/apply", { libraryId });
    expect(withoutConfirm.status).toBe(400);
    const body = (await withoutConfirm.json()) as { code: string; error: string };
    expect(body.code).toBe("USAGE");
    expect(body.error).toContain("confirm");
    // 没有建任务行, 文件也没动
    const tasksBefore = (await (await fetch(`${base}${auth("/api/tasks?limit=50")}`)).json()) as { tasks: { type: string }[] };
    expect(tasksBefore.tasks.length).toBe(0);
    expect(await Bun.file(join(root, "movies", "ABC-001", "ABC-001.mp4")).exists()).toBe(true);

    // confirm 不是 true (字符串 / false) 也拒绝
    expect((await postJson(base, "/api/organize/apply", { libraryId, confirm: "true" })).status).toBe(400);
    expect((await postJson(base, "/api/organize/apply", { libraryId, confirm: false })).status).toBe(400);

    // 带 confirm:true 才真的执行, 返回 report + taskId
    const applied = await postJson(base, "/api/organize/apply", { libraryId, confirm: true });
    expect(applied.status).toBe(200);
    const report = (await applied.json()) as { taskId: number; plan: { summary: { move: number } }; skipped?: boolean };
    expect(typeof report.taskId).toBe("number");
    expect(report.plan.summary.move).toBe(1);
    const task = rt.db.get<{ type: string; status: string }>("select type, status from tasks where id = ?", [report.taskId]);
    expect(task).toEqual({ type: "organize", status: "done" });
  });

  test("GET /api/events: 无 token 404; 带 token 收到 {channel,payload} 业务事件与心跳", async () => {
    const client = await openSse(`${base}${auth("/api/events")}`);
    sseClients.push(client);
    expect(client.res.status).toBe(200);
    expect(client.res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(client.res.headers.get("cache-control")).toBe("no-store");
    expect(client.res.headers.get("x-accel-buffering")).toBe("no");
    expect(client.res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await client.waitForComment((comments) => comments.some((line) => line.includes("connected")))).toBe(true);
    expect(await waitUntil(() => hub.clientCount === 1, 2000, () => client.closed)).toBe(true);

    // 心跳: 注释行 `: keepalive`
    expect(await client.waitForComment((comments) => comments.some((line) => line.includes("keepalive")))).toBe(true);

    // 触发一次真扫描: 事件按 {channel, payload} 推给 SSE, channel 是现有的 scan:event
    const scan = await postJson(base, "/api/scan", { libraryId });
    expect(scan.status).toBe(200);
    await scan.arrayBuffer();
    expect(
      await client.waitFor((events) =>
        events.some((event) => event.channel === "scan:event" && (event.payload as { type?: string }).type === "file.added"),
      ),
    ).toBe(true);
    const added = client.events.find((event) => event.channel === "scan:event")!;
    expect(Object.keys(added).sort()).toEqual(["channel", "payload"]);
    expect(JSON.stringify(client.events)).not.toContain(TOKEN);
  });

  test("SSE 断连清理: 连接断开后 hub 里不留客户端, 服务端口照常关闭", async () => {
    const first = await openSse(`${base}${auth("/api/events")}`);
    const second = await openSse(`${base}/api/events?token=${encodeURIComponent(TOKEN)}`);
    sseClients.push(first, second);
    expect(await waitUntil(() => hub.clientCount === 2, 2000, () => false)).toBe(true);

    await first.close();
    expect(await waitUntil(() => hub.clientCount === 1, 2000, () => false)).toBe(true);
    await second.close();
    expect(await waitUntil(() => hub.clientCount === 0, 2000, () => false)).toBe(true);
  });

  test("SSE 不靠内存补状态: 断线重连后从 /api/tasks 取快照", async () => {
    const client = await openSse(`${base}${auth("/api/events")}`);
    sseClients.push(client);
    expect(await waitUntil(() => hub.clientCount === 1, 2000, () => false)).toBe(true);

    // 真写盘同步: 留一条可查的任务行
    const applied = await postJson(base, "/api/nfo-sync", { libraryId, apply: true });
    expect(applied.status).toBe(200);
    await applied.arrayBuffer();

    // 断开 SSE 再重连 (模拟断线)
    await client.close();
    expect(await waitUntil(() => hub.clientCount === 0, 2000, () => false)).toBe(true);
    const reconnected = await openSse(`${base}${auth("/api/events")}`);
    sseClients.push(reconnected);

    // 重连后不必等事件: /api/tasks 就是状态真源
    const list = (await (await fetch(`${base}${auth("/api/tasks?limit=5")}`)).json()) as {
      tasks: { id: number; type: string; status: string }[];
    };
    expect(list.tasks.length).toBe(1);
    expect(list.tasks[0]!.type).toBe("nfo.sync");
    expect(list.tasks[0]!.status).toBe("done");
  });
});
