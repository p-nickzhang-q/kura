import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTO_PROXY,
  EMPTY_SETTINGS,
  proxyCandidates,
  resetProxyCache,
  resolveProxyUrl,
  isDmmConfigured,
  loadSettings,
  maskSecret,
  maskSettings,
  normalizeLanPort,
  resolveDmmEnv,
  resolveTmdbEnv,
  resolveProxy,
  saveSettings,
  settingsPath,
  normalizeProxyUrl,
} from "../src/config";
import { openRuntime } from "../src/runtime";
import { resolvePaths } from "../src/paths";
import type { Paths } from "../src/paths";

let root: string;
let paths: Paths;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kura-cfg-"));
  paths = { dataDir: root, dbFile: join(root, "kura.db"), logDir: join(root, "logs") };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("settings", () => {
  test("没有文件时是空设置", () => {
    expect(loadSettings(paths)).toEqual(EMPTY_SETTINGS);
  });

  test("保存后可读回, 且文件权限是 0600", async () => {
    saveSettings(paths, { dmm: { apiId: "id-123456", affiliateId: "aff-123456" } });
    expect(loadSettings(paths).dmm.apiId).toBe("id-123456");

    const mode = (await stat(settingsPath(paths))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("部分更新不清掉其它字段", async () => {
    saveSettings(paths, { dmm: { apiId: "id", affiliateId: "aff" } });
    saveSettings(paths, { dmm: { apiId: "id2" } });
    expect(loadSettings(paths).dmm).toEqual({ apiId: "id2", affiliateId: "aff" });
  });

  test("坏文件不阻塞启动, 退回空设置", async () => {
    await writeFile(settingsPath(paths), "{ not json", "utf8");
    expect(loadSettings(paths)).toEqual(EMPTY_SETTINGS);
  });

  test("环境变量优先于文件", () => {
    saveSettings(paths, { dmm: { apiId: "file-id", affiliateId: "file-aff" } });
    const settings = loadSettings(paths);

    expect(resolveDmmEnv(settings, {}).apiId).toBe("file-id");
    expect(resolveDmmEnv(settings, { KURA_DMM_API_ID: "env-id" }).apiId).toBe("env-id");
    expect(resolveDmmEnv(settings, { KURA_DMM_API_ID: "  " }).apiId).toBe("file-id");
  });

  test("脱敏只留后四位, 且不泄漏到 GUI 返回值", () => {
    expect(maskSecret("abcdefgh1234")).toBe("••••1234");
    expect(maskSecret("abc")).toBe("••••");

    const masked = maskSettings({ dmm: { apiId: "secret-api-id", affiliateId: "secret-aff" } });
    expect(JSON.stringify(masked)).not.toContain("secret-api-id");
  });

  test("代理: 环境变量优先, 空串视为未设置", () => {
    saveSettings(paths, { proxy: "http://127.0.0.1:7890" });
    const settings = loadSettings(paths);

    expect(resolveProxy(settings, {})).toBe("http://127.0.0.1:7890");
    expect(resolveProxy(settings, { KURA_PROXY: "socks5://127.0.0.1:7891" })).toBe("socks5://127.0.0.1:7891");
    expect(resolveProxy(settings, { KURA_PROXY: "  " })).toBe("http://127.0.0.1:7890");

    saveSettings(paths, { proxy: "" });
    expect(resolveProxy(loadSettings(paths), {})).toBeUndefined();
  });

  test("auto: 探测命中可用代理, 并在进程内缓存", async () => {
    resetProxyCache();
    saveSettings(paths, { proxy: AUTO_PROXY });

    let calls = 0;
    const probe = async (candidate: string): Promise<boolean> => {
      calls++;
      return candidate === "http://127.0.0.1:7897";
    };

    const first = await resolveProxyUrl(loadSettings(paths), {}, { platform: "linux", probe });
    expect(first).toBe("http://127.0.0.1:7897");

    const before = calls;
    const second = await resolveProxyUrl(loadSettings(paths), {}, { platform: "linux", probe });
    expect(second).toBe(first);
    expect(calls).toBe(before); // 命中缓存, 不再探测
  });

  test("显式地址不做探测", async () => {
    resetProxyCache();
    saveSettings(paths, { proxy: "http://10.0.0.9:8888" });

    let called = false;
    const url = await resolveProxyUrl(loadSettings(paths), {}, {
      probe: async () => {
        called = true;
        return true;
      },
    });
    expect(url).toBe("http://10.0.0.9:8888");
    expect(called).toBe(false);
  });

  test("没有可用代理时 auto 解析为空(回落直连/系统代理)", async () => {
    resetProxyCache();
    saveSettings(paths, { proxy: AUTO_PROXY });
    const url = await resolveProxyUrl(loadSettings(paths), {}, { probe: async () => false });
    expect(url).toBeUndefined();
  });

  test("候选覆盖本机与常见端口", () => {
    const list = proxyCandidates("linux");
    expect(list.some((c) => c.startsWith("http://127.0.0.1:"))).toBe(true);
    expect(list.some((c) => c.endsWith(":7890"))).toBe(true);
    expect(list.some((c) => c.endsWith(":7897"))).toBe(true);
  });

  test("配置完整性判定", () => {
    expect(isDmmConfigured({})).toBe(false);
    expect(isDmmConfigured({ apiId: "a" })).toBe(false);
    expect(isDmmConfigured({ apiId: "a", affiliateId: "b" })).toBe(true);
  });

  test("runtime 启动时就带上设置", async () => {
    saveSettings(paths, { dmm: { apiId: "id-runtime", affiliateId: "aff-runtime" } });
    const rt = await openRuntime({ dataDir: root });
    try {
      expect(rt.settings.dmm.apiId).toBe("id-runtime");
      expect(await readFile(settingsPath(paths), "utf8")).toContain("id-runtime");
    } finally {
      rt.close();
    }
  });
});

describe("代理地址规范化", () => {
  test("手写的 host:port 自动补 http://", () => {
    expect(normalizeProxyUrl("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(normalizeProxyUrl(" 127.0.0.1:7890 ")).toBe("http://127.0.0.1:7890");
  });

  test("已带 scheme 的原样保留", () => {
    expect(normalizeProxyUrl("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(normalizeProxyUrl("https://proxy.local:8443")).toBe("https://proxy.local:8443");
  });

  test("socks 统一成 socks5://", () => {
    expect(normalizeProxyUrl("socks://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
    expect(normalizeProxyUrl("socks5h://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
  });

  test("auto 不被当成地址", () => {
    const settings = { ...EMPTY_SETTINGS, proxy: "auto" };
    expect(resolveProxy(settings, {})).toBe(AUTO_PROXY);
    expect(resolveProxy({ ...EMPTY_SETTINGS, proxy: "127.0.0.1:7890" }, {})).toBe("http://127.0.0.1:7890");
  });
});

describe("图片落盘开关", () => {
  test("saveImages 默认开, 关掉后落盘能读回", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kura-cfg-"));
    const paths = { dataDir: dir, dbFile: join(dir, "kura.db"), logDir: join(dir, "logs") };
    expect(loadSettings(paths).saveImages).toBe(true);

    saveSettings(paths, { saveImages: false });
    expect(loadSettings(paths).saveImages).toBe(false);

    saveSettings(paths, { saveImages: true });
    expect(loadSettings(paths).saveImages).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  test("tmdbApiKey 存取、环境变量优先、输出脱敏", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "kura-cfg-tmdb-"));
    try {
      const paths = { dataDir: dir } as Parameters<typeof loadSettings>[0];
      const saved = saveSettings(paths, { tmdbApiKey: "0123456789abcdef0123456789abcdef" });
      expect(saved.tmdbApiKey).toBe("0123456789abcdef0123456789abcdef");

      const reloaded = loadSettings(paths);
      expect(reloaded.tmdbApiKey).toBe("0123456789abcdef0123456789abcdef");
      // 回显必须脱敏: 只留后四位
      expect(maskSettings(reloaded).tmdbApiKey).toBe("••••cdef");

      // 环境变量优先
      expect(resolveTmdbEnv(reloaded, { KURA_TMDB_API_KEY: "from-env" }).apiKey).toBe("from-env");
      expect(resolveTmdbEnv(reloaded, {}).apiKey).toBe("0123456789abcdef0123456789abcdef");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("找建议的别名补搜开关", () => {
  test("默认开; 显式关掉之后要留住", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { loadSettings, saveSettings, maskSettings, EMPTY_SETTINGS } = await import("../src/config");
    const dir = await mkdtemp(join(tmpdir(), "kura-cfg-"));
    const paths = { dataDir: dir } as never;

    expect(loadSettings(paths).suggestAliases).toBe(true);
    saveSettings(paths, { suggestAliases: false });
    expect(loadSettings(paths).suggestAliases).toBe(false);
    // 脱敏输出也要带上, 设置页靠它初始化
    expect(maskSettings(loadSettings(paths)).suggestAliases).toBe(false);
    // 老配置文件没有这个字段 → 视为开
    expect(EMPTY_SETTINGS.suggestAliases).toBe(true);
  });
});

describe("运行时设置可以热更新", () => {
  test("保存后写回 rt.settings, 所有读者立刻拿到新值", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kura-settings-"));
    const rt = await openRuntime({ dataDir });
    expect(resolveTmdbEnv(rt.settings).apiKey).toBeFalsy();

    // GUI 保存设置 = 落盘 + 写回两处内存。漏掉 rt.settings 就会出现
    // "第一次填 TMDB key 不生效, 要重启才好"。
    const saved = saveSettings(rt.paths, { tmdbApiKey: "abc123", saveImages: false });
    rt.settings = saved;

    expect(resolveTmdbEnv(rt.settings).apiKey).toBe("abc123");
    expect(rt.settings.saveImages).toBe(false);
    await rt.close();
  });
});

describe("脱敏值不许写回配置", () => {
  test("把界面回读的 ••••abcd 当 key 存, 不会覆盖真 key", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kura-mask-"));
    const paths = resolvePaths({ ...process.env, KURA_DATA_DIR: dataDir } as NodeJS.ProcessEnv);
    saveSettings(paths, { tmdbApiKey: "real-key-abcdef" });

    // 界面拿到的是脱敏值, 如果有人原样写回来
    saveSettings(paths, { tmdbApiKey: "••••cdef" });
    expect(loadSettings(paths).tmdbApiKey).toBe("real-key-abcdef");

    saveSettings(paths, { tmdbApiKey: "****cdef" });
    expect(loadSettings(paths).tmdbApiKey).toBe("real-key-abcdef");

    // 真值照常写入
    saveSettings(paths, { tmdbApiKey: "another-real-key" });
    expect(loadSettings(paths).tmdbApiKey).toBe("another-real-key");
  });
});

describe("手机播放记住的实际端口 (lanPort, ADR 0021)", () => {
  test("旧配置没有该字段时默认为 null, 读写不破坏其他字段和脱敏", () => {
    expect(EMPTY_SETTINGS.lanPort).toBeNull();
    expect(loadSettings(paths).lanPort).toBeNull();

    saveSettings(paths, { lanPlay: true, lanToken: "tok-secret", lanPort: 48620 });
    const loaded = loadSettings(paths);
    expect(loaded.lanPlay).toBe(true);
    expect(loaded.lanToken).toBe("tok-secret");
    expect(loaded.lanPort).toBe(48620);
    // 端口不是密钥, 但脱敏输出要带上它且 token 仍脱敏
    const masked = maskSettings(loaded);
    expect(masked.lanPort).toBe(48620);
    expect(masked.lanToken).not.toBe("tok-secret");

    // 其它字段更新不冲掉端口; 关闭开关也不要求丢掉记住端口
    saveSettings(paths, { proxy: "127.0.0.1:7890" });
    expect(loadSettings(paths).lanPort).toBe(48620);
    saveSettings(paths, { lanPlay: false });
    expect(loadSettings(paths).lanPort).toBe(48620);
    expect(loadSettings(paths).lanPlay).toBe(false);

    // 显式 null 可以清掉
    saveSettings(paths, { lanPort: null });
    expect(loadSettings(paths).lanPort).toBeNull();
  });

  test("非法端口值一律规范为 null (读取与写入)", async () => {
    expect(normalizeLanPort(1024)).toBe(1024);
    expect(normalizeLanPort(65535)).toBe(65535);
    for (const invalid of [0, -1, 80, 1023, 65536, 3.5, Number.NaN, Number.POSITIVE_INFINITY, "48620", null, undefined, true]) {
      expect(normalizeLanPort(invalid)).toBeNull();
    }

    for (const invalid of [0, -1, 80, 1023, 65536, 3.5, "48620", null, true]) {
      saveSettings(paths, { lanPort: invalid as never });
      expect(loadSettings(paths).lanPort).toBeNull();
    }

    // 手改坏配置也不阻塞启动: 其它字段照常读, 端口视为没记住
    await writeFile(
      settingsPath(paths),
      JSON.stringify({ proxy: "http://127.0.0.1:7890", lanPlay: true, lanPort: "48620" }),
      "utf8",
    );
    const loaded = loadSettings(paths);
    expect(loaded.proxy).toBe("http://127.0.0.1:7890");
    expect(loaded.lanPlay).toBe(true);
    expect(loaded.lanPort).toBeNull();
  });

  test("并发保存各自字段时按当前磁盘合并, 不会互相覆盖", async () => {
    saveSettings(paths, { lanPort: 51234, lanPlay: true });
    await Promise.all([
      Promise.resolve().then(() => saveSettings(paths, { proxy: "http://127.0.0.1:7890" })),
      Promise.resolve().then(() => saveSettings(paths, { lanPlay: true, lanPort: 52345 })),
      Promise.resolve().then(() => saveSettings(paths, { tmdbApiKey: "real-key-abc" })),
    ]);
    const loaded = loadSettings(paths);
    expect(loaded.proxy).toBe("http://127.0.0.1:7890");
    expect(loaded.lanPort).toBe(52345);
    expect(loaded.lanPlay).toBe(true);
    expect(loaded.tmdbApiKey).toBe("real-key-abc");
  });
});
