import { DEFAULT_CRACKED_KEYWORDS, normalizeCrackedKeywords } from "./domain/identify";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { DmmEnv } from "./sources/dmm";
import type { Paths } from "./paths";
import { normalizePathMappings, type PathMapping } from "./path-map";

/**
 * 用户级设置。存在 `dataDir/config.json`, 不进环境变量 ——
 * 打包后的 GUI 用户没有终端, 不可能去 export 变量。
 *
 * 优先级: 环境变量 > 配置文件。CI 与脚本能临时覆盖, 但普通用户只需要改文件。
 */
export interface Settings {
  dmm: {
    apiId: string;
    affiliateId: string;
  };
  /**
   * HTTP 代理。三种取值:
   *  - `""`   跟随系统代理(GUI) / 直连(CLI)
   *  - `auto` 运行时探测常见 Clash 端口与 WSL 网关, 不写死地址
   *  - URL    显式指定, 如 http://127.0.0.1:7890
   */
  proxy: string;
  /**
   * TMDB API key (v3 auth)。影视域唯一来源的凭据。
   * 个人用途免费, 每个用户自己申请; 绝不打包进发行版。
   */
  tmdbApiKey: string;
  /** OpenAI 兼容端点。空值 = 未配置, 翻译不可用。 */
  llm: {
    baseUrl: string;
    apiKey: string;
    model: string;
  };
  /** 刮削后自动翻译。默认关: 翻译要花 token, 且不是所有人都要中文。 */
  translate: boolean;
  /**
   * 下载的图片是否同时存一份到视频旁边 (`片名-poster.jpg` / `片名-thumb.jpg`)。
   * 默认开: 图只躺在进程的数据目录里, 换个播放器就看不见了。
   */
  saveImages: boolean;
  /**
   * 找建议时是否让模型补别名(ADR 0010)。默认开, 但只在配了 LLM 时才真正生效。
   * 关掉它 = 只用正则抽出来的名字去搜 TMDB。
   */
  suggestAliases: boolean;
  /**
   * 批量刮削同时跑几条。默认 3 —— 单条要等 4 个请求 + 一次翻译, 串行时大把时间在等网络。
   * 上限 8: 再高站点会 403 (JavDB 反爬), HttpClient 的按 host 漏桶也拦不住那么多。
   */
  scrapeConcurrency: number;
  /**
   * 「破解」判定的关键字表 (判定看原始文件名)。空数组 = 完全不用关键字。
   * 匹配规则见 domain/identify.ts: 纯拉丁且 ≤3 字符按整词, 其余按子串。
   */
  crackedKeywords: string[];
  /**
   * JavDB 的 Cookie (浏览器里登录后复制出来的 `name=value; name2=value2`)。
   *
   * 无码/素人条目的详情页在 JavDB **要求登录** —— 未登录时站点返回 200 的登录页,
   * 字段一条都拿不到。公开页面 (有码详情、搜索) 不发也可以。
   */
  javdbCookie: string;
  /**
   * 手机局域网播放 (ADR 0012): 默认关。打开后主进程内嵌一个只读 HTTP 服务,
   * 只监听局域网 + 每次请求校验随机 token, 不写库、不转码。
   */
  lanPlay: boolean;
  /**
   * 手机播放 / 网页按需转码的可选硬件编码 (NVENC / QSV / AMF), 默认关。
   * 只用于视频全转码路径; 探测失败或运行期失败自动回退 libx264。只能在本机设置里改,
   * LAN HTTP API 没有修改入口。
   */
  lanHardwareTranscode: boolean;
  /**
   * 手机播放的访问 token。密码学随机生成后沿用 config.json (0600) 持久化;
   * 任何日志 / CLI / 界面回显只给脱敏值 (完整链接只在设置页的访问地址里出现)。
   */
  lanToken: string;
  /**
   * 服务端 (packages/server, ADR 0028) 的访问 token。
   * 与桌面 lanToken 不通用 (各是各的凭据), 但同一套生成/常时间校验算法;
   * 优先用环境变量 KURA_TOKEN, 没有时用这里 (首次启动自动生成并写入 0600)。
   * 同样等同密码: 不写日志、不回显明文。
   */
  serverToken: string;
  /** 路径映射表 (ADR 0028): 逻辑路径前缀 → 容器/服务端真实路径前缀。同路径挂载时为空。 */
  pathMappings: PathMapping[];
}

/** 批量刮削并发: 默认值与允许区间。 */
export const DEFAULT_SCRAPE_CONCURRENCY = 3;
export const MAX_SCRAPE_CONCURRENCY = 8;

/** 手写的数字可能离谱 (0 / 负数 / 100), 一律收进合法区间。 */
export function normalizeScrapeConcurrency(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SCRAPE_CONCURRENCY;
  return Math.min(MAX_SCRAPE_CONCURRENCY, Math.max(1, Math.floor(n)));
}

export const EMPTY_SETTINGS: Settings = {
  dmm: { apiId: "", affiliateId: "" },
  proxy: "",
  tmdbApiKey: "",
  llm: { baseUrl: "", apiKey: "", model: "" },
  translate: false,
  saveImages: true,
  suggestAliases: true,
  scrapeConcurrency: DEFAULT_SCRAPE_CONCURRENCY,
  crackedKeywords: [...DEFAULT_CRACKED_KEYWORDS],
  javdbCookie: "",
  lanPlay: false,
  lanHardwareTranscode: false,
  lanToken: "",
  serverToken: "",
  pathMappings: [],
};

export function settingsPath(paths: Paths): string {
  return join(paths.dataDir, "config.json");
}

export function loadSettings(paths: Paths): Settings {
  const file = settingsPath(paths);
  if (!existsSync(file)) return EMPTY_SETTINGS;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Settings>;
    return {
      dmm: {
        apiId: String(raw.dmm?.apiId ?? ""),
        affiliateId: String(raw.dmm?.affiliateId ?? ""),
      },
      proxy: String(raw.proxy ?? ""),
      tmdbApiKey: String(raw.tmdbApiKey ?? ""),
      llm: {
        baseUrl: String(raw.llm?.baseUrl ?? ""),
        apiKey: String(raw.llm?.apiKey ?? ""),
        model: String(raw.llm?.model ?? ""),
      },
      translate: Boolean(raw.translate),
      // 旧配置文件里没有这两个字段, 默认开。
      saveImages: raw.saveImages === undefined ? true : Boolean(raw.saveImages),
      suggestAliases: raw.suggestAliases === undefined ? true : Boolean(raw.suggestAliases),
      scrapeConcurrency: normalizeScrapeConcurrency(raw.scrapeConcurrency),
      // 老配置文件里没有这一项 → 用默认表; 显式写空数组 = 用户主动关掉
      crackedKeywords:
        raw.crackedKeywords === undefined ? [...DEFAULT_CRACKED_KEYWORDS] : normalizeCrackedKeywords(raw.crackedKeywords),
      javdbCookie: normalizeCookie(raw.javdbCookie),
      // 老配置没有这两项: 默认关闭且没有 token (打开开关时才生成)。
      lanPlay: raw.lanPlay === true,
      lanHardwareTranscode: raw.lanHardwareTranscode === true,
      lanToken: typeof raw.lanToken === "string" ? raw.lanToken.trim() : "",
      serverToken: typeof raw.serverToken === "string" ? raw.serverToken.trim() : "",
      pathMappings: normalizePathMappings(raw.pathMappings),
    };
  } catch {
    // 坏配置不能挡住启动: 退回空设置, 让调用方按"未配置"处理。
    return EMPTY_SETTINGS;
  }
}

export function saveSettings(
  paths: Paths,
  patch: {
    dmm?: Partial<Settings["dmm"]>;
    proxy?: string;
    tmdbApiKey?: string;
    llm?: Partial<Settings["llm"]>;
    translate?: boolean;
    saveImages?: boolean;
    suggestAliases?: boolean;
    scrapeConcurrency?: number;
    crackedKeywords?: string[];
    javdbCookie?: string;
    lanPlay?: boolean;
    lanHardwareTranscode?: boolean;
    lanToken?: string;
    serverToken?: string;
    pathMappings?: PathMapping[];
  },
): Settings {
  const current = loadSettings(paths);
  const next: Settings = {
    dmm: { ...current.dmm, ...withoutMasked(patch.dmm) },
    proxy: patch.proxy !== undefined ? patch.proxy : current.proxy,
    // 脱敏值('••••89b5' / '****89b5')不是真 key。收到这种就当成"没改" ——
    // 有人把界面回读的值原样写回来时, 绝不能把真 key 覆盖成一行星号。
    tmdbApiKey: isMasked(patch.tmdbApiKey) ? current.tmdbApiKey : patch.tmdbApiKey !== undefined ? patch.tmdbApiKey : current.tmdbApiKey,
    llm: { ...current.llm, ...withoutMasked(patch.llm) },
    translate: patch.translate !== undefined ? patch.translate : current.translate,
    saveImages: patch.saveImages !== undefined ? patch.saveImages : (current.saveImages ?? true),
    suggestAliases: patch.suggestAliases !== undefined ? patch.suggestAliases : (current.suggestAliases ?? true),
    scrapeConcurrency: normalizeScrapeConcurrency(
      patch.scrapeConcurrency !== undefined ? patch.scrapeConcurrency : current.scrapeConcurrency,
    ),
    crackedKeywords: normalizeCrackedKeywords(
      patch.crackedKeywords !== undefined ? patch.crackedKeywords : current.crackedKeywords,
    ),
    // 脱敏值不是真 cookie (跟 tmdb key 同一个坑): 收到星号就当成"没改"
    javdbCookie: isMasked(patch.javdbCookie)
      ? current.javdbCookie
      : patch.javdbCookie !== undefined
        ? normalizeCookie(patch.javdbCookie)
        : current.javdbCookie,
    lanPlay: patch.lanPlay !== undefined ? patch.lanPlay : Boolean(current.lanPlay),
    lanHardwareTranscode:
      patch.lanHardwareTranscode !== undefined
        ? patch.lanHardwareTranscode === true
        : Boolean(current.lanHardwareTranscode),
    // token 不是用户手填的密钥, 但同样不能被脱敏回显值覆盖。
    lanToken: isMasked(patch.lanToken)
      ? current.lanToken
      : patch.lanToken !== undefined
        ? patch.lanToken.trim()
        : current.lanToken,
    serverToken: isMasked(patch.serverToken)
      ? current.serverToken
      : patch.serverToken !== undefined
        ? patch.serverToken.trim()
        : current.serverToken,
    pathMappings: patch.pathMappings !== undefined ? normalizePathMappings(patch.pathMappings) : current.pathMappings,
  };

  mkdirSync(paths.dataDir, { recursive: true });
  // 0600: 里面有 API 密钥。
  writeFileSync(settingsPath(paths), `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return next;
}

/**
 * 值是不是脱敏后的样子。
 *
 * `maskSettings` 会把密钥显示成 `••••abcd` / `****abcd`。这种值一旦被写回配置,
 * 真密钥就永久丢了 —— 所以写入前拦一道, 当成"没改"。
 */
export function isMasked(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return trimmed.startsWith("•") || trimmed.startsWith("*");
}

/** 补丁里的对象逐字段过滤掉脱敏值(密钥字段)。 */
function withoutMasked<T extends Record<string, string | undefined>>(patch: T | undefined): Partial<T> {
  if (!patch) return {};
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isMasked(value) ? undefined : value;
  }
  return out as Partial<T>;
}

/** TMDB key: 环境变量 > 配置文件。 */
export function resolveTmdbEnv(
  settings: Settings,
  env: Record<string, string | undefined> = process.env,
): { apiKey?: string } {
  const apiKey = env.KURA_TMDB_API_KEY?.trim() || settings.tmdbApiKey?.trim() || undefined;
  return { apiKey };
}

/** 环境变量优先, 便于 CI / 临时覆盖。 */
export function resolveDmmEnv(
  settings: Settings,
  env: Record<string, string | undefined> = process.env,
): DmmEnv {
  return {
    apiId: env.KURA_DMM_API_ID?.trim() || settings.dmm.apiId || undefined,
    affiliateId: env.KURA_DMM_AFFILIATE_ID?.trim() || settings.dmm.affiliateId || undefined,
  };
}

/**
 * cookie 串清洗: 去首尾空白与换行 (从开发者工具复制常带一段换行), 压成一行。
 *
 * 只粘贴了**值** (浏览器 Cookies 列表里 `_jdb_session` 的 Value, 形如
 * `uIfDC5ex…%3D%3D`, 不含 `=`) 时补上名字 —— 裸值当 cookie 头发出去是无效的,
 * 站点只会当未登录, 而症状看着像"cookie 没生效"。
 */
export function normalizeCookie(value: unknown): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.includes("=") ? text : `_jdb_session=${text}`;
}

/**
 * JavDB cookie: 环境变量优先 (CI / 临时覆盖), 否则用配置里的。
 * 空串 = 没配 —— 抓无码条目会在登录页上停下并报"需要登录", 不会当成"没有这个番号"。
 */
export function resolveJavdbCookie(
  settings: Settings,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = normalizeCookie(env.KURA_JAVDB_COOKIE ?? "") || normalizeCookie(settings.javdbCookie);
  return value || undefined;
}

/** 只留后四位。`config get` 与 GUI 都拿它, 避免把密钥回显到日志或界面。 */
export function maskSecret(value: string): string {
  if (!value) return "";
  if (value.length <= 4) return "••••";
  return `••••${value.slice(-4)}`;
}

export function maskSettings(settings: Settings): Settings {
  return {
    dmm: {
      apiId: maskSecret(settings.dmm.apiId),
      affiliateId: maskSecret(settings.dmm.affiliateId),
    },
    llm: {
      baseUrl: settings.llm?.baseUrl ?? "",
      apiKey: maskSecret(settings.llm?.apiKey ?? ""),
      model: settings.llm?.model ?? "",
    },
    translate: Boolean(settings.translate),
    saveImages: settings.saveImages ?? true,
    suggestAliases: settings.suggestAliases ?? true,
    scrapeConcurrency: normalizeScrapeConcurrency(settings.scrapeConcurrency),
    crackedKeywords: normalizeCrackedKeywords(settings.crackedKeywords),
    javdbCookie: maskSecret(settings.javdbCookie ?? ""),
    tmdbApiKey: maskSecret(settings.tmdbApiKey ?? ""),
    // 代理地址不含密钥, 原样展示便于排障。
    proxy: settings.proxy,
    lanPlay: Boolean(settings.lanPlay),
    lanHardwareTranscode: Boolean(settings.lanHardwareTranscode),
    lanToken: maskSecret(settings.lanToken ?? ""),
    serverToken: maskSecret(settings.serverToken ?? ""),
    pathMappings: normalizePathMappings(settings.pathMappings),
  };
}

/** 代理: 环境变量 > 配置文件。空串 = 不显式指定; `auto` = 运行时探测。 */
export function resolveProxy(
  settings: Settings,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = env.KURA_PROXY?.trim() || settings.proxy.trim();
  if (value.length === 0) return undefined;
  if (value === AUTO_PROXY) return value;
  return normalizeProxyUrl(value);
}

/**
 * 把各种手写代理地址收成 fetch 认的形式。
 *
 * 人写代理最常见的是 `127.0.0.1:7890` —— 没有 scheme。原样丢给 `fetch({proxy})`
 * 会直接报 URL 非法, 丢给 Chromium 的 proxyRules 则会被当成别的语法;
 * 而 `socks` 这种简写各处的支持又不一样, 统一成 socks5://。
 */
export function normalizeProxyUrl(value: string): string {
  const trimmed = value.trim();
  if (/^socks5h?:\/\//i.test(trimmed)) return trimmed.replace(/^socks5h?:/i, "socks5:");
  if (/^socks:\/\//i.test(trimmed)) return trimmed.replace(/^socks:/i, "socks5:");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export const AUTO_PROXY = "auto";

/** 常见本地代理端口: Clash / Clash Verge / v2ray / Shadowsocks。 */
const PROXY_PORTS = [7890, 7891, 7897, 1080, 10808, 20171];

/**
 * 探测候选: 本机 + WSL 网关。
 * WSL2 里 Clash 跑在 Windows 上, `127.0.0.1` 指不到它, 必须用网关地址;
 * 而网关在每次重启后会变, 所以只能运行时算, 不能写进配置。
 */
export function proxyCandidates(platform: NodeJS.Platform = process.platform): string[] {
  const hosts = new Set<string>(["127.0.0.1"]);
  if (platform === "linux") {
    const gateway = wslGateway();
    if (gateway) hosts.add(gateway);
  }
  return [...hosts].flatMap((host) => PROXY_PORTS.map((port) => `http://${host}:${port}`));
}

function wslGateway(): string | null {
  try {
    const route = readFileSync("/proc/net/route", "utf8");
    for (const line of route.split("\n").slice(1)) {
      const [iface, destination, gateway] = line.split("\t");
      if (!iface || destination !== "00000000" || !gateway) continue;
      // /proc/net/route 里是小端十六进制
      const bytes = gateway.match(/../g)?.reverse().join("") ?? "";
      const value = Number.parseInt(bytes, 16);
      if (!Number.isFinite(value)) continue;
      return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join(".");
    }
  } catch {
    // 非 Linux 或容器里没有 /proc/net/route: 只探测本机。
  }
  return null;
}

export interface ProbeOptions {
  /** 注入探测实现, 便于测试。返回 true 表示该代理可用。 */
  probe?: (candidate: string) => Promise<boolean>;
  platform?: NodeJS.Platform;
  /** 探测总预算; 逐个试满 12 个端口最坏要 30s, CLI 启动扛不住。 */
  budgetMs?: number;
}

let autoCache: string | undefined | null = null;

/**
 * 把配置里的 proxy 解析成真实地址。
 * `auto` 只在 Bun/CLI 侧探测 —— Electron 侧走系统代理, 不需要这一步。
 */
export async function resolveProxyUrl(
  settings: Settings,
  env: Record<string, string | undefined> = process.env,
  options: ProbeOptions = {},
): Promise<string | undefined> {
  const value = resolveProxy(settings, env);
  if (!value) return undefined;
  if (value !== AUTO_PROXY) return value;

  if (autoCache !== null) return autoCache;

  const probe = options.probe ?? defaultProxyProbe;
  // 串行探测并短路: 并发打 12 个代理端口既慢又可能把首个 TLS 握手挤到超时。
  const deadline = Date.now() + (options.budgetMs ?? 6000);
  for (const candidate of proxyCandidates(options.platform)) {
    if (Date.now() > deadline) break;
    if (await probe(candidate)) {
      autoCache = candidate;
      return autoCache;
    }
  }
  autoCache = undefined;
  return autoCache;
}

/**
 * TCP 探活: 代理地址的端口有没有人在听。
 *
 * 只测连通, 不发 HTTP 请求, 所以不需要真的走代理或联网; 服务端 (Node) 的 `auto`
 * 与 `proxy:test` 都靠它 —— Node 内置 fetch 不认 `proxy` 选项, 无法像 Bun 那样
 * 通过 204 端点验证。文件名/端口写错时这里返回 false, 由调用方回退直连。
 */
export function probeTcpUrl(target: string, timeoutMs = 1200): Promise<boolean> {
  return new Promise((done) => {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      done(false);
      return;
    }
    const host = url.hostname;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
      done(false);
      return;
    }
    const socket = connect({ host, port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * 通过候选代理请求一个 204 端点, 必须真的走代理, 否则探测没有意义。
 * Bun 支持 `fetch({proxy})`, 能做真实的代理解析验证; Node 不支持, 退化为 TCP 探活。
 */
async function defaultProxyProbe(candidate: string): Promise<boolean> {
  if (!isBun()) return probeTcpUrl(candidate, 1500);
  try {
    const response = await fetch("https://www.gstatic.com/generate_204", {
      proxy: candidate,
      signal: AbortSignal.timeout(2500),
    } as RequestInit);
    return response.status === 204 || response.ok;
  } catch {
    return false;
  }
}

function isBun(): boolean {
  return Boolean((process.versions as { bun?: string }).bun);
}

/** 测试用: 清掉进程内缓存。 */
export function resetProxyCache(): void {
  autoCache = null;
}

export function isDmmConfigured(env: DmmEnv): boolean {
  return Boolean(env.apiId && env.affiliateId);
}

/** 翻译配置: 环境变量 > 配置文件。三者齐了才算可用。 */
export function resolveLlm(
  settings: Settings,
  env: Record<string, string | undefined> = process.env,
): { baseUrl: string; apiKey: string; model: string } | null {
  const baseUrl = env.KURA_LLM_BASE_URL?.trim() || settings.llm.baseUrl.trim();
  const apiKey = env.KURA_LLM_API_KEY?.trim() || settings.llm.apiKey.trim();
  const model = env.KURA_LLM_MODEL?.trim() || settings.llm.model.trim();
  return baseUrl && model ? { baseUrl, apiKey, model } : null;
}

export function translateEnabled(
  settings: Settings,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const flag = env.KURA_TRANSLATE?.trim();
  if (flag !== undefined && flag !== "") return flag === "1" || flag.toLowerCase() === "true";
  return settings.translate;
}
