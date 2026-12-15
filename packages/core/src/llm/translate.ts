import { createHash } from "node:crypto";
import { AppError, EXIT } from "../exit";
import type { HttpClient } from "../net/http";
import type { Runtime } from "../runtime";
import { openDb, type Db } from "../db/driver";
import { join } from "node:path";

/**
 * 翻译: OpenAI 兼容端点 + 独立缓存库。
 *
 * 决策见 ADR 0004:
 *  - 覆盖 `title` / `plot` 的**显示值**, 原文另存 `title_original` / `plot_original`;
 *  - 只翻含假名的日文, 中文/英文原样不动;
 *  - 演员名不翻(人名音译没有唯一答案, 且会污染目录名);
 *  - 缓存独立成 `translations.db`, 纯缓存, 可随时删。
 */

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 目标语言, 默认简体中文。 */
  targetLang?: string;
}

export interface TranslateField {
  field: string;
  /** 给模型的字段说明, 与 Amane 的 field_prompts 同构。 */
  instruction: string;
}

const FIELD_INSTRUCTIONS: Record<string, string> = {
  title: "这是影片标题。保留番号、数字、英文缩写与符号, 只把日文部分译成简体中文, 不要添加任何解释。",
  plot: "这是影片简介。译成通顺的简体中文, 保留专有名词, 不要添加任何解释。",
};

/** 含平假名/片假名才判为日文; 纯汉字(如标签/人名)不在此列。 */
export function hasKana(text: string): boolean {
  return /[\u3040-\u30ff]/.test(text);
}

export function needsTranslation(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return hasKana(trimmed);
}

export function sourceHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function buildSystemPrompt(field: string, targetLang = "简体中文"): string {
  const instruction = FIELD_INSTRUCTIONS[field] ?? "译成简体中文, 不要添加任何解释。";
  return [
    `你是专业的影视元数据翻译。把用户给出的日文文本翻译成${targetLang}。`,
    instruction,
    "只输出译文本身, 不要引号、不要前后缀、不要解释。",
  ].join("\n");
}

export class TranslationCache {
  private readonly db: Db;

  private constructor(db: Db) {
    this.db = db;
    db.exec(`
      create table if not exists translations (
        key        text primary key,
        field      text not null,
        target_lang text not null,
        prompt_hash text not null,
        source     text not null,
        translated text not null,
        created_at integer not null default (unixepoch())
      );
    `);
  }

  static async open(dataDir: string): Promise<TranslationCache> {
    const { db } = await openDb(join(dataDir, "translations.db"));
    return new TranslationCache(db);
  }

  get(key: string): string | null {
    const row = this.db.get<{ translated: string }>("select translated from translations where key = ?", [key]);
    return row?.translated ?? null;
  }

  set(entry: { key: string; field: string; targetLang: string; promptHash: string; source: string; translated: string }): void {
    this.db.run(
      `insert into translations (key, field, target_lang, prompt_hash, source, translated)
       values (?, ?, ?, ?, ?, ?)
       on conflict(key) do update set translated = excluded.translated, created_at = unixepoch()`,
      [entry.key, entry.field, entry.targetLang, entry.promptHash, entry.source, entry.translated],
    );
  }
}

export interface Translator {
  translate(field: string, text: string): Promise<string | null>;
  /**
   * 最近的失败原因。翻译失败不该阻断刮削, 但**必须留下痕迹** ——
   * 之前一律返回 null 就完事, 结果是"配置错了"表现成"翻译没生效", 完全无法自查。
   */
  errors: string[];
  /**
   * 只查本地缓存, 不发请求。
   * 用途: 早期版本重新刮削时把 title_original 冲掉了, 译文其实还在缓存里 ——
   * 靠它能零成本把这些条目恢复回来, 不用再烧一遍模型调用。
   */
  lookup?: (field: string, text: string) => string | null;
}

/**
 * 同一个键的并发调用只发一次请求(Amane 的 coalescer 同款)。
 * 失败返回 null, 调用方保留原值 —— 翻译永远不该阻断刮削。
 */
export function createTranslator(http: HttpClient, config: LlmConfig, cache: TranslationCache): Translator {
  const inflight = new Map<string, Promise<string | null>>();
  const errors: string[] = [];

  const cacheKey = (field: string, text: string): string => {
    const targetLang = config.targetLang ?? "简体中文";
    const prompt = buildSystemPrompt(field, targetLang);
    return createHash("sha256")
      .update([sourceHash(text), targetLang, field, sourceHash(prompt)].join("|"))
      .digest("hex");
  };

  return {
    errors,
    lookup(field, text) {
      if (!needsTranslation(text)) return null;
      return cache.get(cacheKey(field, text));
    },
    async translate(field, text) {
      if (!needsTranslation(text)) return null;

      const targetLang = config.targetLang ?? "简体中文";
      const prompt = buildSystemPrompt(field, targetLang);
      const key = cacheKey(field, text);

      const cached = cache.get(key);
      if (cached) return cached;

      const existing = inflight.get(key);
      if (existing) return existing;

      const task = (async () => {
        try {
          const translated = await http.postJson<string>(chatEndpoint(config), {
            model: config.model,
            temperature: 0,
            messages: [
              { role: "system", content: prompt },
              { role: "user", content: text },
            ],
          }, { headers: chatHeaders(config) }, (payload) => extractContent(payload));

          const cleaned = translated.trim();
          if (!cleaned) return null;
          cache.set({ key, field, targetLang, promptHash: sourceHash(prompt), source: text, translated: cleaned });
          return cleaned;
        } catch (err) {
          if (err instanceof AppError && err.exitCode === EXIT.NEEDS_INPUT) throw err;
          errors.push(`${field}: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        } finally {
          inflight.delete(key);
        }
      })();

      inflight.set(key, task);
      return task;
    },
  };
}

/**
 * 连通性自检: 真发一次请求, 成功返回译文, 失败抛出带原始报错信息的错误。
 * 存在的理由: 命令行/界面上"翻译没生效"和"模型调不通"长得一模一样。
 */
export async function probeTranslator(http: HttpClient, config: LlmConfig): Promise<string> {
  const prompt = buildSystemPrompt("title", config.targetLang ?? "简体中文");
  try {
    const translated = await http.postJson<string>(chatEndpoint(config), {
      model: config.model,
      temperature: 0,
      messages: [
        { role: "system", content: prompt },
        { role: "user", content: "テスト用の文章です。" },
      ],
    }, { headers: chatHeaders(config) }, (payload) => extractContent(payload));
    return translated.trim();
  } catch (err) {
    throw new AppError(
      `模型调用失败: ${err instanceof Error ? err.message : String(err)}${upstreamDetail(err)}`,
      EXIT.NEEDS_INPUT,
      { endpoint: chatEndpoint(config), model: config.model },
    );
  }
}

/**
 * OpenCode Go 的端点要求客户端自报一个稳定的会话 ID。
 *
 * 实测: 少这个头时 `https://opencode.ai/zen/go/v1/chat/completions` 直接回
 * 400 `{"type":"MissingSessionID"}` —— 而错误信息里只有 "HTTP 400", 看不出为什么。
 * (官方文档 /console/go 的 "Where can I use it?" 一节写着: 客户端应当用自己的
 * user agent 标识自己, 并为每段对话发一个稳定的 `x-opencode-session`。)
 *
 * 发给别的 OpenAI 兼容服务是无害的 —— HTTP 明确允许忽略不认识的请求头, 而
 * 这些服务(DeepSeek、Ollama、各类中转)本来也不检查它。
 *
 * 一个进程一个 ID: 我们的"会话"边界就是这一次运行, 同一进程内的请求共享
 * prompt 缓存对上游路由更友好。
 */
const SESSION_ID = `kura-${Math.random().toString(16).slice(2, 14)}`;

export function chatHeaders(config: LlmConfig): Record<string, string> {
  return {
    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    "x-opencode-session": SESSION_ID,
  };
}

/** 把上游的响应体塞进错误信息: "HTTP 400" 说不出是哪一步不对。 */
function upstreamDetail(err: unknown): string {
  if (!(err instanceof AppError)) return "";
  const body = err.details?.body;
  if (typeof body !== "string" || body.trim() === "") return "";
  return ` — ${body.slice(0, 300)}`;
}

export function chatEndpoint(config: LlmConfig): string {
  const base = config.baseUrl.replace(/\/+$/, "");
  return base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
}

interface ChatPayload {
  choices?: { message?: { content?: string } }[];
  error?: { message?: string };
}

function extractContent(payload: unknown): string {
  const body = payload as ChatPayload;
  if (body.error?.message) throw new AppError(`模型返回错误: ${body.error.message}`, EXIT.RETRYABLE);
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new AppError("模型响应缺少 choices[0].message.content", EXIT.RETRYABLE);
  return content;
}

/** 每个 dataDir 只开一次缓存库: GUI 是常驻进程, 每次刮削都开连接会泄漏。 */
const cacheByDir = new Map<string, Promise<TranslationCache>>();

function cacheFor(dataDir: string): Promise<TranslationCache> {
  const existing = cacheByDir.get(dataDir);
  if (existing) return existing;
  const opened = TranslationCache.open(dataDir);
  cacheByDir.set(dataDir, opened);
  return opened;
}

/** 别名补搜也用同一个缓存库(纯缓存, 删了重问), 所以这里暴露出来。 */
export function openCache(dataDir: string): Promise<TranslationCache> {
  return cacheFor(dataDir);
}

/** 供 scrape / translate 复用: 配置齐了才构造, 否则返回 null(翻译是可选步骤)。 */
export async function openTranslator(
  rt: Runtime,
  http: HttpClient,
  config: LlmConfig | null,
): Promise<Translator | null> {
  if (!config?.baseUrl || !config.model) return null;
  // 翻译是 API 不是抓站: 不受"每个 host 间隔 1.2s"的漏桶约束。否则并发刮削时
  // 每条两个翻译请求排队等待的时间比模型本身还长, 并发也就白开了。
  return createTranslator(http.withThrottle(0), config, await cacheFor(rt.paths.dataDir));
}
