import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyLanRoute } from "@kura/core";
import { createHttpApi } from "../apps/desktop/src/api/http";
import { KURA_HTTP_ROUTE_TABLE, KURA_LOCAL_ONLY_METHODS } from "../apps/desktop/src/api/http-contract";
import { classifyAdminRoute } from "../packages/server/src/admin-routes";
import { classifyTaskRoute } from "../packages/server/src/routes";

/**
 * 「HTTP 路由 ↔ KuraApi 方法」覆盖清单 (ADR 0028 P3 验收项)。
 *  - preload 暴露的每个方法: 要么在路由表里, 要么是桌面专属/本地 no-op;
 *  - 路由表里的每条路由都真的被 packages/server 的路由分类器识别 (防手滑写错路径);
 *  - 每条方法在 createHttpApi 的实现里都是函数。
 */
const root = join(import.meta.dir, "..");
const env = readFileSync(join(root, "apps/desktop/src/env.d.ts"), "utf8");
const bridgeBlock = env.slice(env.indexOf("interface KuraBridge"), env.indexOf("interface Window"));
const bridgeMethods = [...bridgeBlock.matchAll(/^  ([a-zA-Z0-9_]+)\(/gm)].map((match) => match[1]!).sort();

const EXTRA_API_METHODS = ["capabilities", "fsList", "imageUrl"];
const tableOperations = Object.keys(KURA_HTTP_ROUTE_TABLE).sort();

function recognized(pathname: string): boolean {
  if (classifyTaskRoute(pathname)) return true;
  if (classifyAdminRoute(pathname)) return true;
  if (classifyLanRoute(pathname)) return true;
  // 共享处理器里的别名/资源路由 (server host 特殊处理)
  if (pathname === "/api/image" || pathname === "/api/resource") return true;
  return false;
}

describe("KuraApi ↔ HTTP 路由覆盖清单", () => {
  test("preload 的 81 个方法全部被路由表或本地桌面专属清单覆盖", () => {
    expect(bridgeMethods.length).toBeGreaterThanOrEqual(80);
    const missing = bridgeMethods.filter(
      (name) => !tableOperations.includes(name) && !KURA_LOCAL_ONLY_METHODS.includes(name),
    );
    expect(missing).toEqual([]);
  });

  test("路由表与本地清单里的方法都真的存在于 createHttpApi 实现", () => {
    const api = createHttpApi({ token: "t", baseUrl: "http://localhost", fetchImpl: (async () => new Response("{}")) as typeof fetch });
    const missing = [...tableOperations, ...KURA_LOCAL_ONLY_METHODS].filter(
      (name) => typeof (api as unknown as Record<string, unknown>)[name] !== "function",
    );
    expect(missing).toEqual([]);
    for (const extra of EXTRA_API_METHODS) expect(tableOperations).toContain(extra);
  });

  test("路由表里每条路径都能被 packages/server 的路由分类器识别", () => {
    const unknownEntries: string[] = [];
    for (const [operation, entries] of Object.entries(KURA_HTTP_ROUTE_TABLE)) {
      for (const entry of entries) {
        if (!entry.path.startsWith("/api/")) continue;
        if (!recognized(entry.path)) unknownEntries.push(`${operation}: ${entry.method} ${entry.path}`);
      }
    }
    expect(unknownEntries).toEqual([]);
  });

  test("GET 只用于只读/查询端点, 写操作一律 POST", () => {
    const bad: string[] = [];
    for (const [operation, entries] of Object.entries(KURA_HTTP_ROUTE_TABLE)) {
      for (const entry of entries) {
        if (entry.method === "GET" && !/^(info|capabilities|fsList|configGet|checkUpdate|libraries|tasks|taskFailures|on\w+|imageUrl)$/.test(operation)) {
          bad.push(`${operation} ${entry.method} ${entry.path}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
