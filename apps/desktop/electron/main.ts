import { app, BrowserWindow, dialog, ipcMain, net, protocol, session, shell } from "electron";
import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AppError,
  AUTO_PROXY,
  EXIT,
  createLibrary,
  cleanupEmptyDirs,
  deleteLibrary,
  renameLibrary,
  reorderLibraries,
  createDmmSource,
  defaultSources,
  sourceAvailability,
  downloadPoster,
  refillArtworkUrls,
  croppedCoverKey,
  placeImagesBesideVideo,
  updateItem,
  retypeItem,
  detectRetypes,
  translateItem,
  DIMENSIONS,
  dimensionTemplate,
  updateLibraryOrganize,
  openTranslator,
  proxyCandidates,
  resolveProxy,
  probeTranslator,
  resolveLlm,
  translateEnabled,
  updateLibraryTemplate,
  HttpClient,
  type FetchInit,
  type FetchLike,
  isDmmConfigured,
  maskSettings,
  resolveDmmEnv,
  resolveProxyUrl,
  saveSettings,
  settingsPath,
  type Settings,
  findLibrary,
  findResources,
  findSidecarImagesAsync,
  cachedPanorama,
  cachedWideThumb,
  resourceDir,
  getItem,
  listItems,
  listItemKeys,
  itemFacets,
  countCracked,
  countItems,
  bindManyTask,
  countPending,
  openAliasEngine,
  organizeTask,
  mergeItems,
  repairIndexPaths,
  relocateLibrary,
  recoverFromNfo,
  checkUpdate,
  exportTvNfo,
  exportTvNfoTask,
  todoCounts,
  todoFlags,
  hasCleanupWork,
  todoRecover,
  countExhausted,
  countFavorites,
  countMissingPoster,
  setFavorite,
  countPendingTranslation,
  translationStats,
  repairTranslations,
  translatePendingTask,
  listFiles,
  countFiles,
  listTasks,
  cancelTask,
  getTask,
  syncNfo,
  listLibraries,
  openRuntime,
  resolvePaths,
  organize,
  organizeVideo,
  pendingKeys,
  bindDirectory,
  bindLocalDirectory,
  rebindItem,
  unbindDirectory,
  episodeStats,
  isLibraryDomain,
  resolveTmdbEnv,
  exitCodeName,
  listBindableDirs,
  listItemDirs,
  listUnrecognizedDirs,
  setDirectorySeason,
  countBindableDirs,
  countBindableKinds,
  listEpisodes,
  createTmdbClient,
  scrapeShow,
  spreadAbsoluteEpisodes,
  suggestBindings,
  suggestBindingsTask,
  scan,
  scrape,
  scrapeKeysTask,
  translateItemsTask,
  taskFailures,
  syncNfoTask,
  scrapePendingTask,
  DEFAULT_CRACKED_KEYWORDS,
  normalizeScrapeConcurrency,
  loadSettings,
  resolveJavdbCookie,
  generateLanToken,
  resetLanHardwareEncoderCache,
  startLanServer,
  warmLanHardwareTranscode,
  type LanServerInfo,
  type Library,
  type Runtime,
  type ScanEvent,
} from "@kura/core";

/**
 * 主进程 = 唯一持有数据库的进程。
 * 渲染进程没有 Node 权限, 只能通过 preload 暴露的方法说话 (contextIsolation)。
 *
 * "无守护进程"在这里的落地: window-all-closed 直接 close + quit,
 * 不存在后台常驻; CLI 是另一个独立进程, 与 GUI 只共享同一个 SQLite 文件。
 */
const isDev = !app.isPackaged;
const fixturesDir = process.env.KURA_FIXTURE_DIR ?? null;

let runtime: Runtime | null = null;
let win: BrowserWindow | null = null;
let busy: string | null = null;
/** 当前长任务的取消句柄; 停止按钮通过它中断在途请求。 */
let currentAbort: AbortController | null = null;
/** 设置改了就地更新, 不重建 runtime; 网络层每次按当前值构造。 */
protocol.registerSchemesAsPrivileged([
  { scheme: "kura-res", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: "kura-file", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let settings: Settings = {
  dmm: { apiId: "", affiliateId: "" },
  proxy: "",
  tmdbApiKey: "",
  llm: { baseUrl: "", apiKey: "", model: "" },
  translate: false,
  saveImages: true,
  suggestAliases: true,
  scrapeConcurrency: 3,
  crackedKeywords: [...DEFAULT_CRACKED_KEYWORDS],
  javdbCookie: "",
  lanPlay: false,
  lanHardwareTranscode: false,
  lanToken: "",
};

/** 手机局域网播放: 只在主进程里跑的只读 HTTP 服务 (ADR 0012)。 */
let lanServer: LanServerInfo | null = null;
let lanError: string | null = null;

/**
 * 从磁盘重读配置并同步到两处内存 (本文件的 `settings` 与 `rt.settings`)。
 *
 * 界面进程只在启动时读一次 config.json; 用户用 CLI (`kura config set --javdb-cookie …`)
 * 改了配置而界面还开着时, 内存里那份是旧的 —— 表现是"CLI 单条能刮, 界面批量全报需要登录"。
 * 每次要用来源/翻译配置前重读一遍, 一个几 KB 的文件, 比让人重启靠谱。
 */
function refreshSettings(): Settings {
  if (!runtime) return settings;
  const disk = loadSettings(runtime.paths);
  settings = disk;
  runtime.settings = disk;
  return disk;
}

function lanStatus() {
  return {
    enabled: settings.lanPlay === true,
    hardwareTranscode: settings.lanHardwareTranscode === true,
    running: Boolean(lanServer),
    port: lanServer?.port ?? null,
    urls: lanServer?.urls ?? [],
    hasLanAddress: lanServer?.hasLanAddress ?? false,
    error: lanError,
  };
}

async function stopLanService(): Promise<void> {
  const server = lanServer;
  lanServer = null;
  if (!server) return;
  try {
    await server.close();
  } catch {
    // 关闭失败也要把引用清掉, 不能让状态停在 running。
  }
}

function stopLanServiceSync(): void {
  const server = lanServer;
  lanServer = null;
  if (server) void server.close();
}

async function ensureLanToken(rt: Runtime): Promise<string> {
  const fresh = refreshSettings();
  if (fresh.lanToken) return fresh.lanToken;
  const saved = saveSettings(rt.paths, { lanToken: generateLanToken() });
  settings = saved;
  rt.settings = saved;
  return saved.lanToken;
}

async function startLanService(): Promise<ReturnType<typeof lanStatus>> {
  const rt = mustRuntime();
  if (lanServer) {
    lanError = null;
    return lanStatus();
  }
  try {
    const token = await ensureLanToken(rt);
    lanServer = await startLanServer(rt, { token });
    lanError = null;
  } catch (err) {
    lanServer = null;
    lanError = err instanceof Error ? err.message : String(err);
  }
  return lanStatus();
}

/** 按当前磁盘配置构造来源表 (j / dmm / 代理等)。 */
function sourceRegistry() {
  const fresh = refreshSettings();
  return defaultSources({ http: createHttp(), dmm: resolveDmmEnv(fresh), javdbCookie: resolveJavdbCookie(fresh) });
}

/**
 * 手工 `Cookie` 头 → Chromium 的 cookie 仓。
 *
 * 为什么必须这么绕: **Chromium 的 fetch 在 302 之后会把手工设置的 Cookie 头丢掉**
 * (实测: net.fetch 立刻验证, 跳转后服务端收不到)。而 JavDB 的详情页会 302 到
 * `/login?redirect_to=…`, 已登录时再跳回来 —— 一跳就把 cookie 丢了, 于是每个无码/素人
 * 条目都拿到登录页, 报「登录态失效」。CLI 用的是 Bun 的 fetch, 它保留 cookie, 所以同一条
 * 命令行能刮到。
 *
 * 放进 session 的 cookie 仓之后, 每一跳由 Chromium 自己带上。
 */
const sessionCookieNames = new Map<string, string[]>();

async function syncCookieHeader(url: string, headers: Record<string, string>): Promise<Record<string, string>> {
  const next: Record<string, string> = { ...(headers ?? {}) };
  const raw = next.cookie ?? next.Cookie;
  delete next.cookie;
  delete next.Cookie;

  let origin = "";
  try {
    origin = `${new URL(url).origin}/`;
  } catch {
    return next;
  }
  const names = sessionCookieNames.get(origin);
  if (raw) {
    const set: string[] = [];
    for (const pair of String(raw).split(";")) {
      const index = pair.indexOf("=");
      if (index <= 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (!name) continue;
      // Chromium 的 cookies API **不能覆盖 HttpOnly 的 cookie** —— JavDB 的 `_jdb_session` 正是
      // `HttpOnly; Secure; SameSite=None`, 仓里那份是之前响应种的匿名会话。
      // 直接 set 会抛 "would have overwritten an HttpOnly cookie", 以前被 catch 吞掉, 于是
      // 配置里的 cookie 从来没进过仓, 界面一直用匿名会话 → 登录页 → 报"登录态已失效"。
      // 必须先把旧的那份删掉再写。
      await session.defaultSession.cookies.remove(origin, name).catch(() => undefined);
      await session.defaultSession.cookies
        .set({ url: origin, name, value, path: "/" })
        .catch((err) => void diag(`jarSetError name=${name} url=${origin} error=${err instanceof Error ? err.message : String(err)}`));
      set.push(name);
    }
    sessionCookieNames.set(origin, set);
  } else if (names) {
    // 这一路已经不带 cookie 了 (比如用户从配置里删了 JavDB cookie) → 把上次注入的清掉, 免得残留
    for (const name of names) await session.defaultSession.cookies.remove(origin, name).catch(() => undefined);
    sessionCookieNames.delete(origin);
  }
  return next;
}

/**
 * JavDB 请求诊断日志 (`logs/http-diag.log`), 只在排查"界面拿不到字段但 CLI 能"时看。
 * 记录的是**形状**不是秘密: cookie 只记名字与长度, 不记值。
 */
const JAVDB_HOST = /(^|\.)javdb\.com$/i;

function isJavdb(url: string): boolean {
  try {
    return JAVDB_HOST.test(new URL(url).host);
  } catch {
    return false;
  }
}

async function diag(line: string): Promise<void> {
  try {
    if (!runtime) return;
    await mkdir(runtime.paths.logDir, { recursive: true });
    await appendFile(join(runtime.paths.logDir, "http-diag.log"), `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    // 诊断日志失败不该影响请求
  }
}

/** 只打 8 位指纹: 够用来比对"配置里的 cookie 与 cookie 仓里的是不是同一个", 又不泄露值。 */
function digest(value: string): string {
  return createHash("sha1").update(value).digest("hex").slice(0, 8);
}

/** 请求发出**之前**那一刻的 cookie 状态: 头里带了什么、仓里是什么。 */
async function diagJavdbPre(url: string, rawCookie: string | undefined): Promise<void> {
  if (!isJavdb(url)) return;
  const parts: string[] = [`pre req=${url}`];
  const raw = rawCookie ?? "";
  const value = raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : raw;
  parts.push(`headerLen=${raw.length}`, `headerValueHash=${value ? digest(value) : "-"}`);
  try {
    const jar = await session.defaultSession.cookies.get({ url: `https://${new URL(url).host}/` });
    const sess = jar.find((c) => c.name === "_jdb_session");
    parts.push(
      `jarSess=${sess ? `len=${sess.value.length} hash=${digest(sess.value)} secure=${sess.secure} sameSite=${sess.sameSite} domain=${sess.domain} path=${sess.path}` : "MISSING"}`,
    );
  } catch (e) {
    parts.push(`jarError=${String(e)}`);
  }
  await diag(parts.join(" "));
}

async function diagJavdb(url: string, hadCookieHeader: boolean, res: Response | null, err?: unknown): Promise<void> {
  if (!isJavdb(url)) return;
  const parts: string[] = [`req=${url}`, `hadCookieHeader=${hadCookieHeader}`];
  try {
    const jar = await session.defaultSession.cookies.get({ url: `https://${new URL(url).host}/` });
    parts.push(
      `jar=[${jar.map((c) => `${c.name}(len=${c.value.length},secure=${c.secure},sameSite=${c.sameSite},path=${c.path},domain=${c.domain})`).join(" ")}]`,
    );
  } catch (e) {
    parts.push(`jarError=${String(e)}`);
  }
  if (err) {
    parts.push(`error=${err instanceof Error ? err.message : String(err)}`);
  } else if (res) {
    parts.push(`status=${res.status}`, `final=${res.url}`, `redirected=${res.redirected}`);
    const setCookie = res.headers.get("set-cookie") ?? "";
    if (setCookie) parts.push(`resSetCookie=${setCookie.slice(0, 60).replace(/=[^;]{6}[^;]*/g, "=<值>")}`);
    try {
      const text = await res.clone().text();
      const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1]?.trim() ?? "";
      parts.push(`len=${text.length}`, `title=${JSON.stringify(title.slice(0, 40))}`);
    } catch (e) {
      parts.push(`body=unreadable(${e instanceof Error ? e.message : String(e)})`);
    }
  }
  await diag(parts.join(" "));
}

/** Electron 主进程的 fetch: 跟随系统代理(Clash 开了系统代理/TUN 就直接生效)。 */
async function browserFetch(url: string, init: FetchInit): Promise<Response> {
  const rawCookie = init.headers?.cookie ?? init.headers?.Cookie;
  const headers = await syncCookieHeader(url, init.headers);
  const hadCookieHeader = rawCookie !== undefined;
  await diagJavdbPre(url, rawCookie);
  try {
    const res = await net.fetch(url, {
      headers,
      signal: init.signal,
      method: init.method,
      body: init.body,
    } as RequestInit);
    void diagJavdb(url, hadCookieHeader, res);
    return res;
  } catch (err) {
    void diagJavdb(url, hadCookieHeader, null, err);
    throw err;
  }
}

/**
 * 把配置里的代理应用到 Electron session。
 * 空值或 auto → 跟随系统代理(Clash 的系统代理/TUN 直接生效)。
 */
/**
 * TCP 探测: 端口有人听就算可用。
 *
 * core 里的探测走 Bun 的 fetch(proxy), 在 Electron 里没有这个能力;
 * 而"代理软件有没有在跑"只取决于端口是否 listen, 所以直接用 net.connect。
 */
function probeProxyTarget(target: string, timeoutMs = 1200): Promise<boolean> {
  return new Promise((done) => {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      done(false);
      return;
    }
    const socket = connect({ host: url.hostname, port: Number(url.port || 80) });
    const finish = (ok: boolean) => {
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

let effectiveProxy: { mode: "system" | "fixed"; rules?: string } = { mode: "system" };

/**
 * 应用代理设置。
 *
 * `auto` 必须真的探测: GUI 以前把 auto 当成"用系统代理", 而系统代理注册表里
 * 常常躺着一条已经失效的记录, 结果请求全被送去一个没人听的端口
 * (net::ERR_PROXY_CONNECTION_FAILED), 界面上却看不出去哪儿改。
 */
async function applyProxy(): Promise<void> {
  const configured = resolveProxy(settings);
  try {
    if (configured && configured !== AUTO_PROXY) {
      effectiveProxy = { mode: "fixed", rules: configured };
    } else if (configured === AUTO_PROXY) {
      const reachable: string[] = [];
      for (const candidate of proxyCandidates(process.platform)) {
        if (await probeProxyTarget(candidate)) reachable.push(candidate);
      }
      effectiveProxy = reachable[0] ? { mode: "fixed", rules: reachable[0] } : { mode: "system" };
    } else {
      effectiveProxy = { mode: "system" };
    }
    await session.defaultSession.setProxy(
      effectiveProxy.mode === "fixed"
        ? { mode: "fixed_servers", proxyRules: effectiveProxy.rules }
        : { mode: "system" },
    );
    // 系统代理注册表可能是陈旧的: 让 Chromium 下次请求重新解析, 别继续用缓存里的死端口
    await session.defaultSession.closeAllConnections();
  } catch {
    // 代理设置失败不该挡住启动; 后续请求会走到系统代理。
  }
}

function createHttp(): HttpClient {
  return new HttpClient({ fetchImpl: browserFetch });
}

interface ItemListInput {
  limit?: number;
  offset?: number;
  type?: string;
  untyped?: boolean;
  actor?: string;
  libraryId?: number;
  q?: string;
  studio?: string;
  label?: string;
  series?: string;
  director?: string;
  tag?: string;
  tags?: string[];
  actors?: string[];
  state?: "unscraped" | "scraped" | "exhausted";
  favorite?: boolean;
  missing?: "poster";
  cracked?: boolean;
  sort?: { field: "updated" | "number" | "title" | "release" | "studio" | "duration" | "favorited"; desc?: boolean };
}

/**
 * 条目封面 → 渲染进程能用的 URL。
 * 优先级: 裁好的封面缓存 → 原图缓存 → 视频旁边已有的图 (别的工具下的) → null。
 *
 * 第一级不能省: DMM 系的 `poster_urls` 是 800×537 的包装展开图, 只有 `#cover`
 * 那份是裁出来的竖版。跳过它就会把展开图塞进 2:3 的卡片, 显示成一堆小剧照。
 */
interface CoverItem {
  key: string;
  poster_urls?: string[];
  cover_urls?: string[];
  thumb_urls?: string[];
}

/**
 * 版本化 URL: 路径 + 文件修改时间。
 *
 * 界面上的图片走自定义协议, 而那个 URL 只由路径决定 —— 覆盖同名文件后 URL 不变,
 * 浏览器就会一直拿旧图 (改完海报不重启看不见效果)。把 mtime 拼进去之后, 内容变
 * 则 URL 变, 协议那边就能给长缓存; 没变则每次都命中内存缓存, 不用重读磁盘。
 */
function versioned(scheme: "kura-res" | "kura-file", path: string, mtime: number | undefined): string {
  const body =
    scheme === "kura-res" ? `kura-res://local/${basename(path)}` : `kura-file://local/${encodeURIComponent(path)}`;
  // mtime 缺失时退回不带版本的老 URL: 宁可缓存不准, 也不要缓存永远失效。
  return mtime ? `${body}?v=${Math.round(mtime)}` : body;
}

/**
 * 一整页条目的封面 URL。
 *
 * 逐条查是 N+1: 每条最多 3 次 SQL (裁好的 / 原图) + 一次目录扫描 (视频旁边现成的图)。
 * 100 条一页就是 300+ 次同步调用, 在移动硬盘上直接把主线程堵住。这里改成:
 * 一条 `in (...)` 查全部缓存、一条 `in (...)` 查全部文件路径, 只剩兜底的 sidecar
 * 需要碰磁盘 (它自带目录缓存)。
 */
async function coverUrlsFor(rt: Runtime, items: CoverItem[], reachable: Set<number>): Promise<Map<string, string | null>> {
  const urlsByItem = new Map<string, string[]>();
  const allUrls: string[] = [];
  for (const item of items) {
    const urls = [...(item.poster_urls ?? []), ...(item.cover_urls ?? []), ...(item.thumb_urls ?? [])];
    urlsByItem.set(item.key, urls);
    allUrls.push(...urls, ...urls.map((url) => croppedCoverKey(url)));
  }
  const cache = findResources(rt, allUrls);

  // 每条目取它排序最小的那个文件 (与原来 `order by path limit 1` 同口径)。
  // 只认**盘在**的库: 离线网络盘上一次 stat 就是一次系统超时, 一页 100 条能把主进程
  // 锁死几十秒 —— 用户看到的是窗口标题变成"未响应"。拿不到文件路径就按"无封面"处理,
  // 比让整个界面卡住强。
  const firstFile = new Map<string, string>();
  const keys = items.map((item) => item.key);
  for (let index = 0; index < keys.length; index += 400) {
    const chunk = keys.slice(index, index + 400);
    const rows = rt.db.all<{ number: string; path: string; library_id: number }>(
      `select number, path, library_id from media_files where number in (${chunk.map(() => "?").join(",")}) order by path`,
      chunk,
    );
    for (const row of rows) {
      if (reachable.has(row.library_id) && !firstFile.has(row.number)) firstFile.set(row.number, row.path);
    }
  }

  if (items.length === 0) return new Map();
  const result = new Map<string, string | null>();
  const unresolved: CoverItem[] = [];
  for (const item of items) {
    const urls = urlsByItem.get(item.key) ?? [];
    // 裁好的优先: poster_urls 是 800×537 的包装展开图, 只有 `#cover` 那份是竖版。
    const cropped = urls.map((url) => croppedCoverKey(url)).find((url) => cache.has(url));
    if (cropped) {
      const hit = cache.get(cropped)!;
      result.set(item.key, versioned("kura-res", hit.path, hit.mtime));
      continue;
    }
    const raw = urls.find((url) => cache.has(url));
    if (raw) {
      const hit = cache.get(raw)!;
      result.set(item.key, versioned("kura-res", hit.path, hit.mtime));
      continue;
    }
    // 缓存里没有: 先按无图占位, 下面再看视频旁边有没有现成的
    result.set(item.key, null);
    unresolved.push(item);
  }

  await fillSidecarCovers(unresolved, firstFile, result);
  return result;
}

/**
 * 视频旁边现成的图 (别的工具存的 `-poster.jpg`)。
 *
 * 以前这里是**同步** readdir + 一页共用 50ms 预算: 预算花完的条目直接当没图。
 * 可空着的往往就是这些条目 —— 用户看到的是「详情页有图, 海报墙一大片空白」,
 * 而且顺序固定, 刷新也是同样那几张。
 *
 * 现在改成异步 + 各自超时: 慢盘上是后台线程在等, 主线程照常响应。
 * 不设总预算 —— 少显示几张图换来的那几十毫秒, 不值得。
 */
/**
 * 侧边图 (视频旁边现成的图) 的取数参数。
 *
 * 并发 6: 一个目录一次 readdir, 6 条同时在飞够了; 再多只是排队, 反而把盘拖慢。
 * 单目录 400ms / 整页 1.5s 都只是**兜底**: 正常盘上远用不到, 超时的目录当作没图。
 * 关键是它不再像旧版那样 —— 预算一花完, 后面所有条目直接判成"没图"。
 */
const SIDECAR_CONCURRENCY = 6;
const SIDECAR_DIR_TIMEOUT_MS = 400;
const SIDECAR_DEADLINE_MS = 1500;

async function fillSidecarCovers(
  unresolved: CoverItem[],
  firstFile: Map<string, string>,
  result: Map<string, string | null>,
): Promise<void> {
  if (unresolved.length === 0) return;
  // 预算按**整页**算, 不是按条: 一页 60 条全藏在网络盘上时, 后面那几十条不该陪第一条死等。
  const deadline = Date.now() + SIDECAR_DEADLINE_MS;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (Date.now() >= deadline) return;
      const index = cursor++;
      if (index >= unresolved.length) return;
      const item = unresolved[index]!;
      const file = firstFile.get(item.key);
      if (!file) continue;
      const found = await findSidecarImagesAsync(file, { timeoutMs: SIDECAR_DIR_TIMEOUT_MS });
      if (!found.poster) continue;
      result.set(item.key, versioned("kura-file", found.poster, statMtime(found.poster)));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SIDECAR_CONCURRENCY, unresolved.length) }, () => worker()),
  );
}

function statMtime(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * 异步判目录, 超时就当"不存在"。
 *
 * `fs.promises.stat` 不支持 AbortSignal (Node 至今没加), 所以用 race 封顶:
 * 超时先返回, 真正的 stat 继续在后台跑, 结果丢弃即可 —— 它不会阻塞任何人。
 * 宁可提示"盘没插", 也不要界面陪着等系统超时。
 */
/**
 * 库根可达性 (异步, 带缓存)。
 *
 * 整个列表路径上唯一会碰**媒体盘**的地方, 是"视频旁边有没有现成的图"。盘是映射
 * 网络盘时, 服务器不在线的那几秒里一次 stat 就要等系统超时 —— 而这是主进程, 窗口
 * 直接"未响应"。
 *
 * 缓存 30 秒, **连"不可达"一起缓存**: 要防的正是这个结论被反复推翻。盘插回来了
 * 最多等 30 秒, 比每翻一页都可能冻几十秒划算得多。
 */
/** 「空目录」探测结果的短期缓存 (与可达性同一种思路: 把重复的重活挡掉)。 */
const cleanupProbe = new Map<string, { value: boolean | null; at: number }>();
const CLEANUP_PROBE_TTL_MS = 30_000;

const libraryReachable = new Map<number, { ok: boolean; at: number }>();
const REACHABLE_TTL_MS = 30_000;
/** 同一时刻只探一轮: `refreshAll` 会并发打 libraries / items / todo, 各探一次就是 3 倍等待。 */
let reachableInFlight: Promise<Set<number>> | null = null;

async function reachableLibraryIds(rt: Runtime): Promise<Set<number>> {
  if (reachableInFlight) return reachableInFlight;
  reachableInFlight = probeLibraries(rt).finally(() => {
    reachableInFlight = null;
  });
  return reachableInFlight;
}

async function probeLibraries(rt: Runtime): Promise<Set<number>> {
  const libraries = listLibraries(rt.db);
  const now = Date.now();
  const ok = new Set<number>();
  await Promise.all(
    libraries.map(async (library) => {
      const cached = libraryReachable.get(library.id);
      const fresh = cached !== undefined && now - cached.at < REACHABLE_TTL_MS;
      const isOk = fresh ? cached.ok : await isDirectoryWithin(library.root, 800);
      if (!fresh) libraryReachable.set(library.id, { ok: isOk, at: Date.now() });
      if (isOk) ok.add(library.id);
    }),
  );
  return ok;
}

/** 新增 / 改库之后要重新问一遍 —— 刚接上的盘不该等满 30 秒。 */
function forgetLibraryReachability(): void {
  libraryReachable.clear();
  reachableInFlight = null;
}

async function isDirectoryWithin(path: string, timeoutMs: number): Promise<boolean> {
  const probe = stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );
  return Promise.race([
    probe,
    new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), timeoutMs).unref?.();
    }),
  ]);
}

/** 翻译是可选后处理: 没开或没配置就返回 null, 刮削照常继续。 */
async function buildTranslator() {
  if (!translateEnabled(settings)) return null;
  return openTranslator(mustRuntime(), createHttp(), resolveLlm(settings));
}

/**
 * 本地图片: 可以放心长缓存, 因为 URL 里带了 `?v=<mtime>`。
 *
 * 覆盖 `-poster.jpg` 之后 mtime 变 → URL 变 → 浏览器当新资源重新取; mtime 没变
 * 时 URL 一模一样, 直接命中内存缓存, 一次磁盘都不用读。
 *
 * 早先这里写的是 `no-store` —— 那确实解决了"改完图不生效", 代价是每次重渲染、
 * 翻页、切视图都要重新读盘解码, 100 张图一页白扔几十毫秒。版本号才是两边都要的
 * 那个解。
 *
 * 没有版本号的 URL (老书签 / mtime 读不到) 仍按不缓存处理 —— 不能为了快而让某
 * 些路径永远拿旧图。
 */
function localImageResponse(request: Request, response: Response): Response {
  const versioned = new URL(request.url).searchParams.has("v");
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": versioned ? "public, max-age=31536000, immutable" : "no-store",
    },
  });
}

/**
 * 自定义协议必须在 app ready **之后**注册: protocol.handle 内部会拿 defaultSession,
 * 在 ready 之前调用直接抛 "Session can only be received when app is ready"。
 * (registerSchemesAsPrivileged 相反, 必须在那之前 —— 见文件顶部。)
 */
function registerProtocols(): void {
  // 库目录里的现成图片 (不是 Kura 下载的): 只允许读库根目录下的图片文件。
  protocol.handle("kura-file", async (request) => {
    const raw = decodeURIComponent(new URL(request.url).pathname.replace(/^\//, ""));
    const target = resolve(raw);
    const roots = listLibraries(mustRuntime().db).map((library) => resolve(library.root));
    const inside = roots.some((root) => target === root || target.startsWith(root + sep));
    const isImage = /\.(jpe?g|png|webp|gif)$/i.test(target);
    if (!inside || !isImage) return new Response("forbidden", { status: 403 });
    return localImageResponse(request, await net.fetch(pathToFileURL(target).href));
  });

  // Kura 自己下载的图片缓存: 渲染进程没有 file:// 权限, 也不该有。
  protocol.handle("kura-res", async (request) => {
    const name = decodeURIComponent(new URL(request.url).pathname.replace(/^\//, ""));
    if (!/^[a-f0-9]{8,64}\.(jpg|jpeg|png|webp|gif)$/i.test(name)) {
      return new Response("bad resource name", { status: 400 });
    }
    return localImageResponse(request, await net.fetch(pathToFileURL(join(resourceDir(mustRuntime()), name)).href));
  });
}

/**
 * TMDB 客户端: 没配 key 就返回 null, 由调用方给"去设置页填"的提示。
 *
 * 走 `browserFetch`(Chromium 网络栈)而不是 Node 的 fetch: 代理是 `applyProxySettings`
 * 设在 defaultSession 上的, 只有 Chromium 的栈认这份设置。用 Node fetch 等于绕过
 * 用户配的代理 —— 在有墙的网络里就是必然失败。
 */
async function tmdbClient(rt: Runtime) {
  const env = resolveTmdbEnv(rt.settings);
  if (!env.apiKey) return null;
  // 两件事都是实测逼出来的:
  //  1. 走 Node 的 fetch(core 的 HttpClient), 不走 Electron 的 net.fetch —— 后者在
  //     "系统代理不可用"的环境里到 api.themoviedb.org 会直接 15s 超时;
  //  2. 限速放松到 150ms: TMDB 是 API(额度 50 req/s), 按抓站点的 1.2s 排队,
  //     批量找建议 23 部剧要等一分多钟。
  // Node fetch 在某些环境下直接失败(undici 的 "fetch failed"), Chromium 的 net.fetch
  // 在另一些环境下超时 —— 两个都试, 谁通用谁。
  const hybrid: FetchLike = async (url, init) => {
    try {
      return await fetch(url, init);
    } catch (err) {
      const cause = err instanceof Error && typeof err.cause === "object" && err.cause ? String((err.cause as Error).message ?? "") : "";
      console.warn(`[tmdb] Node fetch 失败(${cause || (err as Error).message}), 改用 Chromium 网络栈`);
      return browserFetch(url, init);
    }
  };
  return createTmdbClient({ http: new HttpClient({ fetchImpl: hybrid, minIntervalMs: 150 }), env });
}

function mustRuntime(): Runtime {
  if (!runtime) throw new AppError("运行时尚未就绪", EXIT.RETRYABLE);
  return runtime;
}

function mustLibrary(id: number): Library {
  const library = findLibrary(mustRuntime().db, String(id));
  if (!library) throw new AppError(`媒体库不存在: ${id}`, EXIT.NOT_FOUND, { id });
  return library;
}

/** 同一时刻只允许一个长任务: 扫描与整理并发只会互相拖慢, 进度条也没法用。 */
async function exclusive<T>(label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (busy) throw new AppError(`已有任务在进行: ${busy}`, EXIT.RETRYABLE, { busy });
  busy = label;
  currentAbort = new AbortController();
  try {
    return await fn(currentAbort.signal);
  } finally {
    busy = null;
    currentAbort = null;
  }
}

/**
 * 重跑一条历史任务。
 *
 * 这里必须真的跑起来: 没有守护进程, 没有人在消费 `queued` 行 —— 早先的实现
 * 只建了一行 queued, 界面说"已重新入队", 实际上什么都不会发生。
 */
/**
 * 重跑一条历史任务。
 *
 * 两个模式: 整批重跑 / **只重跑失败项**(默认给界面的那个按钮)。后者读任务的 jsonl,
 * 拿到失败番号再跑 —— 21 个失败不该逼着人重扫 2641 个文件。
 *
 * 必须真的跑起来: 没有守护进程, 没有人在消费 `queued` 行。
 */
async function rerunTask(id: number, onlyFailed = false): Promise<{ taskId: number; type: string; count: number }> {
  const rt = mustRuntime();
  const task = getTask(rt, id);
  if (!task) throw new AppError(`任务不存在: ${id}`, EXIT.NOT_FOUND, { id });
  if (task.status === "running" || task.status === "queued") {
    throw new AppError(`任务 #${id} 还没结束 (${task.status})`, EXIT.RETRYABLE, { id, status: task.status });
  }

  const payload = (task.payload ?? {}) as { limit?: number; includeFailed?: boolean; keys?: string[]; libraryId?: number; number?: string };
  const failures = onlyFailed ? taskFailures(rt, id) : [];
  if (onlyFailed && failures.length === 0) {
    throw new AppError(`任务 #${id} 没有失败项`, EXIT.USAGE, { id });
  }
  const failedKeys = failures.map((failure) => failure.key);

  if (task.type === "scrape.pending" && !onlyFailed) {
    return exclusive("重跑刮削", async (signal) => {
      const { task: fresh } = await scrapePendingTask(
        rt,
        {
          registry: sourceRegistry(),
          fixturesDir,
          sources: fixturesDir ? ["fixture"] : undefined,
          translator: await buildTranslator(),
          limit: payload.limit ?? 20,
          includeFailed: payload.includeFailed === true,
          concurrency: normalizeScrapeConcurrency(settings.scrapeConcurrency),
          signal,
          onProgress: (progress) => win?.webContents.send("scrape:progress", progress),
        },
        signal,
      );
      return { taskId: fresh.id, type: fresh.type, count: fresh.total };
    });
  }

  if (task.type === "scrape.pending" || task.type === "scrape.keys") {
    const keys = onlyFailed ? failedKeys : (payload.keys ?? []);
    return exclusive("重跑刮削", async (signal) => {
      const { task: fresh } = await scrapeKeysTask(
        rt,
        {
          keys,
          registry: sourceRegistry(),
          fixturesDir,
          sources: fixturesDir ? ["fixture"] : undefined,
          translator: await buildTranslator(),
          concurrency: normalizeScrapeConcurrency(settings.scrapeConcurrency),
        },
        signal,
      );
      return { taskId: fresh.id, type: fresh.type, count: keys.length };
    });
  }

  if (task.type === "translate.pending" && !onlyFailed) {
    return exclusive("重跑翻译", async (signal) => {
      const translator = await requireTranslator();
      const { task: fresh } = await translatePendingTask(
        rt,
        { translator, limit: payload.limit ?? 1000, signal, onProgress: (progress) => win?.webContents.send("translate:progress", progress) },
        signal,
      );
      return { taskId: fresh.id, type: fresh.type, count: fresh.total };
    });
  }

  if (task.type === "translate.pending" || task.type === "translate.items") {
    const keys = onlyFailed ? failedKeys : (payload.keys ?? []);
    return exclusive("重跑翻译", async (signal) => {
      const { task: fresh } = await translateItemsTask(rt, { keys, translator: await requireTranslator() }, signal);
      return { taskId: fresh.id, type: fresh.type, count: keys.length };
    });
  }

  if (task.type === "nfo.sync") {
    return exclusive("重跑同步 NFO", async (signal) => {
      const { task: fresh } = await syncNfoTask(
        rt,
        onlyFailed
          ? { ...(payload.libraryId !== undefined ? { libraryId: payload.libraryId } : {}), numbers: failedKeys, apply: true }
          : { ...(payload.libraryId !== undefined ? { libraryId: payload.libraryId } : {}), apply: true },
        signal,
        (progress) => win?.webContents.send("nfo:progress", progress),
      );
      return { taskId: fresh.id, type: fresh.type, count: onlyFailed ? failedKeys.length : fresh.total };
    });
  }

  throw new AppError(`这个任务不支持重跑: ${task.type}`, EXIT.USAGE, { type: task.type });
}

async function requireTranslator(): Promise<NonNullable<Awaited<ReturnType<typeof buildTranslator>>>> {
  const translator = await buildTranslator();
  if (!translator) {
    throw new AppError("未配置 LLM 或未开启翻译", EXIT.NEEDS_INPUT, {
      hint: "到「设置」填 LLM 地址/Key/模型, 并打开翻译开关",
    });
  }
  return translator;
}

async function createWindow(): Promise<void> {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: "#0f1115",
    show: false,
    // 自绘标题栏(见 App.vue 的 .titlebar): Windows/Linux 用 frame:false,
    // macOS 保留红绿灯, 只把标题栏藏起来
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const }
      : { frame: false, titleBarStyle: "hidden" as const }),
    webPreferences: {
      preload: join(app.getAppPath(), "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // 最大化/还原要让标题栏的按钮换图标(□ / ❐)
  const pushWindowState = (): void => win?.webContents.send("window:state", { maximized: win.isMaximized() });
  win.on("maximize", pushWindowState);
  win.on("unmaximize", pushWindowState);

  win.once("ready-to-show", () => win?.show());
  // 外链用系统浏览器打开。以前这里一律 deny, 于是设置页「去申请 / 查看 key」点了没反应
  // (target=_blank 触发 window-open, 被 deny 掉且没有任何提示)。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (!devUrl || !url.startsWith(devUrl)) event.preventDefault();
  });

  // 仅供开发自查: 截图后退出 (KURA_SCREENSHOT=/path/to.png)。
  // 必须在 load 之前挂, 否则 await loadFile 返回时事件已经过去了。
  if (process.env.KURA_SCREENSHOT) {
    win.webContents.once("did-finish-load", async () => {
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.KURA_SCREENSHOT_DELAY ?? 2500)));
      try {
        const image = await win!.webContents.capturePage();
        await writeFile(process.env.KURA_SCREENSHOT!, image.toPNG());
        console.log("screenshot:", process.env.KURA_SCREENSHOT);
      } catch (err) {
        console.error("screenshot failed:", err);
      }
      app.exit(0);
    });
  }

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    await win.loadURL(devUrl);
    win.webContents.openDevTools({ mode: "detach" });
  } else {
    await win.loadFile(join(app.getAppPath(), "dist", "index.html"));
  }
  win.on("closed", () => {
    win = null;
  });
}

function registerIpc(): void {
  /**
   * 所有 handler 都从这里注册, 为了量耗时 (见 logSlowIpc)。
   *
   * 用 async 包一层不影响行为: IPC 的返回值本来就是异步送回去的, 而同步 handler
   * 抛的错照样会变成 rejection。唯一的变化是耗时能被记下来。
   */
  const handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: never[]) => unknown): void => {
    // 这里必须是 ipcMain.handle 本身 —— 写成 handle 就是自己调自己, 直接爆栈。
    ipcMain.handle(channel, async (event, ...args) => {
      const started = Date.now();
      try {
        return await listener(event, ...(args as never[]));
      } finally {
        const elapsed = Date.now() - started;
        if (elapsed >= SLOW_IPC_MS) logSlowIpc(channel, elapsed);
      }
    });
  };

  handle("app:info", () => {
    const rt = mustRuntime();
    const counts = rt.db.get<{ items: number; files: number; libraries: number }>(
      "select (select count(*) from items) as items, (select count(*) from media_files) as files, (select count(*) from libraries) as libraries",
    );
    return {
      version: app.getVersion(),
      dataDir: rt.paths.dataDir,
      dbRuntime: rt.dbInfo.runtime,
      schemaVersion: rt.schemaVersion,
      libraries: counts?.libraries ?? 0,
      items: counts?.items ?? 0,
      mediaFiles: counts?.files ?? 0,
      fixturesDir,
      dmmConfigured: isDmmConfigured(resolveDmmEnv(settings)),
      tmdbConfigured: Boolean(resolveTmdbEnv(settings).apiKey),
      llmConfigured: Boolean(resolveLlm(settings)),
      translate: translateEnabled(settings),
      pendingTranslation: translateEnabled(settings) ? countPendingTranslation(rt) : 0,
      translation: translateEnabled(settings) ? translationStats(rt) : null,
      dimensions: DIMENSIONS,
      sources: sourceRegistry()
        .list()
        .map((source) => ({ id: source.id, label: source.label, ...sourceAvailability(source) })),
    };
  });

  // 顺带告诉界面"库根还在不在": 移动硬盘拔了/换了盘时, 侧栏能立刻显示出来,
  // 而不是等人点了扫描才看到"文件全消失"。
  /**
   * 检查更新: 只查 GitHub 的最新 release, 不下载、不安装。
   *
   * 产物未签名, 自动更新在 Windows 上体验很差(每次装都要点"仍要运行"), 所以这里只
   * 回答问题"线上有没有比我新的", 下载由人点发布页。**只在用户点按钮时调用**。
   */
  handle("update:check", () => checkUpdate({ current: app.getVersion(), fetch: browserFetch }));

  // 库根在不在 —— 异步 + 超时。
  //
  // 原来是同步 `existsSync`: 库在离线的网络盘上时 Windows 要等 20 秒系统超时,
  // 而这发生在**主进程**, 整个 IPC 队列一起卡死 (实测冷启动卡 21065ms, 之后才好
  // 因为系统记住了"这盘不可用")。异步 + 1 秒封顶, 慢盘最多让这个数字晚一点到,
  // 界面不会陪着一起等。
  // 复用可达性缓存, 不再单独探盘 —— 否则启动时 libraries / items / todo 各探一轮,
  // 侧栏、列表、待办三处各自白等 1 秒。
  handle("library:list", async () => {
    const rt = mustRuntime();
    const reachable = await reachableLibraryIds(rt);
    return listLibraries(rt.db).map((library) => ({ ...library, rootMissing: !reachable.has(library.id) }));
  });

  handle("library:add", async (_event, input: { domain?: string } = {}) => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return null;
    const root = result.filePaths[0];
    // 域决定识别方式、来源与模板; 建库时落定, 之后不可改 (ADR 0008 决策 2)
    const domain = isLibraryDomain(input.domain) ? input.domain : "av";
    const library = createLibrary(mustRuntime().db, { name: basename(root), root, domain });
    forgetLibraryReachability();
    return library;
  });

  // ── 影视域 ────────────────────────────────────────────────────────────────
  handle(
    "file:dirs",
    (
      _event,
      input: { libraryId?: number; limit?: number; offset?: number; kind?: "tv" | "movie" } = {},
    ) => {
    const rt = mustRuntime();
    const options = { libraryId: input.libraryId ?? undefined, ...(input.kind ? { kind: input.kind } : {}) };
    const kinds = countBindableKinds(rt, { libraryId: input.libraryId ?? undefined });
    return {
      dirs: listBindableDirs(rt, { ...options, limit: input.limit ?? 100, offset: input.offset ?? 0 }),
      // total 是"当前筛选下的总数"(分页用); tv/movie 是两种候选各自的总数(筛选按钮上的数字)
      total: countBindableDirs(rt, options),
      tv: kinds.tv,
      movie: kinds.movie,
    };
    },
  );

  handle("tmdb:test", async (_event, probeId?: number) => {
    const rt = mustRuntime();
    const tmdb = await tmdbClient(rt);
    if (!tmdb) return { ok: false, status: "missing-key", error: "未配置 TMDB API key" };
    const id = Number.isInteger(probeId) && Number(probeId) > 0 ? Number(probeId) : 1399;
    try {
      // seasons: [] → 只发一次请求; 验 key + 语言 + 网络三件事
      const show = await tmdb.show(id, { seasons: [] });
      return show
        ? { ok: true, status: "ok", probe: id, title: show.fields.title ?? null, originalTitle: show.originalTitle }
        : { ok: false, status: "empty", probe: id, error: "TMDB 没有这个 id" };
    } catch (err) {
      return {
        ok: false,
        status: err instanceof AppError ? exitCodeName(err.exitCode) : "ERROR",
        probe: id,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  /**
   * 批量建议: 只搜不写库 —— 绑哪个由人确认 (ADR 0008 决策 4)。
   *
   * 走任务队列 + 进度事件: 一个目录一次 TMDB 往返, 40 个目录就是几十秒,
   * 没有进度的话界面看起来像卡死了。
   */
  handle(
    "tmdb:suggest",
    async (
      _event,
      input: { libraryId?: number; kind?: "tv" | "movie"; dirs?: string[]; ai?: boolean } = {},
    ) =>
    exclusive("找绑定建议", async (signal) => {
      const rt = mustRuntime();
      const tmdb = await tmdbClient(rt);
      if (!tmdb) return { suggestions: [], taskId: null, error: "未配置 TMDB API key（设置页填写）" };
      // AI 别名补搜(ADR 0010): 只对 0 命中的候选问模型, 它给的名字仍然要过 TMDB
      // 是否补别名由**设置**决定(ADR 0010): 默认开, 但只在配了 LLM 时才真的跑。
      // 关掉 = 只用正则抽出来的名字搜 TMDB, 一次模型调用都不发。
      const wantAliases = settings.suggestAliases !== false;
      const aliases = wantAliases ? await openAliasEngine(rt, createHttp(), resolveLlm(settings)) : null;
      const { task, result } = await suggestBindingsTask(
        rt,
        {
          tmdb,
          ...(aliases ? { aliases } : {}),
          libraryId: input.libraryId ?? undefined,
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.dirs && input.dirs.length > 0 ? { dirs: input.dirs } : {}),
          limit: 100,
          onProgress: (progress) => win?.webContents.send("suggest:progress", progress),
        },
        signal,
      );
      return { suggestions: result ?? [], taskId: task.id, error: null, cancelled: signal.aborted };
    }),
  );

  // 一次绑多个目录: 逐个绑 + 顺手刮, 一个失败不中断整批
  /**
   * 一次绑多个目录 + 顺手刮: 走任务队列, 所以「任务」页能看到跑到第几个、哪几个失败、能停。
   * 绑定不可逆(文件从此归属某个 TMDB 条目), 更该留痕。
   */
  handle(
    "file:bind-many",
    async (_event, input: { libraryId: number; items: { dir: string; key: string; paths?: string[] }[] }) =>
      exclusive("绑定并刮削", async (signal) => {
        const rt = mustRuntime();
        const tmdb = await tmdbClient(rt);
        const { task, results } = await bindManyTask(
          rt,
          {
            libraryId: input.libraryId,
            items: input.items,
            tmdb,
            saveImages: rt.settings.saveImages !== false,
          },
          signal,
          (progress) => win?.webContents.send("bind:progress", progress),
        );
        return { results, taskId: task.id, cancelled: signal.aborted };
      }),
  );

  handle("tmdb:search", async (_event, input: { kind: "tv" | "movie"; query: string }) => {
    const rt = mustRuntime();
    const tmdb = await tmdbClient(rt);
    if (!tmdb) throw new Error("未配置 TMDB API key（设置页填写，或环境变量 KURA_TMDB_API_KEY）");
    return tmdb.search(input.kind, input.query.trim());
  });

  // 影视库的未识别**树**: 目录一层 + 文件一层, 两种粒度都能绑/手动加入
  handle("file:unrecognized", (_event, input: { libraryId?: number; limit?: number }) => {
    const rt = mustRuntime();
    return {
      dirs: listUnrecognizedDirs(rt, {
        ...(input?.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
        ...(input?.limit !== undefined ? { limit: input.limit } : {}),
      }),
    };
  });

  /**
   * 待办页的数字, 分两次取: 便宜的立刻回, 贵的(要读磁盘)随后补。
   *
   * 合成一个 handler 会让首页在移动硬盘上卡住几百毫秒等一个"可整理 94"——
   * 而人第一眼要的是"还有 258 个目录没认出来"。
   */
  /**
   * 从盘上的 nfo 恢复影视库（换电脑 / 换盘的第一件事）。
   *
   * 盘上每个剧目录都有 `tvshow.nfo`、每部电影旁边都有 `<片名>.nfo`，里面带着
   * `<uniqueid type="tmdb">` —— 身份就在文件里。干跑先数，有东西可恢复才弹确认。
   */
  handle("nfo:recover", async (_event, input: { libraryId: number; apply?: boolean }) => {
    const rt = mustRuntime();
    const dry = await recoverFromNfo(rt, { libraryId: input.libraryId });
    if (input.apply !== true) return { ...dry, confirmed: false };

    const answer = await dialog.showMessageBox({
      type: "question",
      buttons: ["恢复", "取消"],
      defaultId: 0,
      cancelId: 1,
      message: `从 nfo 恢复 ${dry.shows + dry.locals} 个剧 + ${dry.movies} 部电影?`,
      detail:
        `${dry.files} 个文件会绑定到条目上, 元数据取自盘上的 nfo, 只补库里还空着的字段 —— ` +
        `已经刮过的不动, 也不会联网。` +
        (dry.locals > 0
          ? `\n\n其中 ${dry.locals} 个 nfo 只有标题没有 TMDB id (本地内容, 比如 B站投稿/讲座), ` +
            `会按标题加成本地条目 —— 之后可以随时改标题或删掉。`
          : "") +
        (dry.noTmdbId.length ? `\n\n另有 ${dry.noTmdbId.length} 个 nfo 连标题都没有, 跳过。` : ""),
    });
    if (answer.response !== 0) return { ...dry, confirmed: false };
    return { ...(await recoverFromNfo(rt, { libraryId: input.libraryId, apply: true })), confirmed: true };
  });

  /**
   * 待办页「从 NFO 恢复」那一行的数字。
   *
   * 单独一个 IPC 而不是并进 `todo:flags`: 后者要回答整理有没有活 + 走目录树,
   * 移动硬盘上实测 11.9 秒 —— 而这一行是"换电脑第一眼要看的东西", 等它等于看不到。
   */
  handle("todo:recover", async (_event, input: { libraryId?: number } = {}) =>
    todoRecover(mustRuntime(), input?.libraryId === undefined ? {} : { libraryId: input.libraryId }),
  );

  handle("todo:counts", (_event, input: { libraryId?: number } = {}) =>
    todoCounts(mustRuntime(), input?.libraryId === undefined ? {} : { libraryId: input.libraryId }),
  );

  /**
   * 贵的那三行 (整理 / NFO / 空目录) 只回答**有没有活**。
   *
   * 以前这里是"整库跑一遍整理干跑 + 逐条读 nfo 比对", 2 万条目 4.7 秒 —— 而且满是
   * 同步 syscall, 主进程陪着一起阻塞, 用户看到的是「未响应」。存在性判断早退,
   * 一条目命中就返回, 准确数字点进预览里看。
   */
  handle("todo:flags", async (_event, input: { libraryId?: number } = {}) =>
    todoFlags(mustRuntime(), input?.libraryId === undefined ? {} : { libraryId: input.libraryId }),
  );

  /**
   * 「空目录」那一行单独问: 它必须走目录树 (2 万目录约 2 秒), 混进 `todo:flags`
   * 会把「可整理」「NFO」也一起拖慢。三态返回, null = 预算内没走完。
   */
  handle("todo:cleanup", async (_event, input: { libraryId?: number } = {}) => {
    const key = String(input?.libraryId ?? "all");
    const cached = cleanupProbe.get(key);
    // 30 秒内问过就直接给: 待办页每次刷新都会来问, 而它每次都要把目录树走一遍
    if (cached && Date.now() - cached.at < CLEANUP_PROBE_TTL_MS) return cached.value;
    const value = await hasCleanupWork(mustRuntime(), input?.libraryId === undefined ? {} : { libraryId: input.libraryId });
    cleanupProbe.set(key, { value, at: Date.now() });
    // null = 预算内没走完, 不缓存: 下次说不定就完了
    if (value === null) cleanupProbe.delete(key);
    return value;
  });

  /**
   * 修「文件搬走了、索引没跟上」的陈旧路径。
   *
   * 干跑先算, 有得修就弹一次确认再改索引 —— 这类状态多半来自旧版整理或中途崩溃,
   * 用户看到的是"打开位置没反应", 而他并不知道索引是旧的。
   */
  handle("library:repair-paths", async (_event, input: { libraryId?: number } = {}) => {
    const rt = mustRuntime();
    const scope = input?.libraryId === undefined ? {} : { libraryId: input.libraryId };
    const dry = await repairIndexPaths(rt, scope);
    if (dry.repaired.length === 0) return { ...dry, applied: false };
    const answer = await dialog.showMessageBox({
      type: "question",
      buttons: ["修好路径", "取消"],
      defaultId: 0,
      cancelId: 1,
      message: `有 ${dry.repaired.length} 条索引路径是旧的`,
      detail:
        "文件已经整理到新位置, 但索引还指着旧路径 —— 所以「打开位置」没反应、" +
        "NFO 同步会往空目录里写。改索引不动任何视频文件" +
        (dry.repaired.some((item) => item.orphanNfo) ? "；旧位置那些没人读的 .nfo 会一并删掉。" : "。"),
    });
    if (answer.response !== 0) return { ...dry, applied: false };
    return { ...(await repairIndexPaths(rt, { ...scope, apply: true })), applied: true };
  });

  /**
   * 换盘 / 目录改名: 把库根搬到一个新位置。
   *
   * 移动硬盘换了盘符、或者目录改了名, 路径变了但相对结构一样 —— 改索引前缀就能
   * 保住全部绑定关系(不用重扫、不用重新找建议)。只改索引, 一个视频文件都不动。
   */
  handle(
    "library:relocate",
    async (_event, input: { libraryId: number; root?: string }) => {
      const rt = mustRuntime();
      const library = listLibraries(rt.db).find((item) => item.id === input.libraryId);
      if (!library) throw new Error("媒体库不存在");

      const picked =
        input.root ??
        (await dialog.showOpenDialog({ title: `把「${library.name}」搬到哪个目录`, properties: ["openDirectory"] }))
          .filePaths[0];
      if (!picked) return { cancelled: true as const };

      const dry = relocateLibrary(rt.db, library, picked);
      if (dry.moved === 0) return { ...dry, cancelled: false as const, applied: false };

      const answer = await dialog.showMessageBox({
        type: "question",
        buttons: ["搬到这个目录", "取消"],
        defaultId: 0,
        cancelId: 1,
        message: `把「${library.name}」搬到 ${dry.to}?`,
        detail:
          `要改 ${dry.moved} 条索引路径, 一个视频文件都不会动。` +
          (dry.missing > 0
            ? `\n\n注意: 其中 ${dry.missing} 条在新目录里找不到对应文件` +
              (dry.missing === dry.moved ? " —— 新目录是空的, 文件还没拷过来吧?" : "。")
            : "\n\n新目录里的文件都对得上。"),
      });
      if (answer.response !== 0) return { ...dry, cancelled: false as const, applied: false };
      const applied = relocateLibrary(rt.db, library, picked, { apply: true });
      // 换了地方 = 换了盘: 可达性结论作废。
      forgetLibraryReachability();
      return { ...applied, cancelled: false as const, applied: true };
    },
  );

  // 手动加入: 不连任何来源, 只建一个本地条目 (local: 身份, ugc 标记)
  handle(
    "file:bind-local",
    (
      _event,
      input: { libraryId: number; dir: string; paths?: string[]; title?: string; type?: "movie" | "tv" },
    ) => {
      const rt = mustRuntime();
      return bindLocalDirectory(rt, {
        libraryId: input.libraryId,
        dir: input.dir,
        ...(input.paths ? { paths: input.paths } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.type ? { type: input.type } : {}),
      });
    },
  );

  handle("file:bind", async (_event, input: { libraryId: number; dir: string; key: string; paths?: string[]; season?: number }) => {
    const rt = mustRuntime();
    const result = bindDirectory(rt, {
      libraryId: input.libraryId,
      dir: input.dir,
      key: input.key,
      ...(input.paths ? { paths: input.paths } : {}),
      ...(input.season !== undefined ? { season: input.season } : {}),
    });
    // 绑完立刻刮一次: 绑定按钮的语义是"让这部剧有数据", 不该让人再点一次刮削
    const tmdb = await tmdbClient(rt);
    if (!tmdb) return { ...result, scraped: null };
    const scraped = await scrapeShow(rt, { key: result.key, tmdb, saveImages: rt.settings.saveImages !== false });
    return { ...result, scraped };
  });

  // 改绑: 绑错了换一个 TMDB 身份 (不用删库重来)
  handle(
    "item:rebind",
    async (_event, input: { key: string; newKey: string }) => {
      const rt = mustRuntime();
      const result = rebindItem(rt, { key: input.key, newKey: input.newKey });
      const tmdb = await tmdbClient(rt);
      const scraped = tmdb ? await scrapeShow(rt, { key: result.to, tmdb, saveImages: rt.settings.saveImages !== false }) : null;
      return { ...result, scraped };
    },
  );

  // 解绑: 退回未识别, 之后可在未识别页重新选
  /**
   * 合并条目: 同一部片被拆成两个条目(一个 tmdb 身份 + 一个手动加的 local)时,
   * 各自占一个文件, 整理时互相判"目标已存在", 谁都搬不动。只做电影。
   */
  handle("item:merge", (_event, input: { from: string; into: string }) =>
    mergeItems(mustRuntime(), { from: input.from, into: input.into }),
  );

  // 收藏是单个标记, 不是批量操作 —— 批量要走 exclusive() 锁, 而点一下星标要马上回。
  handle("item:favorite", (_event, input: { key: string; favorite: boolean }) =>
    setFavorite(mustRuntime(), input.key, input.favorite === true),
  );

  handle("item:unbind", (_event, input: { key: string }) => {
    const rt = mustRuntime();
    const files = rt.db.all<{ path: string; library_id: number }>(
      "select path, library_id from media_files where lower(number) = lower(?)",
      [input.key],
    );
    if (files.length === 0) throw new AppError(`条目 ${input.key} 没有登记到文件`, EXIT.NOT_FOUND, { key: input.key });
    const libraryId = files[0]!.library_id;
    const dir = dirname(files[0]!.path);
    const unbound = unbindDirectory(rt, { libraryId, dir, key: input.key });
    return { unbound };
  });

  handle("item:dirs", (_event, input: { key: string }) => ({
    key: input.key,
    dirs: listItemDirs(mustRuntime(), input.key),
  }));

  // 同一部剧拆成多个目录时(仁医 / 仁医2), 把其中一个目录整体改成第 N 季
  handle("file:set-season", (_event, input: { libraryId: number; dir: string; season: number; key?: string }) => {
    const rt = mustRuntime();
    const result = setDirectorySeason(rt, {
      dir: input.dir,
      season: input.season,
      ...(input.key ? { key: input.key } : {}),
      libraryId: input.libraryId,
    });
    return result;
  });

  // 合集包常见"001集…165集"跨季连续编号: 按播出顺序摊到各季
  handle("item:spread-seasons", (_event, input: { key: string; dir?: string }) => {
    const rt = mustRuntime();
    return spreadAbsoluteEpisodes(rt, { key: input.key, ...(input.dir ? { dir: input.dir } : {}) });
  });

  handle("item:episodes", (_event, input: { key: string }) => {
    const rt = mustRuntime();
    return { key: input.key, episodes: listEpisodes(rt, input.key), stats: episodeStats(rt, [input.key])[input.key] ?? { declared: 0, bound: 0 } };
  });

  handle("scrape:show", async (_event, input: { key: string }) => {
    const rt = mustRuntime();
    const tmdb = await tmdbClient(rt);
    if (!tmdb) throw new Error("未配置 TMDB API key（设置页填写，或环境变量 KURA_TMDB_API_KEY）");
    return scrapeShow(rt, { key: input.key, tmdb, saveImages: rt.settings.saveImages !== false });
  });

  // 「整理」只清它这次搬空的目录; 影片早就搬完、旧目录里只剩海报时, 得单独清一次
  handle("library:cleanup", (_event, input: { libraryId?: number; apply?: boolean }) =>
    exclusive("清理空目录", () =>
      cleanupEmptyDirs(mustRuntime(), {
        ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
        apply: input.apply === true,
      }),
    ),
  );

  handle("library:remove", (_event, input: { libraryId: number }) => {
    mustLibrary(input.libraryId);
    // 只删索引, 磁盘不动: 误删的代价是重扫一次, 不是丢文件
    const removed = deleteLibrary(mustRuntime().db, input.libraryId);
    forgetLibraryReachability();
    return removed;
  });

  // 拖动排序: 传进来的 id 顺序就是新顺序。只改索引, 不碰磁盘。
  handle("library:reorder", (_event, input: { ids: number[] }) =>
    reorderLibraries(mustRuntime().db, input.ids),
  );

  handle("library:rename", (_event, input: { libraryId: number; name: string }) => {
    mustLibrary(input.libraryId);
    return renameLibrary(mustRuntime().db, input.libraryId, input.name);
  });

  handle("library:set-organize", (_event, input: { libraryId: number; enabled: boolean }) => {
    const library = mustLibrary(input.libraryId);
    updateLibraryOrganize(mustRuntime().db, library.id, input.enabled);
    return { ...library, organizeEnabled: input.enabled };
  });

  handle("library:set-template", (_event, input: { libraryId: number; dimension: string }) => {
    const library = mustLibrary(input.libraryId);
    const template = dimensionTemplate(input.dimension);
    if (!template) throw new AppError(`未知维度: ${input.dimension}`, EXIT.USAGE, { dimension: input.dimension });
    updateLibraryTemplate(mustRuntime().db, library.id, template);
    return { ...library, template };
  });

  handle("scan:start", (_event, input: { libraryId: number; force?: boolean }) =>
    exclusive("扫描", async () => {
      return scan(mustRuntime(), {
        library: mustLibrary(input.libraryId),
        force: input.force === true,
        onEvent: (event: ScanEvent) => win?.webContents.send("scan:event", event),
      });
    }),
  );

  handle("scrape:pending", (_event, input: { limit?: number }) =>
    exclusive("刮削", async (signal) => {
      const rt = mustRuntime();
      // 走 *Task 版本: 它会在 tasks 表里留一行, 「任务」页才不是空的。
      const { task, result } = await scrapePendingTask(
        rt,
        {
          registry: sourceRegistry(),
          fixturesDir,
          sources: fixturesDir ? ["fixture"] : undefined,
          translator: await buildTranslator(),
          limit: input.limit ?? 20,
          concurrency: normalizeScrapeConcurrency(settings.scrapeConcurrency),
          signal,
          onProgress: (progress) => win?.webContents.send("scrape:progress", progress),
        },
        signal,
      );
      return result ?? { total: 0, reports: [], cancelled: true, taskId: task.id };
    }),
  );

  handle("llm:test", async () => {
    const config = resolveLlm(settings);
    if (!config) {
      throw new AppError("未配置 LLM", EXIT.NEEDS_INPUT, { hint: "先填地址、Key、模型并保存" });
    }
    // 代理走 Electron 的 session (系统代理或固定服务器), 这里不再自己解析
    const http = new HttpClient({ fetchImpl: browserFetch });
    const sample = await probeTranslator(http, config);
    return { ok: true, model: config.model, endpoint: config.baseUrl, sample };
  });

  handle("translate:pending", (_event, input: { limit?: number } = {}) =>
    exclusive("翻译", async (signal) => {
      const rt = mustRuntime();
      const translator = await buildTranslator();
      if (!translator) {
        throw new AppError("未配置 LLM 或未开启翻译", EXIT.NEEDS_INPUT, {
          hint: "到「设置」填 LLM 地址/Key/模型, 并打开翻译开关",
        });
      }
      // 先白嫖一次本地缓存: 早期版本把 title_original 冲掉的条目可以零成本恢复
      const repaired = repairTranslations(rt, translator);
      const { task, result } = await translatePendingTask(
        rt,
        {
          translator,
          limit: input.limit ?? 1000,
          signal,
          onProgress: (progress) => win?.webContents.send("translate:progress", progress),
        },
        signal,
      );
      return {
        ...(result ?? { count: 0, cancelled: true, reports: [], translated: 0, failed: 0, skipped: 0, taskId: task.id }),
        repaired: repaired.repaired,
      };
    }),
  );

  handle("translate:items", (_event, input: { keys?: unknown }) =>
    exclusive("翻译", async (signal) => {
      const rt = mustRuntime();
      const translator = await buildTranslator();
      if (!translator) throw new AppError("未配置 LLM 或未开启翻译", EXIT.NEEDS_INPUT);
      const keys = Array.isArray(input?.keys) ? input.keys.filter((key): key is string => typeof key === "string") : [];
      const { task, result } = await translateItemsTask(rt, { keys, translator }, signal);
      return (
        result ?? { taskId: task.id, count: 0, cancelled: true, reports: [], translated: 0, failed: 0, skipped: 0 }
      );
    }),
  );

  handle("translate:cancel", () => {
    currentAbort?.abort();
    return { cancelled: Boolean(currentAbort) };
  });

  handle("scrape:cancel", () => {
    const cancelled = Boolean(currentAbort);
    currentAbort?.abort();
    return { cancelled };
  });

  handle("item:list", async (_event, input: ItemListInput = {}) => {
    const rt = mustRuntime();
    // 逐字段转发, 少写一个界面上的筛选就静默失效 (漏过 state 与 sort)。
    const filters = {
      type: input.type,
      untyped: input.untyped,
      actor: input.actor,
      actors: input.actors,
      libraryId: input.libraryId,
      q: input.q,
      studio: input.studio,
      label: input.label,
      series: input.series,
      director: input.director,
      tag: input.tag,
      tags: input.tags,
      state: input.state,
      favorite: input.favorite,
      missing: input.missing,
      cracked: input.cracked,
      sort: input.sort,
    };
    const items = listItems(rt, { ...filters, limit: input.limit ?? 100, offset: input.offset ?? 0 });
    const covers = await coverUrlsFor(rt, items, await reachableLibraryIds(rt));
    // 集数角标只对剧集有意义 (电影没有集); 一批 key 查一次, 不是逐条查
    const showKeys = items.filter((item) => item.domain === "tv").map((item) => item.key);
    const stats = episodeStats(rt, showKeys);
    return {
      // 封面是本地缓存的文件, 走自定义协议给渲染进程读 (不给它 file:// 权限)
      items: items.map((item) => ({
        ...item,
        coverUrl: covers.get(item.key) ?? null,
        ...(item.domain === "tv" ? { episodeStats: stats[item.key] ?? { declared: 0, bound: 0 } } : {}),
      })),
      total: countItems(rt, filters),
      // 计数与列表同口径: 选了库就只算这个库, 否则"待刮削 N"会把别的库算进来
      pending: countPending(rt, { libraryId: input.libraryId }),
      exhausted: countExhausted(rt, { libraryId: input.libraryId }),
      // 收藏数不看当前筛选: 侧栏那个入口是"去看收藏", 点进去才套用筛选
      favorites: countFavorites(rt, { libraryId: input.libraryId }),
      // 缺封面数同理: 它是「去补图」的入口, 不是在当前筛选里再数一遍
      missingPoster: countMissingPoster(rt, { libraryId: input.libraryId }),
      cracked: countCracked(rt, { libraryId: input.libraryId }),
    };
  });

  /**
   * 当前筛选下的全部 key (不分页) —— 「全选全部 N 条」用。
   *
   * 不复用 item:list: 那要把每条的全部字段 + 封面路径 + 集数统计都算一遍, 2856 条
   * 光克隆就得几 MB, 而我们只想要一串 key。
   */
  handle("item:keys", (_event, input: ItemListInput = {}) => {
    const rt = mustRuntime();
    return {
      keys: listItemKeys(rt, {
        type: input.type,
        untyped: input.untyped,
        actor: input.actor,
        libraryId: input.libraryId,
        q: input.q,
        studio: input.studio,
        label: input.label,
        series: input.series,
        director: input.director,
        tag: input.tag,
        tags: input.tags,
        actors: input.actors,
        state: input.state,
        favorite: input.favorite,
        missing: input.missing,
        cracked: input.cracked,
        sort: input.sort,
      }),
    };
  });

  /** 筛选抽屉的候选值: 每个维度有哪些取值、各多少条 (按当前库统计)。 */
  handle("item:facets", (_event, input: { libraryId?: number } = {}) => itemFacets(mustRuntime(), { libraryId: input.libraryId }));

  handle(
    "files:unparsed",
    (_event, input: { libraryId?: number; limit?: number; offset?: number } = {}) => {
      const rt = mustRuntime();
      return {
        files: listFiles(rt, {
          libraryId: input.libraryId,
          unparsedOnly: true,
          limit: input.limit ?? 100,
          offset: input.offset ?? 0,
        }),
        total: countFiles(rt, { libraryId: input.libraryId, unparsedOnly: true }),
      };
    },
  );

  handle("data:open", async () => {
    const dir = mustRuntime().paths.dataDir;
    const error = await shell.openPath(dir);
    if (error) throw new AppError(`打不开数据目录: ${error}`, EXIT.RETRYABLE, { dir });
    return { dir };
  });

  // 详情面板"打开位置"要用: 这个番号在磁盘上的文件。
  handle("item:files", (_event, key: string) => {
    const rt = mustRuntime();
    return rt.db
      .all<{ path: string; size: number }>("select path, size from media_files where number = ? order by path", [key])
      .map((row) => ({ path: row.path, size: row.size }));
  });

  /**
   * 手动改内容类型。类型决定刮削路由与 {content_type} 目录模板, 所以只给
   * 人在详情面板里显式改; 自动改只发生在 scan 对"从没刮过网络"的条目。
   */
  /** 批量: 按当前解析器找出判错的条目; apply 才真的改。 */
  handle("item:retype-detect", (_event, input: { apply?: boolean } = {}) => {
    const changes = detectRetypes(mustRuntime(), { apply: input.apply === true });
    return { applied: input.apply === true, changes };
  });

  handle("item:retype", (_event, input: { key: string; contentType: string }) => {
    const rt = mustRuntime();
    const result = retypeItem(rt, input.key, input.contentType);
    return { ...result, item: getItem(rt, input.key) };
  });

  /**
   * 在资源管理器里定位。
   *
   * `shell.showItemInFolder` 对不存在的路径**什么都不做也不报错** —— 表现就是"点了没反应"。
   * 索引比磁盘旧是常态(用户用别的程序删了片、换了硬盘), 所以这里先看一眼在不在,
   * 不在就把话说清楚, 让人知道是"文件没了"而不是"按钮坏了"。
   */
  /**
   * 自绘标题栏的窗口控制。
   *
   * `frame: false` 之后系统的最小化/最大化/关闭都没了, 只能由渲染进程点、主进程做 ——
   * 所以这三个必须走 IPC, 而不是 window.close() 之类的网页 API(那会退化成"隐藏")。
   */
  handle("window:minimize", () => win?.minimize());
  handle("window:toggle-maximize", () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  handle("window:close", () => win?.close());
  handle("window:is-maximized", () => win?.isMaximized() ?? false);
  handle("window:toggle-devtools", () => {
    if (!win) return false;
    win.webContents.isDevToolsOpened() ? win.webContents.closeDevTools() : win.webContents.openDevTools({ mode: "detach" });
    return win.webContents.isDevToolsOpened();
  });

  handle("files:reveal", (_event, path: string) => {
    if (!existsSync(path)) return { ok: false as const, reason: "missing" as const, path };
    shell.showItemInFolder(path);
    return { ok: true as const, path };
  });

  // NFO 双向同步: Emby/Jellyfin 读的是文件, 不是这个库。
  // 一次过: 库里没网络数据的读 nfo 入库, 有数据的把库写回 nfo。
  // 网络盘上 4000 个文件很慢, 所以任务是异步 + 并发 + 逐条回报进度, 并且能被「停止」打断。
  handle(
    "nfo:sync",
    (
      _event,
      input: { libraryId?: number; number?: string; numbers?: string[]; apply?: boolean; includeUnscraped?: boolean; writeOnly?: boolean } = {},
    ) =>
      exclusive("同步 NFO", async (signal) => {
        const rt = mustRuntime();
        // 影视库和番号制是两套 nfo: 影视只写(剧级 tvshow.nfo + 集级 episodedetails),
        // 番号制双向。以前不分域, 影视文件被 av 那套覆盖成 <movie>/<num>,
        // 下一次「整理」再覆盖回去 —— 两个写手打架, 待办里的数字也永远清不掉。
        const target = input.libraryId !== undefined ? findLibrary(rt.db, String(input.libraryId)) : undefined;
        if (target && target.domain !== "av") {
          const tvOptions = {
            libraryId: target.id,
            apply: input.apply === true,
            ...(Array.isArray(input.numbers) ? { keys: input.numbers } : {}),
            onProgress: (progress: { index: number; total: number; key: string; action: string }) =>
              win?.webContents.send("nfo:progress", progress),
          };
          // 真写盘要留任务行(历史里能看跑到哪、失败在哪), 干跑不留
          const report =
            input.apply === true
              ? ((await exportTvNfoTask(rt, tvOptions, signal)).result ?? (await exportTvNfo(rt, tvOptions)))
              : await exportTvNfo(rt, tvOptions);
          // 统一成渲染进程已经认识的那套字段(它只关心 新建/写回/跳过/失败 与清单)
          return {
            dryRun: report.dryRun,
            scanned: report.shows,
            imported: 0,
            written: report.updated,
            created: report.created,
            skipped: report.skipped,
            errors: report.errors,
            cancelled: report.cancelled,
            entries: report.entries.map((entry) => ({
              number: entry.key,
              path: entry.path,
              nfoPath: entry.path,
              action: entry.action,
              changed: entry.changed,
              ...(entry.error ? { error: entry.error } : {}),
            })),
          };
        }
        const options = {
          ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
          ...(input.number ? { number: input.number } : {}),
          ...(Array.isArray(input.numbers) ? { numbers: input.numbers.filter((key): key is string => typeof key === "string") } : {}),
          includeUnscraped: input.includeUnscraped === true,
          writeOnly: input.writeOnly === true,
        };
        const onProgress = (progress: { index: number; total: number; key: string; action: string }): void => {
          win?.webContents.send("nfo:progress", progress);
        };

        // 干跑不写任务行: 它不改库、不写盘, 只是"看看要做什么"。同一次同步在历史里
        // 只该有一条 —— 以前预览和写入各建一条, 看起来像跑了两次。
        if (input.apply !== true) {
          return syncNfo(rt, { ...options, signal, onProgress });
        }
        const { task, result } = await syncNfoTask(rt, { ...options, apply: true }, signal, onProgress);
        return result ?? { dryRun: false, scanned: 0, imported: 0, written: 0, created: 0, skipped: 0, errors: 0, cancelled: true, entries: [], taskId: task.id };
      }),
  );

  handle("tasks:list", (_event, input: { limit?: number } = {}) =>
    listTasks(mustRuntime(), { limit: input.limit ?? 20 }),
  );

  /**
   * 停止一个任务。
   *
   * 有两段路: 还没开始的 `queued` 直接改状态; 正在跑的只能 abort 进程内的那个信号 ——
   * 没有守护进程, 所以"停一个别的进程发起的任务"是做不到的, 这时要说清楚而不是假装成功。
   */
  handle("tasks:stop", (_event, input: { id: number }) => {
    const rt = mustRuntime();
    const task = getTask(rt, input.id);
    if (!task) throw new AppError(`任务不存在: ${input.id}`, EXIT.NOT_FOUND, { id: input.id });
    if (task.status === "queued") return { stopped: cancelTask(rt, input.id), reason: null };
    if (task.status !== "running") {
      throw new AppError(`任务已经结束 (${task.status})`, EXIT.USAGE, { id: input.id, status: task.status });
    }
    if (!currentAbort) {
      throw new AppError("这个任务不是本界面发起的, 停不了", EXIT.USAGE, {
        id: input.id,
        hint: "命令行里跑的任务要在命令行按 Ctrl+C",
      });
    }
    currentAbort.abort();
    return { stopped: true, reason: null };
  });

  handle("tasks:retry", (_event, input: { id: number; onlyFailed?: boolean }) => rerunTask(input.id, input.onlyFailed === true));

  // 失败详情来自任务日志(jsonl), 不在数据库里: 它是"记录", 不是"状态"。
  handle("tasks:failures", (_event, input: { id: number; limit?: number }) => taskFailures(mustRuntime(), input.id, input.limit ?? 200));

  handle("item:get", async (_event, number: string) => {
    const rt = mustRuntime();
    const item = getItem(rt, number);
    // 详情页要显示图, 与列表用同一套解析 (缓存 → 视频旁现成图)
    if (!item) return null;
    const coverUrl = (await coverUrlsFor(rt, [item], await reachableLibraryIds(rt))).get(item.key) ?? null;
    //
    // 详情页另外要一张横版「完整展开图」: 番号域是包装展开图原图, 影视域是 TMDB 横版 backdrop。
    // 只在这一个条目的详情请求里算 (列表页不需要, 100 条都去读盘解析图片尺寸会把主线程堵住)。
    // 仅作界面预览/放大用 —— 整理与 Emby 的 poster 位仍然读 cachedPoster, 不读这张。
    const wide = item.domain && item.domain !== "av" ? cachedWideThumb(rt, item) : cachedPanorama(rt, item);
    return {
      ...item,
      coverUrl,
      panoramaUrl: wide ? versioned("kura-res", wide.path, wide.mtime) : null,
    };
  });

  handle("item:update", (_event, input: { key: string; pin?: string[]; unpin?: string[] }) =>
    updateItem(mustRuntime(), { key: input.key, pin: input.pin as never, unpin: input.unpin as never }),
  );

  handle("scrape:keys", (_event, input: { keys: string[] }) =>
    exclusive("刮削", async (signal) => {
      const rt = mustRuntime();
      // 勾选里可能既有番号条目也有影视条目: 影视走 TMDB(按剧记账), 番号走来源路由。
      // 混在一起塞给番号来源就会得到"没有可用来源"—— 影视条目根本没有内容类型。
      const shows = input.keys.filter((key) => key.startsWith("tmdb:"));
      const numbers = input.keys.filter((key) => !key.startsWith("tmdb:"));
      const reports: { key: string; ok: boolean; fields?: string[]; error?: string; declined?: number; missing?: number }[] = [];
      let taskId: number | null = null;
      if (shows.length > 0) {
        const tmdb = await tmdbClient(rt);
        if (!tmdb) throw new AppError("未配置 TMDB API Key", EXIT.NEEDS_INPUT);
        for (const key of shows) {
          if (signal.aborted) break;
          try {
            const report = await scrapeShow(rt, { key, tmdb, saveImages: rt.settings.saveImages !== false, signal });
            reports.push({ key, ok: report.ok, fields: report.fields, ...(report.error ? { error: report.error } : {}), declined: report.declared, missing: report.missing });
          } catch (err) {
            reports.push({ key, ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      if (numbers.length === 0) {
        return { taskId, total: input.keys.length, reports, cancelled: signal.aborted };
      }
      const { task, result } = await scrapeKeysTask(
        rt,
        {
          keys: numbers,
          registry: sourceRegistry(),
          fixturesDir,
          sources: fixturesDir ? ["fixture"] : undefined,
          translator: await buildTranslator(),
          concurrency: normalizeScrapeConcurrency(settings.scrapeConcurrency),
        },
        signal,
      );
      taskId = task.id;
      const merged = [...reports, ...(result?.reports ?? [])];
      return result
        ? { ...result, taskId, total: input.keys.length, reports: merged }
        : { taskId, total: input.keys.length, reports: merged, cancelled: true };
    }),
  );

  handle("resource:fetch", (_event, input: { key: string }) =>
    exclusive("下载海报", async () => {
      const rt = mustRuntime();
      let item = getItem(rt, input.key);
      if (!item) throw new AppError(`条目不存在: ${input.key}`, EXIT.NOT_FOUND);

      // 从 nfo 恢复的条目没有图片 URL(元数据来自盘上的 nfo), 但身份还在 ——
      // 按 TMDB 身份现查一次, 把图地址补回库里, 再下载。以前这里直接报
      // "该条目没有图片 URL", 于是换电脑恢复出来的条目永远补不上海报。
      const client = await tmdbClient(rt);
      if (client) await refillArtworkUrls(rt, client, input.key);
      item = getItem(rt, input.key) ?? item;

      const result = await downloadPoster(rt, createHttp(), item);
      if (!result.poster && !result.thumb) {
        throw new AppError(
          result.tried.length === 0
            ? client
              ? "TMDB 那边也没给这张图 (可能这个条目在 TMDB 上没有海报)"
              : "该条目没有图片 URL, 而且没配 TMDB key —— 在设置里填一个就能补"
            : "图片下载失败",
          EXIT.RETRYABLE,
        );
      }
      const file = (resource: { path: string; size: number } | null) =>
        resource ? { path: resource.path, size: resource.size } : null;
      // 顺手把图放到视频旁边: 只在设置里没关掉时做, 只读盘上失败也不影响缓存。
      const placed =
        settings.saveImages !== false
          ? await placeImagesBesideVideo(rt, item, { poster: result.poster, thumb: result.thumb, panorama: result.panorama })
          : { saved: [], skipped: [], removed: [], errors: [] };
      return {
        key: input.key,
        poster: file(result.poster),
        thumb: file(result.thumb),
        saved: placed.saved.length,
        // 旧版本把 147×200 的竖版小图写成了 <番号>-thumb, Emby 会拉变形; 这次顺手删掉。
        removed: placed.removed,
        saveErrors: placed.errors,
      };
    }),
  );

  // 手机局域网播放: 开关状态/地址查询, 启动/停止都是独立 IPC (ADR 0012)。
  handle("lanplay:status", () => lanStatus());
  handle("lanplay:start", async () => {
    const rt = mustRuntime();
    const status = await startLanService();
    const saved = saveSettings(rt.paths, { lanPlay: status.running });
    settings = saved;
    rt.settings = saved;
    return status;
  });
  handle("lanplay:stop", async () => {
    const rt = mustRuntime();
    await stopLanService();
    lanError = null;
    const saved = saveSettings(rt.paths, { lanPlay: false });
    settings = saved;
    rt.settings = saved;
    return lanStatus();
  });
  // 可选硬件转码: 只改本机 config.json, LAN HTTP API 没有任何修改入口。
  handle("lanplay:set-hardware", async (_event, enabled: boolean) => {
    const rt = mustRuntime();
    const saved = saveSettings(rt.paths, { lanHardwareTranscode: enabled === true });
    settings = saved;
    rt.settings = saved;
    resetLanHardwareEncoderCache();
    if (saved.lanHardwareTranscode) warmLanHardwareTranscode(true);
    return lanStatus();
  });

  handle("config:get", () => ({
    path: settingsPath(mustRuntime().paths),
    settings: maskSettings(refreshSettings()),
    dmmConfigured: isDmmConfigured(resolveDmmEnv(settings)),
    /** 环境变量优先; 提示用户实际生效的是哪一层。 */
    dmmFromEnv: Boolean(process.env.KURA_DMM_API_ID || process.env.KURA_DMM_AFFILIATE_ID),
    /** 影视域的唯一来源凭据。没有它, 绑定与刮削都会在第一次请求时停下。 */
    tmdbConfigured: Boolean(resolveTmdbEnv(settings).apiKey),
    tmdbFromEnv: Boolean(process.env.KURA_TMDB_API_KEY),
    // 渲染进程不能 import core, 所以默认词表从这边给 (界面「恢复默认」用)
    crackedKeywordsDefault: DEFAULT_CRACKED_KEYWORDS,
    javdbCookieFromEnv: Boolean(process.env.KURA_JAVDB_COOKIE),
  }));

  handle(
    "config:set",
    async (
      _event,
      patch: {
        apiId?: string;
        affiliateId?: string;
        proxy?: string;
        llmBaseUrl?: string;
        llmApiKey?: string;
        llmModel?: string;
        translate?: boolean;
        saveImages?: boolean;
        suggestAliases?: boolean;
        scrapeConcurrency?: number;
        crackedKeywords?: string[];
        javdbCookie?: string;
        tmdbApiKey?: string;
      },
    ) => {
      const rt = mustRuntime();
      const dmm: { apiId?: string; affiliateId?: string } = {};
      if (patch.apiId !== undefined) dmm.apiId = patch.apiId;
      if (patch.affiliateId !== undefined) dmm.affiliateId = patch.affiliateId;
      const llm: { baseUrl?: string; apiKey?: string; model?: string } = {};
      if (patch.llmBaseUrl !== undefined) llm.baseUrl = patch.llmBaseUrl;
      if (patch.llmApiKey !== undefined) llm.apiKey = patch.llmApiKey;
      if (patch.llmModel !== undefined) llm.model = patch.llmModel;
      // 先落盘, 再写回两处内存: 模块级 `settings`(本文件) 和 `rt.settings`(core 里所有
      // `rt.settings` 的读者)。漏掉后者就会出现"填了 key 不生效, 重启才好"。
      const saved = saveSettings(rt.paths, {
        dmm,
        proxy: patch.proxy,
        llm,
        translate: patch.translate,
        ...(patch.saveImages !== undefined ? { saveImages: patch.saveImages } : {}),
        ...(patch.suggestAliases !== undefined ? { suggestAliases: patch.suggestAliases } : {}),
        ...(patch.scrapeConcurrency !== undefined ? { scrapeConcurrency: patch.scrapeConcurrency } : {}),
        ...(patch.crackedKeywords !== undefined ? { crackedKeywords: patch.crackedKeywords } : {}),
        ...(patch.javdbCookie !== undefined ? { javdbCookie: patch.javdbCookie } : {}),
        ...(patch.tmdbApiKey !== undefined ? { tmdbApiKey: patch.tmdbApiKey.trim() } : {}),
      });
      settings = saved;
      rt.settings = saved;
      await applyProxy();
    return {
      settings: maskSettings(settings),
      dmmConfigured: isDmmConfigured(resolveDmmEnv(settings)),
      tmdbConfigured: Boolean(resolveTmdbEnv(settings).apiKey),
      llmConfigured: Boolean(resolveLlm(settings)),
      translate: translateEnabled(settings),
      suggestAliases: settings.suggestAliases !== false,
      pendingTranslation: translateEnabled(settings) ? countPendingTranslation(rt) : 0,
      translation: translateEnabled(settings) ? translationStats(rt) : null,
      dimensions: DIMENSIONS,
      // 界面那个「恢复默认」要知道默认表长什么样 (渲染进程不能 import core)
      crackedKeywordsDefault: DEFAULT_CRACKED_KEYWORDS,
    };
  });

  /**
   * 代理自查: 报出"配置的是什么"和"实际在用的是什么", 以及端口通不通。
   * 代理类故障的排查全靠这一步, 否则用户只会看到 net::ERR_PROXY_CONNECTION_FAILED。
   */
  handle("proxy:test", async () => {
    const configured = resolveProxy(settings) ?? "";
    const isAuto = configured === AUTO_PROXY;
    // 显式地址要探**它自己**: 以前一律探 127.0.0.1 的六个常见端口, 所以填
    // http://192.168.1.5:7890 时永远报"没有任何常见代理端口在监听" —— 配置其实是好的,
    // 错的是那句判定。本机候选只在 `auto` 下才有意义: 它要回答的是"该用哪个端口"。
    const configuredReachable = configured && !isAuto ? await probeProxyTarget(configured, 700) : null;
    const local = isAuto
      ? await Promise.all(
          proxyCandidates(process.platform).map(async (candidate) => ({
            candidate,
            reachable: await probeProxyTarget(candidate, 700),
          })),
        )
      : [];
    return {
      configured,
      effective: effectiveProxy.mode === "fixed" ? effectiveProxy.rules : "(Windows 系统代理 / 直连)",
      // null = 没填具体地址(跟随系统), 不是"不可达"
      configuredReachable,
      reachable: local.filter((entry) => entry.reachable).map((entry) => entry.candidate),
    };
  });

  handle("dmm:test", async (_event, probe?: string) => {
    const source = createDmmSource(createHttp(), resolveDmmEnv(settings));
    const availability = sourceAvailability(source);
    if (availability.status !== "ready") return { ok: false, ...availability };

    const code = (probe || "SSIS-001").toUpperCase();
    try {
      const fields = await source.fetch(
        { value: code, number: code, contentType: "censored" },
        { fixturesDir: null },
      );
      return {
        ok: Boolean(fields),
        status: fields ? "ok" : "empty",
        probe: code,
        fields: fields ? Object.keys(fields) : [],
      };
    } catch (err) {
      return { ok: false, status: "error", probe: code, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // 影视库是另一套形状(剧目录 / Season 目录 / SxxEyy 文件名), 不走模板
  handle("organize:preview", (_event, input: { libraryId: number }) => {
    const library = mustLibrary(input.libraryId);
    return library.domain === "av"
      ? organize(mustRuntime(), { library })
      : organizeVideo(mustRuntime(), { library });
  });

  // 真搬运走任务: 搬几百个文件 + 写上千份 nfo 要好几分钟, 这一步又会**移动用户文件**,
  // 不给进度、不能停、关掉窗口就不知道跑到哪, 说不过去。
  handle("organize:apply", (_event, input: { libraryId: number }) =>
    exclusive("整理", async (signal) => {
      const rt = mustRuntime();
      const { task, report } = await organizeTask(
        rt,
        { libraryId: input.libraryId, apply: true },
        signal,
        (progress) => win?.webContents.send("organize:progress", progress),
      );
      return { ...(report ?? {}), taskId: task.id };
    }),
  );
}

/**
 * 崩溃要留痕。
 *
 * 事故现场: 用户同步 NFO 到第 699/1,695 条时窗口消失, 任务表只留下 `interrupted`
 * ("宿主进程已退出") —— 因为 Node 从 v15 起把未处理的 rejection 直接当致命错误,
 * 主进程一死就没有任何日志。APPCRASH 的 dump 在 WER 里, 但那不是用户能给我看的东西。
 */
function logFatal(kind: string, detail: unknown): void {
  const message = detail instanceof Error ? `${detail.message}\n${detail.stack ?? ""}` : String(detail);
  try {
    const { logDir, dataDir } = resolvePaths();
    const line = `[${new Date().toISOString()}] ${kind} dataDir=${dataDir}\n${message}\n\n`;
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, "crash.log"), line, "utf8");
  } catch {
    // 连日志都写不了就没办法了, 至少别在错误处理里再抛一次
  }
  console.error(`[${kind}]`, detail);
}

/**
 * 慢 IPC 留痕。
 *
 * 动机: 用户报「点一下就未响应」, 但本机复现不出来 —— 每个操作都在 10ms 内。差别在
 * 媒体盘: 同步 stat/readdir 落在一块慢盘上, 一条就是几十秒, 而主进程是单线程,
 * 整个 IPC 队列陪着一起等。没有度量就只能猜"是哪条路径", 猜错就是白改。
 *
 * 所以把每个 handler 的耗时记下来, 超过阈值写一行。用户复现一次, 日志直接指认
 * 是哪个 channel、卡了多少毫秒 —— 比任何猜测都快。
 *
 * 主进程被同步阻塞时, **同期别的 handler 也会一起变慢**; 看到一片 channel 同时
 * 几百毫秒, 说明卡的不是它们, 而是中间夹着的那次同步 IO。
 */
const SLOW_IPC_MS = 150;

function logSlowIpc(channel: string, ms: number): void {
  const line = `[${new Date().toISOString()}] ${String(ms).padStart(6)}ms  ${channel}\n`;
  try {
    const { logDir } = resolvePaths();
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, "slow-ipc.log"), line, "utf8");
  } catch {
    // 日志写不了也要让 console 有痕迹 (dev 壳的 stderr 能直接看到)
  }
  console.warn(`[slow-ipc] ${ms}ms ${channel}`);
}

process.on("uncaughtException", (err) => logFatal("uncaughtException", err));
process.on("unhandledRejection", (reason) => logFatal("unhandledRejection", reason));

// 第二个实例聚焦已有窗口: 两个 GUI 同时写库虽然 WAL 扛得住, 但用户会困惑。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(async () => {
    try {
      runtime = await openRuntime();
      settings = runtime.settings;
    } catch (err) {
      // 启动失败要落盘: 弹窗会被手快关掉, 但日志不会
      const message = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
      try {
        const { logDir, dataDir } = resolvePaths();
        await mkdir(logDir, { recursive: true });
        await writeFile(join(logDir, "startup.log"), `[${new Date().toISOString()}] dataDir=${dataDir}\n${message}\n\n`, {
          flag: "a",
          encoding: "utf8",
        });
      } catch {
        // 写日志再失败就只能靠弹窗了
      }
      dialog.showErrorBox("无法初始化数据库", err instanceof Error ? err.message : String(err));
      app.exit(EXIT.INTERNAL);
      return;
    }
    await applyProxy();
    registerProtocols();
    registerIpc();
    if (settings.lanPlay === true) {
      // 先起服务再建窗口: 界面第一次查状态就是 running, 不会显示成"开关开了但没跑"。
      const status = await startLanService();
      if (!status.running) {
        // 上次开着但这次端口全被占 / 网卡异常: 落成关闭, 界面能看到错误并可重试。
        const saved = saveSettings(mustRuntime().paths, { lanPlay: false });
        settings = saved;
        mustRuntime().settings = saved;
      }
    }
    await createWindow();
  });

  // 渲染进程被杀(内存/GPU/自相残杀)时主进程还在, 界面却没了 —— 记下原因和退出码
  app.on("child-process-gone", (_event, details) => {
    logFatal("child-process-gone", `${details.type} ${details.reason} exitCode=${details.exitCode}`);
  });

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) await createWindow();
  });

  // 关窗即退出: 这是"只在打开软件时运行"的硬约束, macOS 也不驻留 Dock。
  app.on("window-all-closed", () => {
    stopLanServiceSync();
    runtime?.close();
    runtime = null;
    app.quit();
  });

  app.on("before-quit", () => {
    stopLanServiceSync();
    runtime?.close();
    runtime = null;
  });
}
