import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * ADR 0017 P3 守卫: 渲染层只有 `src/api/ipc.ts` 能直接摸 `window.kura`。
 * 其余文件 (App.vue / 组件 / 组合函数 / 其它 api 实现) 一律走注入的 KuraApi。
 */
const root = join(import.meta.dir, "..");
const srcDir = join(root, "apps/desktop/src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith(".ts") || name.endsWith(".vue")) out.push(full);
  }
  return out;
}

describe("KuraApi 边界守卫", () => {
  test("window.kura 只出现在 src/api/ipc.ts", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(srcDir)) {
      const rel = relative(srcDir, file).replaceAll("\\", "/");
      if (rel === "api/ipc.ts") continue;
      const text = readFileSync(file, "utf8");
      if (/\bwindow\.kura\b/.test(text)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  test("渲染进程不 import @kura/core (硬约束 1)", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(srcDir)) {
      const text = readFileSync(file, "utf8");
      if (/from\s+["']@kura\/core["']/.test(text)) offenders.push(relative(srcDir, file));
    }
    expect(offenders).toEqual([]);
  });
});
