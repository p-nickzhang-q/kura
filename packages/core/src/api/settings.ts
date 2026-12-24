/**
 * 设置与元信息 / 网络自检的传输无关 service (ADR 0017 P2)。
 *
 * 安全口径:
 *  - `config:get` / `config:set` 只回显 `maskSettings` 脱敏值; 密钥永不进日志或错误体;
 *  - 落盘走 `saveSettings` (0600);
 *  - 服务端用 core 的 Node `HttpClient`, 桌面注入 Chromium 栈 (`deps.http` / `deps.tmdb`)。
 */
import { connect } from "node:net";
import type { Runtime } from "../runtime";
import { AppError, EXIT, exitCodeName } from "../exit";
import {
  AUTO_PROXY,
  isDmmConfigured,
  maskSettings,
  normalizeScrapeConcurrency,
  proxyCandidates,
  resolveDmmEnv,
  resolveLlm,
  resolveProxy,
  resolveTmdbEnv,
  saveSettings,
  settingsPath,
  translateEnabled,
  type Settings,
} from "../config";
import { DIMENSIONS } from "../domain/dimensions";
import { DEFAULT_CRACKED_KEYWORDS } from "../domain/identify";
import { countPendingTranslation, translationStats } from "../tasks/translate";
import { createDmmSource } from "../sources/dmm";
import { sourceAvailability } from "../sources";
import { openAliasEngine } from "../llm/ai-title";
import { probeTranslator } from "../llm/translate";
import { suggestBindingsTask } from "../tasks/suggest";
import { checkUpdate } from "../update";
import type { FetchLike } from "../net/http";
import type { PathMapping } from "../path-map";
import { httpFor, sourcesFor, tmdbFor, type ApiDeps } from "./deps";
import { emitApiEvent } from "./events";
import { withLongTaskLock } from "./locks";
import type { JsonValue } from "./types";

/** `config:get` / `GET /api/config`: 脱敏回显 + 配置来源提示。 */
export function configGetApi(rt: Runtime): JsonValue {
  const settings = rt.settings;
  return {
    path: settingsPath(rt.paths),
    settings: maskSettings(settings),
    dmmConfigured: isDmmConfigured(resolveDmmEnv(settings)),
    dmmFromEnv: Boolean(process.env.KURA_DMM_API_ID || process.env.KURA_DMM_AFFILIATE_ID),
    tmdbConfigured: Boolean(resolveTmdbEnv(settings).apiKey),
    tmdbFromEnv: Boolean(process.env.KURA_TMDB_API_KEY),
    crackedKeywordsDefault: [...DEFAULT_CRACKED_KEYWORDS],
    javdbCookieFromEnv: Boolean(process.env.KURA_JAVDB_COOKIE),
  } as unknown as JsonValue;
}

export interface ConfigSetInput {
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
  serverToken?: string;
  pathMappings?: PathMapping[];
}

export interface ConfigSetResult {
  settings: Settings;
  dmmConfigured: boolean;
  tmdbConfigured: boolean;
  llmConfigured: boolean;
  translate: boolean;
  suggestAliases: boolean;
  pendingTranslation: number;
  translation: { total: number; translated: number; pending: number } | null;
  dimensions: typeof DIMENSIONS;
  crackedKeywordsDefault: string[];
}

/** `config:set` / `POST /api/config`: 写 config.json (0600), 更新 rt.settings, 只回脱敏值。 */
export function configSetApi(rt: Runtime, patch: ConfigSetInput = {}): JsonValue {
  const dmm: { apiId?: string; affiliateId?: string } = {};
  if (patch.apiId !== undefined) dmm.apiId = patch.apiId;
  if (patch.affiliateId !== undefined) dmm.affiliateId = patch.affiliateId;
  const llm: { baseUrl?: string; apiKey?: string; model?: string } = {};
  if (patch.llmBaseUrl !== undefined) llm.baseUrl = patch.llmBaseUrl;
  if (patch.llmApiKey !== undefined) llm.apiKey = patch.llmApiKey;
  if (patch.llmModel !== undefined) llm.model = patch.llmModel;

  const saved = saveSettings(rt.paths, {
    dmm,
    ...(patch.proxy !== undefined ? { proxy: patch.proxy } : {}),
    llm,
    ...(patch.translate !== undefined ? { translate: patch.translate } : {}),
    ...(patch.saveImages !== undefined ? { saveImages: patch.saveImages } : {}),
    ...(patch.suggestAliases !== undefined ? { suggestAliases: patch.suggestAliases } : {}),
    ...(patch.scrapeConcurrency !== undefined ? { scrapeConcurrency: patch.scrapeConcurrency } : {}),
    ...(patch.crackedKeywords !== undefined ? { crackedKeywords: patch.crackedKeywords } : {}),
    ...(patch.javdbCookie !== undefined ? { javdbCookie: patch.javdbCookie } : {}),
    ...(patch.tmdbApiKey !== undefined ? { tmdbApiKey: patch.tmdbApiKey.trim() } : {}),
    ...(patch.serverToken !== undefined ? { serverToken: patch.serverToken } : {}),
    ...(patch.pathMappings !== undefined ? { pathMappings: patch.pathMappings } : {}),
  });
  rt.settings = saved;
  const enabled = translateEnabled(saved);
  const result: ConfigSetResult = {
    settings: maskSettings(saved),
    dmmConfigured: isDmmConfigured(resolveDmmEnv(saved)),
    tmdbConfigured: Boolean(resolveTmdbEnv(saved).apiKey),
    llmConfigured: Boolean(resolveLlm(saved)),
    translate: enabled,
    suggestAliases: saved.suggestAliases !== false,
    pendingTranslation: enabled ? countPendingTranslation(rt) : 0,
    translation: enabled ? translationStats(rt) : null,
    dimensions: DIMENSIONS,
    crackedKeywordsDefault: [...DEFAULT_CRACKED_KEYWORDS],
  };
  return result as unknown as JsonValue;
}

/** `llm:test` / `POST /api/llm/test`。 */
export async function llmTestApi(rt: Runtime, deps: ApiDeps = {}): Promise<JsonValue> {
  const config = resolveLlm(rt.settings);
  if (!config) {
    throw new AppError("未配置 LLM", EXIT.NEEDS_INPUT, { hint: "先填地址、Key、模型并保存" });
  }
  const sample = await probeTranslator(httpFor(rt, deps), config);
  return { ok: true, model: config.model, endpoint: config.baseUrl, sample } as unknown as JsonValue;
}

/** `dmm:test` / `POST /api/dmm/test`。 */
export async function dmmTestApi(rt: Runtime, input: { probe?: string; deps?: ApiDeps } = {}): Promise<JsonValue> {
  const deps = input.deps ?? {};
  const source = createDmmSource(httpFor(rt, deps), resolveDmmEnv(rt.settings));
  const availability = sourceAvailability(source);
  if (availability.status !== "ready") return { ok: false, ...availability } as unknown as JsonValue;

  const code = (input.probe || "SSIS-001").toUpperCase();
  try {
    const fields = await source.fetch({ value: code, number: code, contentType: "censored" }, { fixturesDir: null });
    return {
      ok: Boolean(fields),
      status: fields ? "ok" : "empty",
      probe: code,
      fields: fields ? Object.keys(fields) : [],
    } as unknown as JsonValue;
  } catch (err) {
    return {
      ok: false,
      status: "error",
      probe: code,
      error: err instanceof Error ? err.message : String(err),
    } as unknown as JsonValue;
  }
}

/** `tmdb:test` / `POST /api/tmdb/test`。 */
export async function tmdbTestApi(rt: Runtime, input: { probeId?: number; deps?: ApiDeps } = {}): Promise<JsonValue> {
  const tmdb = await tmdbFor(rt, input.deps);
  if (!tmdb) return { ok: false, status: "missing-key", error: "未配置 TMDB API key" } as unknown as JsonValue;
  const id = Number.isInteger(input.probeId) && Number(input.probeId) > 0 ? Number(input.probeId) : 1399;
  try {
    const show = await tmdb.show(id, { seasons: [] });
    return (show
      ? { ok: true, status: "ok", probe: id, title: show.fields.title ?? null, originalTitle: show.originalTitle }
      : { ok: false, status: "empty", probe: id, error: "TMDB 没有这个 id" }) as unknown as JsonValue;
  } catch (err) {
    return {
      ok: false,
      status: err instanceof AppError ? exitCodeName(err.exitCode) : "ERROR",
      probe: id,
      error: err instanceof Error ? err.message : String(err),
    } as unknown as JsonValue;
  }
}

/** `tmdb:search` / `POST /api/tmdb/search`。 */
export async function tmdbSearchApi(
  rt: Runtime,
  input: { kind: unknown; query: string; deps?: ApiDeps },
): Promise<JsonValue> {
  const kind = input.kind === "movie" ? "movie" : input.kind === "tv" ? "tv" : null;
  if (!kind) throw new AppError("kind 只能是 tv 或 movie", EXIT.USAGE, { field: "kind" });
  const query = (input.query ?? "").trim();
  if (!query) throw new AppError("搜索词不能为空", EXIT.USAGE, { field: "query" });
  const tmdb = await tmdbFor(rt, input.deps);
  if (!tmdb) {
    throw new AppError("未配置 TMDB API key（设置页填写，或环境变量 KURA_TMDB_API_KEY）", EXIT.NEEDS_INPUT, {
      hint: "kura config set --tmdb-api-key <key>",
    });
  }
  return (await tmdb.search(kind, query)) as unknown as JsonValue;
}

/** `tmdb:suggest` / `POST /api/tmdb/suggest`: 只是建议, 不写库; 走长任务锁 + suggest:progress。 */
export async function tmdbSuggestApi(
  rt: Runtime,
  input: { libraryId?: number; kind?: "tv" | "movie"; dirs?: string[]; ai?: boolean; deps?: ApiDeps } = {},
): Promise<JsonValue> {
  const deps = input.deps ?? {};
  const tmdb = await tmdbFor(rt, deps);
  if (!tmdb) {
    return { suggestions: [], taskId: null, error: "未配置 TMDB API key（设置页填写）" } as unknown as JsonValue;
  }
  return withLongTaskLock(rt, "找绑定建议", async (signal) => {
    const wantAliases = rt.settings.suggestAliases !== false;
    const aliases = wantAliases ? await openAliasEngine(rt, httpFor(rt, deps), resolveLlm(rt.settings)) : null;
    const { task, result } = await suggestBindingsTask(
      rt,
      {
        tmdb,
        ...(aliases ? { aliases } : {}),
        ...(input.libraryId !== undefined ? { libraryId: input.libraryId } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.dirs && input.dirs.length > 0 ? { dirs: input.dirs } : {}),
        limit: 100,
        onProgress: (progress) => emitApiEvent(deps.sink, "suggest:progress", progress),
      },
      signal,
    );
    return {
      suggestions: result ?? [],
      taskId: task.id,
      error: null,
      cancelled: signal.aborted,
    } as unknown as JsonValue;
  });
}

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
    const finish = (ok: boolean): void => {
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

/** `proxy:test` / `POST /api/proxy/test`: 报配置 + 可达性 (不发带凭据请求)。 */
export async function proxyTestApi(
  rt: Runtime,
  input: { effective?: string; platform?: NodeJS.Platform } = {},
): Promise<JsonValue> {
  const configured = resolveProxy(rt.settings) ?? "";
  const isAuto = configured === AUTO_PROXY;
  const configuredReachable = configured && !isAuto ? await probeProxyTarget(configured, 700) : null;
  const local = isAuto
    ? await Promise.all(
        proxyCandidates(input.platform ?? process.platform).map(async (candidate) => ({
          candidate,
          reachable: await probeProxyTarget(candidate, 700),
        })),
      )
    : [];
  return {
    configured,
    effective: input.effective ?? (configured || "(系统代理 / 直连)"),
    configuredReachable,
    reachable: local.filter((entry) => entry.reachable).map((entry) => entry.candidate),
  } as unknown as JsonValue;
}

export interface AppInfoInput {
  version: string;
  fixturesDir?: string | null;
  deps?: ApiDeps;
}

/** `app:info` / `GET /api/app-info` (服务端版本来自 packages/server/version.ts)。 */
export function appInfoApi(rt: Runtime, input: AppInfoInput): JsonValue {
  const settings = rt.settings;
  const counts = rt.db.get<{ items: number; files: number; libraries: number }>(
    "select (select count(*) from items) as items, (select count(*) from media_files) as files, (select count(*) from libraries) as libraries",
  );
  const translate = translateEnabled(settings);
  return {
    version: input.version,
    dataDir: rt.paths.dataDir,
    dbRuntime: rt.dbInfo.runtime,
    schemaVersion: rt.schemaVersion,
    libraries: counts?.libraries ?? 0,
    items: counts?.items ?? 0,
    mediaFiles: counts?.files ?? 0,
    fixturesDir: input.fixturesDir ?? null,
    dmmConfigured: isDmmConfigured(resolveDmmEnv(settings)),
    tmdbConfigured: Boolean(resolveTmdbEnv(settings).apiKey),
    llmConfigured: Boolean(resolveLlm(settings)),
    translate,
    pendingTranslation: translate ? countPendingTranslation(rt) : 0,
    translation: translate ? translationStats(rt) : null,
    dimensions: DIMENSIONS,
    sources: sourcesFor(rt, input.deps)
      .list()
      .map((source) => ({ id: source.id, label: source.label, ...sourceAvailability(source) })),
  } as unknown as JsonValue;
}

/** `update:check` / `GET /api/update-check` (只提示, 不自动更新)。 */
export async function updateCheckApi(
  rt: Runtime,
  input: { version: string; fetchImpl?: FetchLike } = { version: "" },
): Promise<JsonValue> {
  const fetchImpl: FetchLike =
    input.fetchImpl ??
    ((url, init) =>
      fetch(url, {
        headers: init.headers,
        signal: init.signal,
        method: init.method,
        body: init.body,
      }));
  return (await checkUpdate({ current: input.version, fetch: fetchImpl })) as unknown as JsonValue;
}

/** 供测试/宿主复用的设置归一化 (不改全局)。 */
export function normalizedSettings(rt: Runtime): Settings {
  return { ...rt.settings, scrapeConcurrency: normalizeScrapeConcurrency(rt.settings.scrapeConcurrency) };
}
