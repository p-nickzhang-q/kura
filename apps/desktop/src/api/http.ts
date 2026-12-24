import { normalizeToken } from "./token";
import type { KuraApi, KuraCapabilities, KuraFsList } from "./types";

/**
 * 浏览器传输 (ADR 0028 P3): fetch (Bearer) + SSE (/api/events) 实现同一份 KuraApi。
 *
 * 口径:
 *  - API 请求把 token 放 `Authorization: Bearer`, 不放 URL (不进入浏览器历史/日志);
 *  - 图片 (`imageUrl`) 与 SSE (`EventSource`) 不能带头, 只能带 `?token=` (服务端同样接受);
 *  - 写操作的确认两步 (`preview → confirm:true`) 由这里用 confirm 回调串起来; 回调默认为
 *    `window.confirm`, 测试可注入; 任何日志/错误信息都不含 token。
 */

export class KuraHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly exitCode: number | undefined;
  constructor(message: string, status: number, code?: string, exitCode?: number) {
    super(message);
    this.name = "KuraHttpError";
    this.status = status;
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface ConfirmPrompt {
  message: string;
  detail?: string;
}

export interface KuraEventSourceLike {
  addEventListener(type: string, listener: (event: { data?: string }) => void): void;
  removeEventListener(type: string, listener: (event: { data?: string }) => void): void;
  close(): void;
}
export type KuraEventSourceFactory = (url: string) => KuraEventSourceLike;

export interface HttpClientOptions {
  token: string;
  /** 测试或非浏览器环境可传绝对地址; 浏览器里留空走同源相对路径。 */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  eventSourceImpl?: KuraEventSourceFactory;
  confirm?: (prompt: ConfirmPrompt) => boolean | Promise<boolean>;
}

type EventChannel =
  | "scan:event"
  | "scrape:progress"
  | "translate:progress"
  | "nfo:progress"
  | "organize:progress"
  | "suggest:progress"
  | "bind:progress";

type ApiResult<K extends keyof KuraBridge> = Awaited<ReturnType<KuraBridge[K]>>;

function defaultEventSource(url: string): KuraEventSourceLike {
  return new EventSource(url) as unknown as KuraEventSourceLike;
}

export function createHttpApi(options: HttpClientOptions): KuraApi {
  const token = normalizeToken(options.token) ?? "";
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const confirmImpl =
    options.confirm ??
    ((prompt: ConfirmPrompt): boolean => {
      if (typeof globalThis.confirm !== "function") return false;
      return globalThis.confirm(prompt.detail ? `${prompt.message}\n\n${prompt.detail}` : prompt.message);
    });
  const escapedToken = encodeURIComponent(token);

  async function requestText(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function requestJson<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await requestText(method, path, body);
    const text = await res.text();
    let data: unknown = null;
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      const record = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
      const message = record && typeof record.error === "string" ? record.error : `请求失败 (HTTP ${res.status})`;
      const code = record && typeof record.code === "string" ? record.code : undefined;
      const exitCode = record && typeof record.exitCode === "number" ? record.exitCode : undefined;
      throw new KuraHttpError(message, res.status, code, exitCode);
    }
    return data as T;
  }

  const getJson = <T>(path: string): Promise<T> => requestJson<T>("GET", path);
  const postJson = <T>(path: string, body: unknown = {}): Promise<T> => requestJson<T>("POST", path, body);

  const askConfirm = async (prompt: ConfirmPrompt): Promise<boolean> => Boolean(await confirmImpl(prompt));

  // ---- SSE: 一条共享流, 按 channel 分发给各订阅回调; 最后一个回调退订时关连接 ----
  const listeners = new Map<EventChannel, Set<(payload: unknown) => void>>();
  let eventSource: KuraEventSourceLike | null = null;

  const ensureEvents = (): void => {
    if (eventSource) return;
    const factory = options.eventSourceImpl ?? defaultEventSource;
    const source = factory(`${baseUrl}/api/events?token=${escapedToken}`);
    eventSource = source;
    source.addEventListener("message", (event) => {
      const raw = event?.data;
      if (typeof raw !== "string" || !raw) return;
      let parsed: { channel?: unknown; payload?: unknown };
      try {
        parsed = JSON.parse(raw) as { channel?: unknown; payload?: unknown };
      } catch {
        return;
      }
      if (typeof parsed.channel !== "string") return;
      const bucket = listeners.get(parsed.channel as EventChannel);
      if (!bucket) return;
      for (const callback of [...bucket]) callback(parsed.payload);
    });
  };

  const closeEventsIfIdle = (): void => {
    let total = 0;
    for (const bucket of listeners.values()) total += bucket.size;
    if (total > 0) return;
    if (eventSource) {
      try {
        eventSource.close();
      } catch {
        // 已经关了
      }
      eventSource = null;
    }
  };

  const subscribe = (channel: EventChannel, callback: (payload: never) => void): (() => void) => {
    let bucket = listeners.get(channel);
    if (!bucket) {
      bucket = new Set();
      listeners.set(channel, bucket);
    }
    const entry = callback as unknown as (payload: unknown) => void;
    bucket.add(entry);
    ensureEvents();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = listeners.get(channel);
      current?.delete(entry);
      closeEventsIfIdle();
    };
  };

  const withTokenQuery = (path: string): string => {
    if (!token) return path;
    const sep = path.includes("?") ? "&" : "?";
    return `${path}${sep}token=${escapedToken}`;
  };

  const normalizeCapabilities = (raw: unknown): KuraCapabilities => {
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    return {
      ...(typeof record.ffmpeg === "boolean" ? { ffmpeg: record.ffmpeg } : {}),
      ...(typeof record.ffprobe === "boolean" ? { ffprobe: record.ffprobe } : {}),
      ...(typeof record.transcode === "boolean" ? { transcode: record.transcode } : {}),
      revealInFolder: record.revealInFolder === true,
      organizeAvailable: record.organizeAvailable === true,
      organizeReason: typeof record.organizeReason === "string" ? record.organizeReason : null,
    };
  };

  const syntheticLanStatus = (): ApiResult<"lanPlayStatus"> => {
    let port = 8080;
    try {
      const u = new URL(baseUrl || (typeof location !== "undefined" ? location.origin : "http://localhost"));
      if (u.port) port = Number(u.port);
      else if (u.protocol === "https:") port = 443;
      else if (u.protocol === "http:") port = 80;
    } catch {
      // 相对地址: 保持默认端口
    }
    return {
      enabled: true,
      // 服务端宿主没有桌面那种硬编开关 (只由本机 config.json 决定), 网页侧固定报软件编码。
      hardwareTranscode: false,
      running: true,
      port,
      // 服务端本身就是网页入口; 不在页面里回显带 token 的完整地址
      urls: [],
      hasLanAddress: true,
      error: null,
    };
  };

  const api: KuraApi = {
    transport: "http",
    hasToken: Boolean(token),
    capabilities: async () => normalizeCapabilities(await getJson<unknown>("/api/capabilities")),
    imageUrl: (url) => {
      if (!url) return null;
      if (url.startsWith("data:") || url.startsWith("blob:")) return url;
      if (url.startsWith("kura-res://")) {
        try {
          const pathname = new URL(url).pathname.replace(/^\/+/, "");
          return withTokenQuery(`/api/resource?name=${encodeURIComponent(pathname)}`);
        } catch {
          return url;
        }
      }
      if (url.startsWith("/")) return withTokenQuery(url);
      return url;
    },
    fsList: (path) =>
      getJson<KuraFsList>(`/api/fs/list${path !== undefined ? `?path=${encodeURIComponent(path)}` : ""}`),

    info: () => getJson("/api/app-info"),
    libraries: () => getJson("/api/libraries"),
    addLibrary: (domain, root) => {
      const target = (root ?? "").trim();
      if (!target) return Promise.reject(new Error("浏览器添加媒体库需要选择目录（root）"));
      return postJson("/api/library/add", { root: target, ...(domain ? { domain } : {}) });
    },
    bindableDirs: (libraryId, paging) =>
      postJson("/api/file/dirs", {
        ...(libraryId === undefined ? {} : { libraryId }),
        ...(paging ?? {}),
      }),
    tmdbSearch: (kind, query) => postJson("/api/tmdb/search", { kind, query }),
    tmdbTest: (probeId) => postJson("/api/tmdb/test", probeId === undefined ? {} : { probeId }),
    tmdbSuggest: (libraryId, kind, dirs, ai) =>
      postJson("/api/tmdb/suggest", {
        ...(ai ? { ai: true } : {}),
        ...(libraryId === undefined ? {} : { libraryId }),
        ...(kind ? { kind } : {}),
        ...(dirs && dirs.length > 0 ? { dirs } : {}),
      }),
    onSuggestProgress: (callback) => subscribe("suggest:progress", callback as (payload: never) => void),
    onOrganizeProgress: (callback) => subscribe("organize:progress", callback as (payload: never) => void),
    onBindProgress: (callback) => subscribe("bind:progress", callback as (payload: never) => void),
    bindMany: (libraryId, items) => postJson("/api/file/bind-many", { libraryId, items }),
    unrecognizedDirs: (libraryId, limit) =>
      postJson("/api/file/unrecognized", {
        ...(libraryId === undefined ? {} : { libraryId }),
        ...(limit === undefined ? {} : { limit }),
      }),
    repairPaths: async (libraryId) => {
      const scope = libraryId === undefined ? {} : { libraryId };
      const dry = await postJson<Record<string, unknown>>("/api/library/repair-paths", scope);
      const repaired = Array.isArray(dry.repaired) ? dry.repaired : [];
      if (repaired.length === 0) return { ...(dry as object), applied: false } as ApiResult<"repairPaths">;
      const ok = await askConfirm({
        message: `有 ${repaired.length} 条索引路径是旧的`,
        detail:
          "文件已经整理到新位置, 但索引还指着旧路径 —— 所以「打开位置」没反应、" +
          "NFO 同步会往空目录里写。改索引不动任何视频文件" +
          (repaired.some((item) => Boolean((item as { orphanNfo?: string | null } | null)?.orphanNfo))
            ? "；旧位置那些没人读的 .nfo 会一并删掉。"
            : "。"),
      });
      if (!ok) return { ...(dry as object), applied: false } as ApiResult<"repairPaths">;
      const applied = await postJson<Record<string, unknown>>("/api/library/repair-paths", {
        ...scope,
        apply: true,
        confirm: true,
      });
      return applied as ApiResult<"repairPaths">;
    },
    relocateLibrary: async (libraryId, root) => {
      const target = (root ?? "").trim();
      if (!target) throw new Error("浏览器搬库根需要先选择新目录（root）");
      const dry = await postJson<Record<string, unknown>>("/api/library/relocate", { libraryId, root: target });
      const moved = typeof dry.moved === "number" ? dry.moved : 0;
      const missing = typeof dry.missing === "number" ? dry.missing : 0;
      if (moved === 0) return { ...dry, cancelled: false, applied: false } as ApiResult<"relocateLibrary">;
      const ok = await askConfirm({
        message: `把「${String(dry.library ?? "")}」搬到 ${String(dry.to ?? target)}?`,
        detail:
          `要改 ${moved} 条索引路径, 一个视频文件都不会动。` +
          (missing > 0
            ? `\n\n注意: 其中 ${missing} 条在新目录里找不到对应文件` +
              (missing === moved ? " —— 新目录是空的, 文件还没拷过来吧?" : "。")
            : "\n\n新目录里的文件都对得上。"),
      });
      if (!ok) return { ...dry, cancelled: false, applied: false } as ApiResult<"relocateLibrary">;
      const applied = await postJson<Record<string, unknown>>("/api/library/relocate", {
        libraryId,
        root: target,
        apply: true,
        confirm: true,
      });
      return { ...applied, cancelled: false } as ApiResult<"relocateLibrary">;
    },
    todoCounts: (libraryId) =>
      postJson("/api/todo/counts", libraryId === undefined ? {} : { libraryId }),
    todoFlags: (libraryId) =>
      postJson("/api/todo/flags", libraryId === undefined ? {} : { libraryId }),
    todoCleanup: (libraryId) =>
      postJson("/api/todo/cleanup", libraryId === undefined ? {} : { libraryId }),
    todoRecover: (libraryId) =>
      postJson("/api/todo/recover", libraryId === undefined ? {} : { libraryId }),
    recoverNfo: async (libraryId, apply) => {
      const dry = await postJson<Record<string, unknown>>("/api/nfo/recover", { libraryId });
      if (apply !== true) return { ...dry, confirmed: false } as ApiResult<"recoverNfo">;
      const shows = typeof dry.shows === "number" ? dry.shows : 0;
      const movies = typeof dry.movies === "number" ? dry.movies : 0;
      const files = typeof dry.files === "number" ? dry.files : 0;
      const locals = typeof dry.locals === "number" ? dry.locals : 0;
      const noTmdbId = Array.isArray(dry.noTmdbId) ? dry.noTmdbId : [];
      const ok = await askConfirm({
        message: `从 nfo 恢复 ${shows + locals} 个剧 + ${movies} 部电影?`,
        detail:
          `${files} 个文件会绑定到条目上, 元数据取自盘上的 nfo, 只补库里还空着的字段 —— ` +
          `已经刮过的不动, 也不会联网。` +
          (locals > 0
            ? `\n\n其中 ${locals} 个 nfo 只有标题没有 TMDB id (本地内容, 比如 B站投稿/讲座), ` +
              `会按标题加成本地条目 —— 之后可以随时改标题或删掉。`
            : "") +
          (noTmdbId.length ? `\n\n另有 ${noTmdbId.length} 个 nfo 连标题都没有, 跳过。` : ""),
      });
      if (!ok) return { ...dry, confirmed: false } as ApiResult<"recoverNfo">;
      const applied = await postJson<Record<string, unknown>>("/api/nfo/recover", {
        libraryId,
        apply: true,
        confirm: true,
      });
      return { ...applied, confirmed: true } as ApiResult<"recoverNfo">;
    },
    bindLocalDir: (libraryId, dir, paths, title, type) =>
      postJson("/api/file/bind-local", {
        libraryId,
        dir,
        ...(paths ? { paths } : {}),
        ...(title === undefined ? {} : { title }),
        ...(type ? { type } : {}),
      }),
    bindDir: (libraryId, dir, key, paths, season) =>
      postJson("/api/file/bind", {
        libraryId,
        dir,
        key,
        ...(paths ? { paths } : {}),
        ...(season === undefined ? {} : { season }),
      }),
    itemEpisodes: (key) => postJson("/api/item/episodes", { key }),
    itemDirs: (key) => postJson("/api/item/dirs", { key }),
    setDirSeason: (libraryId, dir, season, key) =>
      postJson("/api/file/set-season", {
        libraryId,
        dir,
        season,
        ...(key ? { key } : {}),
      }),
    spreadSeasons: (key, dir) =>
      postJson("/api/item/spread-seasons", { key, ...(dir ? { dir } : {}) }),
    rebindItem: (key, newKey) => postJson("/api/item/rebind", { key, newKey }),
    unbindItem: (key) => postJson("/api/item/unbind", { key }),
    mergeItem: (from, into) => postJson("/api/item/merge", { from, into }),
    favoriteItem: (key, favorite) => postJson("/api/item/favorite", { key, favorite: favorite === true }),
    scrapeShow: (key) => postJson("/api/scrape/show", { key }),
    scan: (libraryId, scanOptions = {}) =>
      postJson("/api/scan", { libraryId, force: scanOptions.force === true }),
    cleanupLibrary: (libraryId, apply) =>
      postJson("/api/library/cleanup", {
        libraryId,
        apply,
        ...(apply ? { confirm: true } : {}),
      }),
    removeLibrary: (libraryId) => postJson("/api/library/remove", { libraryId, confirm: true }),
    reorderLibraries: (ids) => postJson("/api/library/reorder", { ids }),
    renameLibrary: (libraryId, name) => postJson("/api/library/rename", { libraryId, name }),
    setLibraryTemplate: (libraryId, dimension) =>
      postJson("/api/library/set-template", { libraryId, dimension }),
    setLibraryOrganize: (libraryId, enabled) =>
      postJson("/api/library/set-organize", { libraryId, enabled }),
    scrapePending: (limit) =>
      postJson("/api/scrape", limit === undefined ? {} : { limit }),
    cancelScrape: () => postJson("/api/scrape/cancel"),
    onScrapeProgress: (callback) => subscribe("scrape:progress", callback as (payload: never) => void),
    translatePending: (limit) =>
      postJson("/api/translate", limit === undefined ? {} : { limit }),
    translateItems: (keys) => postJson("/api/translate/items", { keys }),
    cancelTranslate: () => postJson("/api/translate/cancel"),
    onTranslateProgress: (callback) => subscribe("translate:progress", callback as (payload: never) => void),
    items: (params) => postJson("/api/items/query", params ?? {}),
    itemKeys: (params) => postJson("/api/items/keys", params ?? {}),
    itemFacets: (params) => postJson("/api/items/facets", params ?? {}),
    item: (number) => postJson("/api/items/get", { key: number }),
    unparsedFiles: (params) => postJson("/api/files/unparsed", params ?? {}),
    minimizeWindow: async () => undefined,
    toggleMaximizeWindow: async () => false,
    closeWindow: async () => undefined,
    isWindowMaximized: async () => false,
    toggleDevTools: async () => false,
    onWindowState: () => () => undefined,
    revealFile: (path) => postJson("/api/files/reveal", { path }),
    proxyTest: () => postJson("/api/proxy/test"),
    itemFiles: (key) => postJson("/api/item/files", { key }),
    retypeItem: (key, contentType) => postJson("/api/item/retype", { key, contentType }),
    retypeDetect: (apply = false) => postJson("/api/item/retype-detect", { apply }),
    openDataDir: () => postJson("/api/data/open"),
    checkUpdate: () => getJson("/api/update-check"),
    syncNfo: (input = {}) => postJson("/api/nfo-sync", input),
    onNfoProgress: (callback) => subscribe("nfo:progress", callback as (payload: never) => void),
    tasks: async (limit) => {
      const result = await getJson<{ tasks: ApiResult<"tasks"> }>(
        `/api/tasks${limit === undefined ? "" : `?limit=${encodeURIComponent(String(limit))}`}`,
      );
      return result.tasks;
    },
    stopTask: (id) => postJson(`/api/tasks/${encodeURIComponent(String(id))}/cancel`),
    retryTask: (id, onlyFailed) =>
      postJson(`/api/tasks/${encodeURIComponent(String(id))}/retry`, { onlyFailed: onlyFailed === true }),
    taskFailures: (id, limit) =>
      getJson(
        `/api/tasks/${encodeURIComponent(String(id))}/failures${limit === undefined ? "" : `?limit=${encodeURIComponent(String(limit))}`}`,
      ),
    updateItem: (input) => postJson("/api/item/update", input),
    scrapeKeys: (keys) => postJson("/api/scrape/keys", { keys }),
    fetchPoster: (key) => postJson("/api/resource/fetch", { key }),
    organizePreview: (libraryId) => postJson("/api/organize/preview", { libraryId }),
    organizeApply: (libraryId) => postJson("/api/organize/apply", { libraryId, confirm: true }),
    configGet: () => getJson("/api/config"),
    lanPlayStatus: async () => syntheticLanStatus(),
    lanPlayStart: async () => syntheticLanStatus(),
    lanPlayStop: async () => syntheticLanStatus(),
    lanPlaySetHardware: async () => syntheticLanStatus(),
    configSet: (patch) => postJson("/api/config", patch),
    testDmm: (probe) => postJson("/api/dmm/test", probe === undefined ? {} : { probe }),
    testLlm: () => postJson("/api/llm/test"),
    onScanEvent: (callback) => subscribe("scan:event", callback as (payload: never) => void),
  };
  return api;
}
