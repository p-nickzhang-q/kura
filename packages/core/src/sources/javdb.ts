import { load, type CheerioAPI } from "cheerio";
import { AppError, EXIT } from "../exit";
import type { RawFields } from "../domain/types";
import type { HttpClient } from "../net/http";
import { selectCandidateIndex } from "./javbus";
import type { Source } from "./types";

/**
 * JavDB 网页解析。选择器对齐 Amane 的 `crawlers/sites/javdb.py`。
 *
 * 与 JavBus 的三处不同:
 *  - 番号来自详情页的 `data-clipboard-text`(按钮), 不是正文里的"識別碼";
 *  - 字段是 `<strong>标签:</strong><span class="value">值</span>` 的行式结构, 值可能是链接也可能是纯文本;
 *  - **无码条目要求登录**: 未登录时站点的登录页同样返回 200, 只能靠页面自身特征识别。
 */
export const JAVDB_BASE = "https://javdb.com";

const SITE_HEADERS: Record<string, string> = {
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
};

export interface JavdbOptions {
  /**
   * 浏览器登录后的 Cookie 串。无码/素人条目的详情页要求登录 ——
   * 不带它时详情页是 200 的登录页, 报"需要登录"而不是"没有这条"。
   */
  cookie?: string;
  /**
   * 配了 cookie 却拿到登录页时, 等多久再试一次 (毫秒)。默认 4s。
   *
   * 单条探针能过、批量时被退回登录页 = 请求太快, 站点把它当异常会话处理 ——
   * 这种情况等一会儿就好, 不该立刻宣布"cookie 失效"。
   */
  loginRetryDelayMs?: number;
}

/** 默认退避时长。测试里传 0 就不用真等。 */
const LOGIN_RETRY_DELAY_MS = 4_000;

export function createJavdbSource(http: HttpClient, options: JavdbOptions = {}): Source {
  const cookie = options.cookie?.trim();
  const headers: Record<string, string> = cookie ? { ...SITE_HEADERS, cookie } : SITE_HEADERS;
  const retryDelay = options.loginRetryDelayMs ?? LOGIN_RETRY_DELAY_MS;

  const once = async (key: { value: string }, signal?: AbortSignal) => {
    const url = await findDetailUrl(http, key.value, headers, Boolean(cookie), signal);
    if (!url) return null;
    const html = await http.getText(url, { headers, signal });
    return parseDetail(html, url, Boolean(cookie));
  };

  return {
    id: "javdb",
    label: "JavDB",
    status: "ready",
    contentTypes: "all",
    // 详情页没有简介栏 —— 这是事实不是配置, 刮削调度靠它提前并发补简介
    providesPlot: false,
    requirements: () => [],
    async fetch(key, ctx) {
      try {
        return await once(key, ctx.signal);
      } catch (err) {
        // 只有"带了 cookie 却被退回登录页"才退避重试 —— 没配 cookie 是没得救,
        // 其它错误 (网络/地区封锁) 也不该在这里重来一遍。
        const sessionRejected =
          Boolean(cookie) && err instanceof AppError && err.exitCode === EXIT.NEEDS_INPUT && /登录态已失效/.test(err.message);
        if (!sessionRejected) throw err;
        await wait(retryDelay, ctx.signal);
        return await once(key, ctx.signal);
      }
    },
  } as Source;
}

/** 可被取消的等待: 用户点了取消不该还挂在那儿等 4 秒。 */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AppError("已取消", EXIT.RETRYABLE));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(new AppError("已取消", EXIT.RETRYABLE));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 站内检索词: 原样 + 把 `-` 换成 `_` (或反过来)。
 *
 * JavDB 上 `071316_003` 与 `071316-003` 是**两部片** (日期号两种写法各自成条),
 * 而 Kura 的番号归一化会把 `_` 折成 `-` —— 库里存的是连字符形态, 站上那条却带下划线。
 * 所以六位日期号两种写法都搜一次, 谁命中算谁 (候选比对仍按同一部来)。
 * 普通番号只有一种写法, 不为此多打一次请求。
 */
export function javdbSearchTerms(number: string): string[] {
  if (!/^\d{6}[-_]\d{2,4}$/.test(number)) return [number];
  const swapped = number.includes("_") ? number.replace(/_/g, "-") : number.replace(/-/g, "_");
  return swapped === number ? [number] : [number, swapped];
}

async function findDetailUrl(
  http: HttpClient,
  number: string,
  headers: Record<string, string>,
  hasCookie: boolean,
  signal?: AbortSignal,
): Promise<string | null> {
  for (const term of javdbSearchTerms(number)) {
    const searchUrl = `${JAVDB_BASE}/search?q=${encodeURIComponent(term)}&locale=zh`;
    const html = await http.getText(searchUrl, { headers, signal });
    const candidates = parseSearch(html, hasCookie);
    const index = selectCandidateIndex(
      candidates.map((candidate) => candidate.number),
      number,
    );
    if (index !== null) return candidates[index]!.url;
  }
  return null;
}

export interface JavdbCandidate {
  url: string;
  number: string;
}

/**
 * 地区封锁页: 状态码 200、体积很小、正文是版权提示。
 * 不识别的话会被当成"搜索没有结果", 报成 NOT_FOUND —— 用户会去怀疑番号写错了。
 */
export function assertNotBlocked(html: string): void {
  if (/prohibited in the country|禁止了你的網路|禁止了你的网络|版權限制|版权限制/i.test(html)) {
    throw new AppError("JavDB 判定当前出口地区不可访问 (版权限制)", EXIT.NEEDS_INPUT, {
      source: "javdb",
      hint: "切换代理节点(立陶宛/美国等可访问地区)后重试",
    });
  }
}

export function parseSearch(html: string, hasCookie = false): JavdbCandidate[] {
  assertNotBlocked(html);
  const $ = load(html);
  assertNotLoginPage($, hasCookie);

  const candidates: JavdbCandidate[] = [];
  $("a.box").each((_index, element) => {
    const href = $(element).attr("href");
    const number = $(element).find("div.video-title strong").first().text().trim();
    if (!href || !number) return;
    candidates.push({ url: new URL(href, JAVDB_BASE).toString(), number });
  });
  return candidates;
}

/**
 * 登录页与正常页同为 200, 只能看页面自身。
 *
 * 判据取**登录表单自身**, 不靠"登入"文案 (公开页的导航栏也有"登入"):
 *  - 老站: `form[action*="user_sessions"]` + 密码框
 *  - 现在的站: `form[action*="/auth/signin"]` + 密码框, 标题以「登入」开头
 *    (只认老选择器的话, 新登录页会被当成"搜索没结果" → 误报 NOT_FOUND,
 *     还会白扣 scrape_attempts)
 */
export function assertNotLoginPage($: CheerioAPI, hasCookie = false): void {
  const legacy = $('form[action*="user_sessions"] input[type="password"]').length > 0;
  /**
   * 现在的登录页: `<title>登入 | JavDB 成人影片數據庫</title>`。
   *
   * **不能**看 `form[action*="/auth/signin"]`: 公开页的导航里也藏着那个登录弹窗
   * (class 带 `is-hidden`), 拿它当判据会把已经登录的每一个正常页面都判成登录页。
   */
  const title = $("title").first().text().trim();
  const loginTitle = /^登入/.test(title);
  if (!legacy && !loginTitle) return;
  // 带了 cookie 还是登录页 = 登录态失效 (会话过期/在别处登出) 或请求过快被站点退回登录页;
  // 没带 = 压根没配。两者给的动作不一样, 不能一句「需要登录」糊过去。
  if (hasCookie) {
    throw new AppError("JavDB 登录态已失效 (Cookie 过期或被站点退回登录页)", EXIT.NEEDS_INPUT, {
      source: "javdb",
      hint: "在浏览器重新登录 JavDB 后复制新的 Cookie 填回设置; 若刚换过且频繁出现, 把「同时刮削几条」调到 1 或稍后再试",
      configKey: "javdbCookie",
    });
  }
  throw new AppError("JavDB 需要登录 (无码条目要求账号)", EXIT.NEEDS_INPUT, {
    source: "javdb",
    hint: "在浏览器登录 JavDB 后复制 Cookie, 填到「设置 → JavDB 登录」或 `kura config set --javdb-cookie '…'`",
    configKey: "javdbCookie",
  });
}

/** 行式布局: `<strong>标签:</strong><span class="value">…</span>`。 */
function rowValue($: CheerioAPI, label: string) {
  const header = $("strong")
    .filter((_index, element) => $(element).text().includes(label))
    .first();
  return header.length > 0 ? header.next("span.value") : $("kura-empty");
}

function rowText($: CheerioAPI, label: string): string {
  return rowValue($, label).text().trim();
}

function rowLinks($: CheerioAPI, label: string): string[] {
  const names: string[] = [];
  rowValue($, label)
    .find("a")
    .each((_index, element) => {
      const name = $(element).text().trim();
      if (name) names.push(name);
    });
  return names;
}

export function parseDetail(html: string, url: string = JAVDB_BASE, hasCookie = false): RawFields | null {
  assertNotBlocked(html);
  const $ = load(html);
  assertNotLoginPage($, hasCookie);

  const number = $("a[data-clipboard-text]").first().attr("data-clipboard-text")?.trim();
  if (!number) return null;

  const title = $("h2.title.is-4 strong.current-title").first().text().trim();
  if (!title) return null;

  const release = /\d{4}-\d{2}-\d{2}/.exec(rowText($, "日期"))?.[0];
  const runtime = /\d+/.exec(rowText($, "時長"))?.[0];

  // JavDB 只给一张封面; 海报与封面同源。
  const cover = $("img.video-cover").first().attr("src")?.trim();
  const coverUrl = cover ? safeAbsolute(cover, url) : undefined;

  const actors = rowLinks($, "演員");
  const directors = rowLinks($, "導演");
  const tags = rowLinks($, "類別");
  const studio = rowLinks($, "片商")[0];
  const label = rowLinks($, "發行")[0];
  const series = rowLinks($, "系列")[0];

  const fields: RawFields = {
    title,
    release_date: release,
    duration_min: runtime ? Number(runtime) : undefined,
    studio,
    label,
    series,
    actors: actors.length > 0 ? actors : undefined,
    directors: directors.length > 0 ? directors : undefined,
    tags: tags.length > 0 ? tags : undefined,
    poster_urls: coverUrl ? [coverUrl] : undefined,
    cover_urls: coverUrl ? [coverUrl] : undefined,
  };

  // 评分(`span.score-stars` 后面的文本)目前不进域模型, 见 ADR 0002 的字段取舍。
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete (fields as Record<string, unknown>)[key];
  }
  return fields;
}

function safeAbsolute(value: string, base: string): string | undefined {
  try {
    return new URL(value, base).toString();
  } catch {
    return undefined;
  }
}
