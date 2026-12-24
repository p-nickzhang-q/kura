import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings, maskSettings, saveSettings, type Paths } from "@kura/core";
import { resolveServerToken } from "../src/token";

const cleanups: string[] = [];
async function tempPaths(): Promise<Paths> {
  const dataDir = await mkdtemp(join(tmpdir(), "kura-server-token-"));
  cleanups.push(dataDir);
  return { dataDir, dbFile: join(dataDir, "kura.db"), logDir: join(dataDir, "logs") };
}

afterEach(async () => {
  for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("服务端访问 token 来源 (ADR 0028 决策 3)", () => {
  test("KURA_TOKEN 环境变量优先于 config.json, 且不覆盖配置文件", async () => {
    const paths = await tempPaths();
    saveSettings(paths, { serverToken: "from-config" });
    const resolved = resolveServerToken(paths, { KURA_TOKEN: "  from-env  " });
    expect(resolved).toEqual({ token: "from-env", source: "env" });
    expect(loadSettings(paths).serverToken).toBe("from-config");
  });

  test("环境变量为空/空白时回落到 config.json 的 serverToken", async () => {
    const paths = await tempPaths();
    saveSettings(paths, { serverToken: "from-config" });
    expect(resolveServerToken(paths, {})).toEqual({ token: "from-config", source: "config" });
    expect(resolveServerToken(paths, { KURA_TOKEN: "   " })).toEqual({ token: "from-config", source: "config" });
  });

  test("两者都没有时首次启动生成并写入 config.json (0600), 第二次读到同一份", async () => {
    const paths = await tempPaths();
    const first = resolveServerToken(paths, {});
    expect(first.source).toBe("generated");
    expect(first.token.length).toBeGreaterThanOrEqual(24);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(loadSettings(paths).serverToken).toBe(first.token);
    const file = join(paths.dataDir, "config.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const raw = await readFile(file, "utf8");
    expect(raw).toContain(first.token);

    const second = resolveServerToken(paths, {});
    expect(second).toEqual({ token: first.token, source: "config" });
  });

  test("与桌面 lanToken 不通用: 保存 serverToken 不碰 lanToken, maskSettings 不泄漏明文", async () => {
    const paths = await tempPaths();
    saveSettings(paths, { lanToken: "desk-token", lanPlay: true });
    const resolved = resolveServerToken(paths, {});
    expect(resolved.token).not.toBe("desk-token");
    const settings = loadSettings(paths);
    expect(settings.lanToken).toBe("desk-token");
    expect(settings.lanPlay).toBe(true);
    expect(settings.serverToken).toBe(resolved.token);

    const masked = maskSettings(settings);
    expect(masked.serverToken).not.toContain(resolved.token.slice(0, 8));
    expect(JSON.stringify(masked)).not.toContain(resolved.token);
    expect(JSON.stringify(masked)).not.toContain("desk-token");
  });

  test("脱敏值不会被写回覆盖真 serverToken", async () => {
    const paths = await tempPaths();
    const saved = saveSettings(paths, { serverToken: "real-server-token" });
    saveSettings(paths, { proxy: "127.0.0.1:7890" });
    expect(loadSettings(paths).serverToken).toBe("real-server-token");
    saveSettings(paths, { serverToken: maskSettings(saved).serverToken });
    expect(loadSettings(paths).serverToken).toBe("real-server-token");
  });
});
