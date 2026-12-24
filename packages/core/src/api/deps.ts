/**
 * service 层宿主注入依赖 (桌面传 Chromium 网络栈 / TMDB 客户端; 服务端/CLI 用 core 默认)。
 */
import type { Runtime } from "../runtime";
import { resolveDmmEnv, resolveJavdbCookie, resolveLlm, resolveProxyUrl, translateEnabled } from "../config";
import { HttpClient } from "../net/http";
import { defaultSources, type Registry } from "../sources";
import { createTmdbClient, type TmdbClient } from "../sources/tmdb";
import { openTranslator, type Translator } from "../llm/translate";
import type { ApiEventSink } from "./events";

export interface ApiDeps {
  sources?: () => Registry;
  translator?: () => Promise<Translator | null>;
  fixturesDir?: string | null;
  concurrency?: number;
  sink?: ApiEventSink;
  /** 宿主 HTTP 客户端工厂 (桌面用 Chromium net.fetch; 默认 core Node HttpClient)。 */
  http?: () => HttpClient;
  /** 宿主 TMDB 客户端 (桌面混合网络栈); 不传按当前设置用 Node HttpClient 现建。 */
  tmdb?: () => Promise<TmdbClient | null>;
}

/**
 * 默认 HttpClient 按当前设置 + 环境变量解析代理 (`KURA_PROXY` 覆盖 config, 支持 `auto`)。
 *
 * 用 `proxyResolver` 惰性解析: `resolveProxyUrl` 是 async (auto 要探测端口), 保持
 * `httpFor` 同步签名不变, 同时不因为建客户端就触发探测。桌面注入 `deps.http`
 * (Chromium net.fetch, 自带系统代理) 时行为完全不变。
 */
export function httpFor(rt: Runtime, deps: ApiDeps = {}): HttpClient {
  return deps.http ? deps.http() : new HttpClient({ proxyResolver: () => resolveProxyUrl(rt.settings) });
}

export function sourcesFor(rt: Runtime, deps: ApiDeps = {}): Registry {
  if (deps.sources) return deps.sources();
  return defaultSources({
    http: httpFor(rt, deps),
    dmm: resolveDmmEnv(rt.settings),
    javdbCookie: resolveJavdbCookie(rt.settings),
  });
}

export async function translatorFor(rt: Runtime, deps: ApiDeps = {}): Promise<Translator | null> {
  if (deps.translator) return deps.translator();
  if (!translateEnabled(rt.settings)) return null;
  return openTranslator(rt, httpFor(rt, deps), resolveLlm(rt.settings));
}

export async function tmdbFor(rt: Runtime, deps: ApiDeps = {}): Promise<TmdbClient | null> {
  if (deps.tmdb) return deps.tmdb();
  const env = resolveTmdbEnvSafe(rt);
  if (!env) return null;
  return createTmdbClient({ http: httpFor(rt, deps), env });
}

function resolveTmdbEnvSafe(rt: Runtime): { apiKey?: string } | null {
  const apiKey = process.env.KURA_TMDB_API_KEY?.trim() || rt.settings.tmdbApiKey?.trim() || undefined;
  return apiKey ? { apiKey } : null;
}

export function fixtureSourcesOption(deps: ApiDeps): { fixturesDir: string | null; sources?: string[] } {
  const fixturesDir = deps.fixturesDir ?? null;
  return fixturesDir ? { fixturesDir, sources: ["fixture"] } : { fixturesDir };
}
