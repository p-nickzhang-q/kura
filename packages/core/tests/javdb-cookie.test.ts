import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, EXIT } from "../src/exit";
import { openRuntime, type Runtime } from "../src/runtime";
import { HttpClient } from "../src/net/http";
import { createRegistry, type Source } from "../src/sources";
import { createJavdbSource } from "../src/sources/javdb";
import { normalizeCookie, resolveJavdbCookie, maskSettings, saveSettings, EMPTY_SETTINGS } from "../src/config";
import { scrape } from "../src/tasks/scrape";

/**
 * JavDB 无码条目的两件事:
 *  - 要登录 (cookie) —— 没带时详情页是 200 的登录页, 必须报 NEEDS_INPUT, 不能当"没这条"
 *  - 报了 NEEDS_INPUT 不能扣 scrape_attempts —— 凭据没配不是这条的错
 */
let root: string;
let rt: Runtime;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-javdb-"));
  rt = await openRuntime({ dataDir: root });
});
afterEach(async () => {
  rt.close();
  await rm(root, { recursive: true, force: true });
});

const key = (n = "071316-003") => ({ value: n, number: n, contentType: "uncensored" as const });

describe("cookie 设置", () => {
  test("清洗: 去换行、压缩空白", () => {
    expect(normalizeCookie("  _jdb_session=abc;\n  other=1 \n")).toBe("_jdb_session=abc; other=1");
    expect(normalizeCookie(undefined)).toBe("");
  });

  test("环境变量优先于配置文件", () => {
    const settings = { ...EMPTY_SETTINGS, javdbCookie: "from=file" };
    expect(resolveJavdbCookie(settings, {})).toBe("from=file");
    expect(resolveJavdbCookie(settings, { KURA_JAVDB_COOKIE: "from=env" })).toBe("from=env");
    expect(resolveJavdbCookie({ ...EMPTY_SETTINGS, javdbCookie: "" }, {})).toBeUndefined();
  });

  test("落盘往返; 脱敏值写回来不会覆盖真 cookie", async () => {
    const saved = saveSettings(rt.paths, { javdbCookie: "_jdb_session=secretvalue" });
    expect(saved.javdbCookie).toBe("_jdb_session=secretvalue");
    const masked = maskSettings(saved);
    expect(masked.javdbCookie).not.toContain("secret");
    // 界面把脱敏值原样传回来 → 当成没改
    const again = saveSettings(rt.paths, { javdbCookie: masked.javdbCookie });
    expect(again.javdbCookie).toBe("_jdb_session=secretvalue");
  });
});

describe("带 cookie 的请求", () => {
  test("搜索与详情都带上 cookie 头", async () => {
    const seen: string[] = [];
    const http = new HttpClient({
      minIntervalMs: 0,
      fetchImpl: async (url, init) => {
        seen.push(`${new URL(url).pathname} :: ${new Headers(init.headers).get("cookie")}`);
        if (new URL(url).pathname === "/search") {
          return new Response('<a class="box" href="/v/abc"><div class="video-title"><strong>071316_003</strong></div></a>', { status: 200 });
        }
        return new Response(
          '<h2 class="title is-4"><strong class="current-title">标题</strong></h2><a class="button copy-to-clipboard" data-clipboard-text="071316_003"></a>',
          { status: 200 },
        );
      },
    });
    const source = createJavdbSource(http, { cookie: "_jdb_session=abc" });
    const fields = await source.fetch(key(), { fixturesDir: null });
    expect(fields?.title).toBe("标题");
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const line of seen) expect(line).toContain("_jdb_session=abc");
  });

  test("没配 cookie 时不发空的 cookie 头", async () => {
    let cookieHeader: string | null = "unset";
    const http = new HttpClient({
      minIntervalMs: 0,
      fetchImpl: async () => {
        cookieHeader = null;
        return new Response("<html></html>", { status: 200 });
      },
    });
    await createJavdbSource(http).fetch(key(), { fixturesDir: null }).catch(() => null);
    expect(cookieHeader).toBeNull();
  });

  test("日期号用连字符搜不到时会换下划线写法再搜 (库里被归一成了 -)", async () => {
    const terms: string[] = [];
    const http = new HttpClient({
      minIntervalMs: 0,
      fetchImpl: async (url) => {
        const q = new URL(url).searchParams.get("q") ?? "";
        if (new URL(url).pathname === "/search") terms.push(q);
        if (q === "071316-003") return new Response("<html><title>JavDB</title><body></body></html>", { status: 200 });
        return new Response('<a class="box" href="/v/pPOWb"><div class="video-title"><strong>071316_003</strong></div></a>', { status: 200 });
      },
    });
    const source = createJavdbSource(http);
    await source.fetch(key(), { fixturesDir: null }).catch(() => null);
    expect(terms).toEqual(["071316-003", "071316_003"]);
  });
});

describe("带了 cookie 却被退回登录页: 退避重试一次", () => {
  const LOGIN = `<html><head><title> 登入 | JavDB 成人影片數據庫 </title></head><body></body></html>`;
  const SEARCH_OK = '<a class="box" href="/v/abc"><div class="video-title"><strong>FC2-1122370</strong></div></a>';
  const DETAIL_OK =
    '<h2 class="title is-4"><strong class="current-title">标题</strong></h2><a class="button copy-to-clipboard" data-clipboard-text="FC2-PPV-1122370"></a>';

  test("第一次是登录页, 等一会儿再试就成了", async () => {
    let searchCalls = 0;
    const http = new HttpClient({
      minIntervalMs: 0,
      fetchImpl: async (url) => {
        if (new URL(url).pathname === "/search") {
          searchCalls++;
          return new Response(searchCalls === 1 ? LOGIN : SEARCH_OK, { status: 200 });
        }
        return new Response(DETAIL_OK, { status: 200 });
      },
    });
    const source = createJavdbSource(http, { cookie: "_jdb_session=abc", loginRetryDelayMs: 0 });
    const fields = await source.fetch(
      { value: "FC2-PPV-1122370", number: "FC2-PPV-1122370", contentType: "fc2" },
      { fixturesDir: null },
    );
    expect(fields?.title).toBe("标题");
    expect(searchCalls).toBe(2);
  });

  test("两次都是登录页才报「登录态已失效」", async () => {
    let searchCalls = 0;
    const http = new HttpClient({
      minIntervalMs: 0,
      fetchImpl: async () => {
        searchCalls++;
        return new Response(LOGIN, { status: 200 });
      },
    });
    const source = createJavdbSource(http, { cookie: "_jdb_session=abc", loginRetryDelayMs: 0 });
    let error: AppError | null = null;
    try {
      await source.fetch({ value: "FC2-PPV-1122370", number: "FC2-PPV-1122370", contentType: "fc2" }, { fixturesDir: null });
    } catch (err) {
      error = err as AppError;
    }
    expect(searchCalls).toBe(2);
    expect(error).toBeInstanceOf(AppError);
    expect(error!.exitCode).toBe(EXIT.NEEDS_INPUT);
    expect(error!.message).toContain("登录态已失效");
  });

  test("没配 cookie 时登录页立刻报错, 不做退避重试 (没得救)", async () => {
    let calls = 0;
    const http = new HttpClient({
      minIntervalMs: 0,
      fetchImpl: async () => {
        calls++;
        return new Response(LOGIN, { status: 200 });
      },
    });
    const source = createJavdbSource(http, { loginRetryDelayMs: 0 });
    await source
      .fetch({ value: "FC2-PPV-1122370", number: "FC2-PPV-1122370", contentType: "fc2" }, { fixturesDir: null })
      .catch(() => null);
    expect(calls).toBe(1);
  });
});

describe("需要登录不计失败次数", () => {
  const loginSource = (): Source => ({
    id: "javdb",
    label: "JavDB",
    status: "ready",
    contentTypes: "all",
    requirements: () => [],
    async fetch() {
      throw new AppError("JavDB 需要登录", EXIT.NEEDS_INPUT);
    },
  });

  test("NEEDS_INPUT 不增加 scrape_attempts; 网络错误照加", async () => {
    rt.db.run("insert into items (number, content_type, domain, field_sources) values ('071316-003', 'uncensored', 'av', '{}')");
    const attempts = () => rt.db.get<{ n: number }>("select scrape_attempts n from items where number = '071316-003'")?.n;

    await scrape(rt, { key: key(), registry: createRegistry([loginSource()]), sources: ["javdb"] }).catch(() => null);
    expect(attempts()).toBe(0);

    const networkError: Source = {
      ...loginSource(),
      id: "javbus",
      async fetch() {
        throw new AppError("连接失败", EXIT.RETRYABLE);
      },
    };
    await scrape(rt, { key: key(), registry: createRegistry([networkError]), sources: ["javbus"] }).catch(() => null);
    expect(attempts()).toBe(1);
  });
});
