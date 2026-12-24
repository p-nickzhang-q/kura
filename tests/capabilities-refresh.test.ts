import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { refreshCapabilities } from "../apps/desktop/src/api/capabilities";
import { createHttpApi } from "../apps/desktop/src/api/http";
import { createIpcApi } from "../apps/desktop/src/api/ipc";

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
}

const STALE = {
  ffmpeg: true,
  ffprobe: true,
  transcode: true,
  revealInFolder: false,
  organizeAvailable: false,
  organizeReason: "还没有媒体库",
};
const FRESH = { ...STALE, organizeAvailable: true, organizeReason: null };

describe("库变更后刷新能力位", () => {
  test("http 传输每次都重新请求 /api/capabilities, 不缓存旧值", async () => {
    const calls: string[] = [];
    const answers = [STALE, FRESH];
    const api = createHttpApi({
      token: "tok",
      baseUrl: "http://nas:48620",
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        return jsonResponse(answers.shift() ?? FRESH);
      }) as typeof fetch,
    });

    const first = await refreshCapabilities(api);
    expect(first?.organizeAvailable).toBe(false);
    expect(first?.organizeReason).toBe("还没有媒体库");

    const second = await refreshCapabilities(api);
    expect(second?.organizeAvailable).toBe(true);
    expect(second?.organizeReason).toBeNull();
    expect(calls.filter((url) => url.endsWith("/api/capabilities"))).toHaveLength(2);
  });

  test("ipc 传输同样通过 api.capabilities() 刷新, 返回桌面能力位", async () => {
    const bridge = new Proxy(
      {},
      {
        get: () => () => Promise.resolve({}),
      },
    ) as unknown as KuraBridge;
    const api = createIpcApi(bridge);
    expect(api.transport).toBe("ipc");
    const caps = await refreshCapabilities(api);
    expect(caps?.revealInFolder).toBe(true);
    expect(caps?.organizeAvailable).toBe(true);
    expect(caps?.organizeReason).toBeNull();
  });

  test("刷新失败返回 null, 让界面保留旧值而不抛错", async () => {
    const api = createHttpApi({
      token: "tok",
      baseUrl: "http://nas:48620",
      fetchImpl: (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(refreshCapabilities(api)).resolves.toBeNull();
  });

  test("App.vue 的全量刷新包含能力位刷新, 库变更都走 refreshAll", () => {
    const app = readFileSync(join(import.meta.dir, "..", "apps/desktop/src/App.vue"), "utf8");
    const refreshAll = app.slice(app.indexOf("async function refreshAll"), app.indexOf("async function refreshTodo"));
    expect(refreshAll).toContain("refreshCapabilities(api)");
    expect(refreshAll).toContain("if (nextCaps) caps.value = nextCaps");

    const libraryMutations = ["finishAddLibrary", "removeLibrary", "commitRename", "relocateLibraryTo", "repairPaths"];
    for (const name of libraryMutations) {
      const start = app.indexOf(`async function ${name}`);
      expect(start).toBeGreaterThan(-1);
      const next = app.indexOf("\nasync function ", start + 1);
      const body = app.slice(start, next === -1 ? undefined : next);
      expect(body).toContain("refreshAll()");
    }
  });
});
