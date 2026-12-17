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
}

export function createJavdbSource(http: HttpClient, options: JavdbOptions = {}): Source {
  const cookie = options.cookie?.trim();
  const headers: Record<string, string> = cookie ? { ...SITE_HEADERS, cookie } : SITE_HEADERS;

  return {
    id: "javdb",
    label: "JavDB",
    status: "ready",
    contentTypes: "all",
    // 详情页没有简介栏 —— 这是事实不是配置, 刮削调度靠它提前并发补简介
    providesPlot: false,
    requirements: () => [],
    async fetch(key, ctx) {
      const url = await findDetailUrl(http, key.value, headers, ctx.signal);
      if (!url) return null;
      const html = await http.getText(url, { headers, signal: ctx.signal });
      return parseDetail(html, url);
    },
  } as Source;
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
  signal?: AbortSignal,
): Promise<string | null> {
  for (const term of javdbSearchTerms(number)) {
    const searchUrl = `${JAVDB_BASE}/search?q=${encodeURIComponent(term)}&locale=zh`;
    const html = await http.getText(searchUrl, { headers, signal });
    const candidates = parseSearch(html);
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

export function parseSearch(html: string): JavdbCandidate[] {
  assertNotBlocked(html);
  const $ = load(html);
  assertNotLoginPage($);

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
export function assertNotLoginPage($: CheerioAPI): void {
  const legacy = $('form[action*="user_sessions"] input[type="password"]').length > 0;
  const current = $('form[action*="/auth/signin"] input[type="password"]').length > 0;
  // 标题兜底: 登录页的 title 是「登入 | JavDB 成人影片數據庫」, 且页面上既没有结果卡片也没有详情
  const title = $("title").first().text().trim();
  const titleOnly = /^登入\b/.test(title) && $("a.box").length === 0 && $("h2.title.is-4").length === 0;
  if (legacy || current || titleOnly) {
    throw new AppError("JavDB 需要登录 (无码条目要求账号)", EXIT.NEEDS_INPUT, {
      source: "javdb",
      hint: "在浏览器登录 JavDB 后复制 Cookie, 填到「设置 → 刮削 → JavDB Cookie」或 `kura config set --javdb-cookie '…'`",
      configKey: "javdbCookie",
    });
  }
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

export function parseDetail(html: string, url: string = JAVDB_BASE): RawFields | null {
  assertNotBlocked(html);
  const $ = load(html);
  assertNotLoginPage($);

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
