import { describe, expect, test } from "bun:test";
import { createHttpApi, KuraHttpError } from "../apps/desktop/src/api/http";
import type { KuraEventSourceLike } from "../apps/desktop/src/api/http";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

interface Recorded {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown> | undefined;
}

function recordingFetch(
  respond: (record: Recorded) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const record: Recorded = {
      url: String(input),
      method: (init?.method ?? "GET").toUpperCase(),
      authorization: headers.Authorization ?? headers.authorization ?? null,
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined,
    };
    calls.push(record);
    return respond(record);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

class FakeEventSource implements KuraEventSourceLike {
  static urls: string[] = [];
  readonly listeners = new Map<string, Set<(event: { data?: string }) => void>>();
  closed = false;
  constructor(url: string) {
    FakeEventSource.urls.push(url);
  }
  addEventListener(type: string, listener: (event: { data?: string }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event: { data?: string }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  close(): void {
    this.closed = true;
  }
  emit(data: string): void {
    for (const listener of [...(this.listeners.get("message") ?? [])]) listener({ data });
  }
}

describe("KuraApi http 实现 (ADR 0017 P3)", () => {
  test("API 请求用 Bearer 头且 URL 不带 token; 错误信息不泄漏 token", async () => {
    const secret = "super-secret-token-value";
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse([], 200));
    const api = createHttpApi({ token: secret, baseUrl: "http://nas:48620/", fetchImpl });

    await api.libraries();
    expect(calls[0]!.url).toBe("http://nas:48620/api/libraries");
    expect(calls[0]!.url).not.toContain(secret);
    expect(calls[0]!.authorization).toBe(`Bearer ${secret}`);

    const failing = createHttpApi({
      token: secret,
      baseUrl: "http://nas:48620",
      fetchImpl: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    await expect(failing.libraries()).rejects.toThrow(KuraHttpError);
    try {
      await failing.libraries();
    } catch (err) {
      const typed = err as KuraHttpError;
      expect(typed.status).toBe(404);
      expect(typed.message).toContain("404");
      expect(typed.message).not.toContain(secret);
    }

    const serverErr = createHttpApi({
      token: secret,
      baseUrl: "http://nas:48620",
      fetchImpl: (async () =>
        jsonResponse({ error: "未配置 LLM", code: "NEEDS_INPUT", exitCode: 4 }, 400)) as unknown as typeof fetch,
    });
    try {
      await serverErr.testLlm();
      throw new Error("should fail");
    } catch (err) {
      const typed = err as KuraHttpError;
      expect(typed.status).toBe(400);
      expect(typed.code).toBe("NEEDS_INPUT");
      expect(typed.exitCode).toBe(4);
      expect(typed.message).toBe("未配置 LLM");
      expect(typed.message).not.toContain(secret);
    }
  });

  test("imageUrl 把后端返回的图片地址收敛成带 token 的 /api/image 或 /api/resource", () => {
    const api = createHttpApi({ token: "tok en/+", baseUrl: "http://nas:48620", fetchImpl: (async () => jsonResponse({})) as typeof fetch });
    expect(api.imageUrl(null)).toBeNull();
    expect(api.imageUrl(undefined)).toBeNull();
    expect(api.imageUrl("/api/image?key=ABC-001&kind=cover")).toBe(
      `/api/image?key=ABC-001&kind=cover&token=${encodeURIComponent("tok en/+")}`,
    );
    expect(api.imageUrl("kura-res://local/abcdef12.jpg?v=3")).toBe(
      `/api/resource?name=abcdef12.jpg&token=${encodeURIComponent("tok en/+")}`,
    );
    expect(api.imageUrl("data:image/png;base64,AAA")).toBe("data:image/png;base64,AAA");
  });

  test("写操作两步: relocateLibrary 先干跑再 confirm:true; 拒绝确认则不改", async () => {
    const dry = { library: "片库", from: "/old", to: "/new", moved: 2, missing: 0, missingSample: [], applied: false };
    const applied = { ...dry, applied: true };
    let confirmCalls = 0;
    const { fetchImpl, calls } = recordingFetch((record) => jsonResponse(record.body?.apply === true ? applied : dry));
    const api = createHttpApi({
      token: "t",
      baseUrl: "http://nas",
      fetchImpl,
      confirm: () => {
        confirmCalls += 1;
        return true;
      },
    });
    const result = await api.relocateLibrary(3, "/new");
    expect(confirmCalls).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toEqual({ libraryId: 3, root: "/new" });
    expect(calls[1]!.body).toEqual({ libraryId: 3, root: "/new", apply: true, confirm: true });
    expect(result.applied).toBe(true);
    expect(result.cancelled).toBe(false);

    // 取消确认: 只发干跑, 不写
    const denied = recordingFetch((record) => jsonResponse(record.body?.apply === true ? applied : dry));
    const apiDenied = createHttpApi({
      token: "t",
      baseUrl: "http://nas",
      fetchImpl: denied.fetchImpl,
      confirm: () => false,
    });
    const cancelled = await apiDenied.relocateLibrary(3, "/new");
    expect(denied.calls).toHaveLength(1);
    expect(cancelled.applied).toBe(false);
    expect(cancelled.cancelled).toBe(false);
  });

  test("写操作两步: repairPaths / recoverNfo 干跑后 confirm:true, 无活时不弹确认", async () => {
    const dryRepair = { dryRun: true, repaired: [{ from: "/a", to: "/b", key: "K", orphanNfo: null }], missing: [], ambiguous: [], applied: false };
    const repairCalls: Record<string, unknown>[] = [];
    let confirmCount = 0;
    const repairApi = createHttpApi({
      token: "t",
      baseUrl: "http://nas",
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        repairCalls.push(body);
        return jsonResponse(body.apply === true ? { ...dryRepair, applied: true } : dryRepair);
      }) as typeof fetch,
      confirm: () => {
        confirmCount += 1;
        return true;
      },
    });
    const repaired = await repairApi.repairPaths(1);
    expect(confirmCount).toBe(1);
    expect(repairCalls).toEqual([
      { libraryId: 1 },
      { libraryId: 1, apply: true, confirm: true },
    ]);
    expect(repaired.applied).toBe(true);

    // 没有旧路径 → 不弹确认也不 apply
    const cleanApi = createHttpApi({
      token: "t",
      baseUrl: "http://nas",
      fetchImpl: (async () => jsonResponse({ dryRun: true, repaired: [], missing: [], ambiguous: [], applied: false })) as typeof fetch,
      confirm: () => {
        throw new Error("不应弹确认");
      },
    });
    const clean = await cleanApi.repairPaths(1);
    expect(clean.applied).toBe(false);

    const dryNfo = {
      libraryId: 2,
      dryRun: true,
      shows: 1,
      movies: 0,
      files: 3,
      locals: 0,
      noTmdbId: [],
      confirmed: false,
      done: [],
    };
    const nfoCalls: Record<string, unknown>[] = [];
    const nfoApi = createHttpApi({
      token: "t",
      baseUrl: "http://nas",
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        nfoCalls.push(body);
        return jsonResponse(body.apply === true ? { ...dryNfo, dryRun: false, confirmed: true } : dryNfo);
      }) as typeof fetch,
      confirm: () => true,
    });
    const recovered = await nfoApi.recoverNfo(2, true);
    expect(nfoCalls).toEqual([
      { libraryId: 2 },
      { libraryId: 2, apply: true, confirm: true },
    ]);
    expect(recovered.confirmed).toBe(true);
    // apply 不传 = 只干跑
    const previewOnly = await nfoApi.recoverNfo(2, false);
    expect(previewOnly.confirmed).toBe(false);
  });

  test("其余写路由带 confirm:true 或按约定形状 (organize/remove/cleanup)", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ ok: true }));
    const api = createHttpApi({ token: "t", baseUrl: "http://nas", fetchImpl });
    await api.organizeApply(5);
    expect(calls.at(-1)!.body).toEqual({ libraryId: 5, confirm: true });
    await api.removeLibrary(5);
    expect(calls.at(-1)!.body).toEqual({ libraryId: 5, confirm: true });
    await api.cleanupLibrary(5, false);
    expect(calls.at(-1)!.body).toEqual({ libraryId: 5, apply: false });
    await api.cleanupLibrary(5, true);
    expect(calls.at(-1)!.body).toEqual({ libraryId: 5, apply: true, confirm: true });
    await api.addLibrary("video", "/nas/video");
    expect(calls.at(-1)!.body).toEqual({ root: "/nas/video", domain: "video" });
    await api.scan(5, { force: true });
    expect(calls.at(-1)!.body).toEqual({ libraryId: 5, force: true });
    await api.retryTask(9, true);
    expect(calls.at(-1)!.url).toBe("http://nas/api/tasks/9/retry");
    expect(calls.at(-1)!.body).toEqual({ onlyFailed: true });
    await api.taskFailures(9, 50);
    expect(calls.at(-1)!.url).toBe("http://nas/api/tasks/9/failures?limit=50");
    await api.fsList("/nas/video");
    expect(calls.at(-1)!.method).toBe("GET");
    expect(calls.at(-1)!.url).toBe("http://nas/api/fs/list?path=%2Fnas%2Fvideo");
  });

  test("SSE: 7 个业务通道共享一条 EventSource, 按 channel 分发; window:state 不进 SSE", () => {
    FakeEventSource.urls = [];
    const sources: FakeEventSource[] = [];
    const api = createHttpApi({
      token: "sse-secret",
      baseUrl: "http://nas:48620",
      fetchImpl: (async () => jsonResponse({})) as typeof fetch,
      eventSourceImpl: (url) => {
        const source = new FakeEventSource(url);
        sources.push(source);
        return source;
      },
    });

    let windowStateCalls = 0;
    const offWindow = api.onWindowState(() => {
      windowStateCalls += 1;
    });
    expect(sources).toHaveLength(0);
    offWindow();

    const scans: unknown[] = [];
    const suggests: unknown[] = [];
    const offScan = api.onScanEvent((event) => scans.push(event));
    const offSuggest = api.onSuggestProgress((update) => suggests.push(update));
    expect(sources).toHaveLength(1);
    expect(sources[0]!.listeners.get("message")?.size).toBe(1);
    expect(FakeEventSource.urls).toEqual([`http://nas:48620/api/events?token=sse-secret`]);

    sources[0]!.emit(JSON.stringify({ channel: "scan:event", payload: { type: "file.added", path: "/a.mp4" } }));
    sources[0]!.emit(JSON.stringify({ channel: "suggest:progress", payload: { index: 1, total: 2, dir: "/d" } }));
    sources[0]!.emit("not json");
    sources[0]!.emit(JSON.stringify({ channel: "window:state", payload: { maximized: true } }));
    expect(scans).toEqual([{ type: "file.added", path: "/a.mp4" }]);
    expect(suggests).toEqual([{ index: 1, total: 2, dir: "/d" }]);
    expect(windowStateCalls).toBe(0);

    offScan();
    expect(sources[0]!.closed).toBe(false);
    offSuggest();
    expect(sources[0]!.closed).toBe(true);
    // 再订阅一个通道会开新流
    const offScrape = api.onScrapeProgress(() => undefined);
    expect(sources).toHaveLength(2);
    offScrape();
    expect(sources[1]!.closed).toBe(true);
  });

  test("浏览器本地 no-op: 窗口控制/lanplay 状态不报错; openDataDir/revealFile 走 501 路由", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ error: "桌面专属", code: "DESKTOP_ONLY", exitCode: 4 }, 501));
    const api = createHttpApi({ token: "t", baseUrl: "http://nas", fetchImpl });
    expect(api.transport).toBe("http");
    await expect(api.minimizeWindow()).resolves.toBeUndefined();
    await expect(api.toggleMaximizeWindow()).resolves.toBe(false);
    await expect(api.isWindowMaximized()).resolves.toBe(false);
    expect((await api.lanPlayStatus()).running).toBe(true);

    await expect(api.openDataDir()).rejects.toMatchObject({ status: 501, code: "DESKTOP_ONLY" });
    expect(calls.at(-1)!.url).toBe("http://nas/api/data/open");
    await expect(api.revealFile("/a.mp4")).rejects.toMatchObject({ status: 501 });
  });
});
