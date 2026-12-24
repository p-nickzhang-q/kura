import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HttpClient,
  httpFor,
  llmTestApi,
  openRuntime,
  probeTcpUrl,
  proxyTestApi,
  resetProxyCache,
  type Runtime,
} from "../src/index";

/**
 * 服务端/CLI 默认依赖的代理解析 (离线):
 *  - 配置里的 proxy 与 KURA_PROXY 都会被默认 HttpClient 使用 (KURA_PROXY 优先);
 *  - llm / dmm / tmdb / proxy 自检都走同一套 httpFor / resolveProxy;
 *  - Node 下 auto 的 TCP 探活可用, 不依赖 Bun 的 fetch({proxy})。
 */

const seen: { url: string; method: string }[] = [];

const proxyServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    seen.push({ url: request.url, method: request.method });
    if (url.pathname.endsWith("/chat/completions")) {
      return Response.json({ choices: [{ message: { content: "代理中的翻译" } }] });
    }
    return Response.json({ ok: true, host: url.host, path: url.pathname });
  },
});

afterAll(() => proxyServer.stop(true));

const proxyUrl = `http://127.0.0.1:${proxyServer.port}`;

let root: string;
let rt: Runtime;

beforeEach(async () => {
  seen.length = 0;
  resetProxyCache();
  root = await mkdtemp(join(tmpdir(), "kura-proxy-"));
  rt = await openRuntime({ dataDir: join(root, "data") });
});

afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

describe("默认 HttpClient 按配置/环境变量走代理", () => {
  test("config.json 的 proxy 生效: 请求真的被送到本地假代理", async () => {
    rt.settings = { ...rt.settings, proxy: `127.0.0.1:${proxyServer.port}` };
    const payload = await httpFor(rt).getJson<{ host: string }>("http://scrape.example.test/a");
    expect(payload.host).toBe("scrape.example.test");
    expect(seen.at(-1)).toMatchObject({ url: "http://scrape.example.test:80/a", method: "GET" });
  });

  test("KURA_PROXY 覆盖配置文件里的 proxy", async () => {
    const saved = process.env.KURA_PROXY;
    process.env.KURA_PROXY = proxyUrl;
    try {
      rt.settings = { ...rt.settings, proxy: "http://127.0.0.1:1" };
      const payload = await httpFor(rt).getJson<{ ok: boolean }>("http://env.example.test/b");
      expect(payload.ok).toBe(true);
      expect(seen.at(-1)?.url).toBe("http://env.example.test:80/b");
    } finally {
      if (saved === undefined) delete process.env.KURA_PROXY;
      else process.env.KURA_PROXY = saved;
    }
  });

  test("withThrottle 保留代理解析 (翻译走 withThrottle(0) 不绕开代理)", async () => {
    rt.settings = { ...rt.settings, proxy: proxyUrl };
    const http = httpFor(rt).withThrottle(0);
    await http.getJson("http://throttle.example.test/c");
    expect(seen.at(-1)?.url).toBe("http://throttle.example.test:80/c");
  });

  test("llm:test 默认路径同样走配置代理", async () => {
    rt.settings = {
      ...rt.settings,
      proxy: proxyUrl,
      llm: { baseUrl: "http://llm.example.test/v1", apiKey: "k", model: "m" },
      translate: true,
    };
    const result = (await llmTestApi(rt)) as unknown as { ok: boolean; sample: string };
    expect(result.ok).toBe(true);
    expect(result.sample).toBe("代理中的翻译");
    expect(seen.at(-1)?.url).toBe("http://llm.example.test:80/v1/chat/completions");
  });

  test("宿主注入 deps.http 时优先使用注入实现 (桌面 Chromium 栈不变)", async () => {
    const fetchImpl = async (url: string) => Response.json({ injected: true, url });
    const injected = new HttpClient({ fetchImpl });
    expect(httpFor(rt, { http: () => injected })).toBe(injected);
    const payload = await httpFor(rt, { http: () => injected }).getJson<{ injected: boolean }>("http://any.test/x");
    expect(payload.injected).toBe(true);
    expect(seen).toHaveLength(0);
  });
});

describe("proxy:test 与代理解析同口径", () => {
  test("显式地址: 规范化 + 可达性 + 实际在用; 桌面传入的 effective 原样保留", async () => {
    rt.settings = { ...rt.settings, proxy: `127.0.0.1:${proxyServer.port}` };
    const result = (await proxyTestApi(rt)) as unknown as {
      configured: string;
      effective: string;
      configuredReachable: boolean | null;
      reachable: string[];
    };
    expect(result.configured).toBe(proxyUrl);
    expect(result.effective).toBe(proxyUrl);
    expect(result.configuredReachable).toBe(true);

    const desktop = (await proxyTestApi(rt, { effective: "(Windows 系统代理 / 直连)" })) as unknown as {
      effective: string;
    };
    expect(desktop.effective).toBe("(Windows 系统代理 / 直连)");
  });

  test("连不上的地址报 configuredReachable=false; 留空在服务端口径是直连", async () => {
    rt.settings = { ...rt.settings, proxy: "http://127.0.0.1:1" };
    const unreachable = (await proxyTestApi(rt)) as unknown as { configuredReachable: boolean | null };
    expect(unreachable.configuredReachable).toBe(false);

    rt.settings = { ...rt.settings, proxy: "" };
    const direct = (await proxyTestApi(rt)) as unknown as { configured: string; effective: string };
    expect(direct.configured).toBe("");
    expect(direct.effective).toBe("(直连)");
  });
});

describe("Node 下 auto 的 TCP 探活", () => {
  test("probeTcpUrl: 有人在听返回 true, 关闭后返回 false", async () => {
    const server = createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      expect(port).toBeGreaterThan(0);
      expect(await probeTcpUrl(`http://127.0.0.1:${port}`, 300)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(await probeTcpUrl(`http://127.0.0.1:${port}`, 300)).toBe(false);
  });
});
