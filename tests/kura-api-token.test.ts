import { describe, expect, test } from "bun:test";
import {
  TOKEN_STORAGE_KEY,
  bootstrapTokenFromLocation,
  lanPlayerHref,
  normalizeToken,
  readStoredToken,
  setStoredToken,
  tokenFromSearch,
} from "../apps/desktop/src/api/token";

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

/** 模拟隐私模式 / 存储被禁: 任何访问都抛错。 */
class ThrowingStorage implements Storage {
  get length(): number {
    throw new Error("storage unavailable");
  }
  clear(): void {
    throw new Error("storage unavailable");
  }
  getItem(): string | null {
    throw new Error("storage unavailable");
  }
  key(): string | null {
    throw new Error("storage unavailable");
  }
  removeItem(): void {
    throw new Error("storage unavailable");
  }
  setItem(): void {
    throw new Error("storage unavailable");
  }
}

type BrowserGlobalKey = "window" | "localStorage" | "sessionStorage";

/** 保存/恢复全局浏览器对象(测试环境里默认没有这些全局)。 */
function saveBrowserGlobals(): () => void {
  const keys: BrowserGlobalKey[] = ["window", "localStorage", "sessionStorage"];
  const saved = keys.map((key) => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }));
  return () => {
    for (const { key, descriptor } of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}

function setGlobals(values: Partial<Record<BrowserGlobalKey, unknown>>): void {
  const bag = globalThis as Record<string, unknown>;
  for (const [key, value] of Object.entries(values)) bag[key] = value;
}

describe("浏览器访问 token 解析", () => {
  test("从 ?token= 解析并去空白; 空值视为没有", () => {
    expect(tokenFromSearch("?token=abc123")).toBe("abc123");
    expect(tokenFromSearch("?x=1&token=%20a%2Bb%20")).toBe("a+b");
    expect(tokenFromSearch("?token=")).toBeNull();
    expect(tokenFromSearch("")).toBeNull();
    expect(normalizeToken("   ")).toBeNull();
  });
});

describe("远程播放入口地址 (/lan)", () => {
  test("带当前 token 返回 /lan?token=..., 没有 token 时返回 null, 特殊字符会编码", () => {
    expect(lanPlayerHref("abc123")).toBe("/lan?token=abc123");
    expect(lanPlayerHref("  a+b&c=d  ")).toBe("/lan?token=a%2Bb%26c%3Dd");
    expect(lanPlayerHref("")).toBeNull();
    expect(lanPlayerHref("   ")).toBeNull();
    expect(lanPlayerHref(null)).toBeNull();
    expect(lanPlayerHref(undefined)).toBeNull();
  });
});

describe("浏览器访问 token 存取 (localStorage)", () => {
  test("写入 / 读取 / 清空 localStorage, 无效值不落盘, 同时清掉旧 sessionStorage 同键", () => {
    const local = new MemoryStorage();
    const legacy = new MemoryStorage();
    legacy.setItem(TOKEN_STORAGE_KEY, "old-session-token");

    expect(setStoredToken("  secret-token  ", local, legacy)).toBe("secret-token");
    expect(local.getItem(TOKEN_STORAGE_KEY)).toBe("secret-token");
    expect(legacy.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(readStoredToken(local, legacy)).toBe("secret-token");

    // 清空时也清掉旧 sessionStorage, 避免旧值以后复活
    legacy.setItem(TOKEN_STORAGE_KEY, "stale-session-token");
    expect(setStoredToken("  ", local, legacy)).toBeNull();
    expect(local.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(legacy.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(readStoredToken(local, legacy)).toBeNull();
    expect(setStoredToken("", local, legacy)).toBeNull();
    expect(local.getItem(TOKEN_STORAGE_KEY)).toBeNull();
  });

  test("旧 sessionStorage 里的 token 自动提升到 localStorage 并清掉旧值", () => {
    const local = new MemoryStorage();
    const legacy = new MemoryStorage();
    legacy.setItem(TOKEN_STORAGE_KEY, " legacy-token ");

    expect(readStoredToken(local, legacy)).toBe("legacy-token");
    expect(local.getItem(TOKEN_STORAGE_KEY)).toBe("legacy-token");
    expect(legacy.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(readStoredToken(local, legacy)).toBe("legacy-token");
  });

  test("localStorage 抛错 / 不可用时降级不崩, 迁移失败则保留旧值", () => {
    const bad = new ThrowingStorage();
    const legacy = new MemoryStorage();
    legacy.setItem(TOKEN_STORAGE_KEY, "legacy-token");

    // 写不进 localStorage: 仍返回旧 token, 且不清掉唯一副本
    expect(readStoredToken(bad, legacy)).toBe("legacy-token");
    expect(legacy.getItem(TOKEN_STORAGE_KEY)).toBe("legacy-token");

    expect(readStoredToken(null, null)).toBeNull();
    expect(setStoredToken(" new-token ", bad, legacy)).toBe("new-token");
    expect(legacy.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(setStoredToken("  ", bad, legacy)).toBeNull();
  });
});

describe("浏览器首屏 token 入口 (bootstrapTokenFromLocation)", () => {
  test("?token= 存进 localStorage 并从地址栏抹掉, 关掉重开仍能用, 不打印 token", () => {
    const restore = saveBrowserGlobals();
    const local = new MemoryStorage();
    const legacy = new MemoryStorage();
    const replaced: [unknown, string, string][] = [];
    const logged: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    try {
      setGlobals({
        localStorage: local,
        sessionStorage: legacy,
        window: {
          location: { search: "?token=%20secret-token%20&x=1", pathname: "/", hash: "#/items" },
          history: {
            replaceState(_state: unknown, _title: string, url: string): void {
              replaced.push([_state, _title, url]);
            },
          },
        },
      });
      const capture = (...args: unknown[]): void => {
        logged.push(args.map(String).join(" "));
      };
      console.log = capture;
      console.warn = capture;
      console.error = capture;

      expect(bootstrapTokenFromLocation()).toBe("secret-token");
      expect(local.getItem(TOKEN_STORAGE_KEY)).toBe("secret-token");
      expect(legacy.getItem(TOKEN_STORAGE_KEY)).toBeNull();
      expect(replaced).toHaveLength(1);
      const nextUrl = replaced[0]![2];
      expect(nextUrl).toBe("/?x=1#/items");
      expect(nextUrl).not.toContain("secret-token");

      // 关掉浏览器重开: sessionStorage 清空、地址栏已无 ?token=, 仍从 localStorage 读到
      setGlobals({
        sessionStorage: new MemoryStorage(),
        window: {
          location: { search: "", pathname: "/", hash: "#/items" },
          history: { replaceState: () => replaced.push([null, "", "unexpected"]) },
        },
      });
      expect(bootstrapTokenFromLocation()).toBe("secret-token");
      expect(replaced).toHaveLength(1);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      restore();
    }
    expect(logged.join("\n")).not.toContain("secret-token");
  });

  test("旧 sessionStorage token 无 query 时在首屏自动迁移到 localStorage", () => {
    const restore = saveBrowserGlobals();
    const local = new MemoryStorage();
    const legacy = new MemoryStorage();
    legacy.setItem(TOKEN_STORAGE_KEY, "legacy-token");
    let replaced = 0;
    try {
      setGlobals({
        localStorage: local,
        sessionStorage: legacy,
        window: {
          location: { search: "", pathname: "/", hash: "" },
          history: {
            replaceState(): void {
              replaced += 1;
            },
          },
        },
      });

      expect(bootstrapTokenFromLocation()).toBe("legacy-token");
      expect(local.getItem(TOKEN_STORAGE_KEY)).toBe("legacy-token");
      expect(legacy.getItem(TOKEN_STORAGE_KEY)).toBeNull();
      expect(replaced).toBe(0);
    } finally {
      restore();
    }
  });
});
