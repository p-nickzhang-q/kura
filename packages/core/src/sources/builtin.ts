import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HttpClient } from "../net/http";
import type { RawFields } from "../domain/types";
import { createDmmSource, type DmmEnv } from "./dmm";
import { createJav321Source } from "./jav321";
import { createJavdbSource } from "./javdb";
import { createJavbusSource } from "./javbus";
import type { Source } from "./types";

/**
 * 离线来源: 从 `fixturesDir/<站点键>.json` 读一份 RawFields。
 *
 * 存在的理由不是"测试专用", 而是: 站点会挂、会改版、会被墙,
 * 而聚合与整理必须能在没有网络的情况下被验证。它也是新增站点的样板。
 */
export const fixtureSource: Source = {
  id: "fixture",
  label: "离线样本",
  status: "ready",
  contentTypes: "all",
  requirements: () => [],
  async fetch(key, ctx) {
    if (!ctx.fixturesDir) return null;
    const file = join(ctx.fixturesDir, `${key.value.replace(/[:/\\]/g, "_")}.json`);
    try {
      // Windows 记事本/默认编码写出来的 JSON 带 BOM, 不剥掉就 parse 失败,
      // 而症状是"来源里没有这个番号" —— 排查半天都不在想找的地方。
      const raw = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
      return JSON.parse(raw) as RawFields;
    } catch {
      return null;
    }
  },
};

/**
 * 尚未实现的站点。**故意标 todo**: 未实现的抓取不参与运行,
 * `source list` 会如实显示, `scrape` 会跳过并报告。
 */
function unimplemented(id: string, label: string, contentTypes: Source["contentTypes"]): Source {
  return {
    id,
    label,
    status: "todo",
    contentTypes,
    requirements: () => [],
    async fetch() {
      throw new Error(`来源 ${id} 尚未实现`);
    },
  };
}

export interface SourceConfig {
  dmm: DmmEnv;
  /** JavDB 的登录 Cookie (无码/素人详情页要求登录) */
  javdbCookie?: string;
}

/**
 * JavDB 的请求间隔 (毫秒)。全局是 1.2s, 但 JavDB 对密度更敏感:
 * 批量刮削时 (并发 3) 会开始回登录页, 单条探针却好好的 —— 实测就是这么个形状。
 * 给它自己一个更慢的节流, 不动别的站。
 */
const JAVDB_MIN_INTERVAL_MS = 2_500;

export function createSources(http: HttpClient, config: SourceConfig): Source[] {
  const javdbHttp = typeof http.withThrottle === "function" ? http.withThrottle(JAVDB_MIN_INTERVAL_MS) : http;
  return [
    createDmmSource(http, config.dmm),
    createJavbusSource(http),
    createJavdbSource(javdbHttp, { cookie: config.javdbCookie }),
    createJav321Source(http),
    fixtureSource,
  ];
}
