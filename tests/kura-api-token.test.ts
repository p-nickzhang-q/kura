import { describe, expect, test } from "bun:test";
import {
  TOKEN_STORAGE_KEY,
  bootstrapTokenFromLocation,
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

describe("浏览器访问 token 存取 (sessionStorage)", () => {
  test("从 ?token= 解析并去空白; 空值视为没有", () => {
    expect(tokenFromSearch("?token=abc123")).toBe("abc123");
    expect(tokenFromSearch("?x=1&token=%20a%2Bb%20")).toBe("a+b");
    expect(tokenFromSearch("?token=")).toBeNull();
    expect(tokenFromSearch("")).toBeNull();
    expect(normalizeToken("   ")).toBeNull();
  });

  test("写入 / 读取 / 清空 sessionStorage, 无效值不落盘", () => {
    const storage = new MemoryStorage();
    expect(setStoredToken("  secret-token  ", storage)).toBe("secret-token");
    expect(storage.getItem(TOKEN_STORAGE_KEY)).toBe("secret-token");
    expect(readStoredToken(storage)).toBe("secret-token");
    expect(setStoredToken("  ", storage)).toBeNull();
    expect(storage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(readStoredToken(storage)).toBeNull();
  });
});

describe("浏览器首屏 token 入口 (bootstrapTokenFromLocation)", () => {
  test("?token= 存进 sessionStorage 并从地址栏抹掉, 刷新仍能用, 不打印 token", () => {
    const storage = new MemoryStorage();
    const replaced: [unknown, string, string][] = [];
    const logged: string[] = [];
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalSessionStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    try {
      (globalThis as { sessionStorage?: unknown }).sessionStorage = storage;
      (globalThis as { window?: unknown }).window = {
        location: { search: "?token=%20secret-token%20&x=1", pathname: "/", hash: "#/items" },
        history: {
          replaceState(_state: unknown, _title: string, url: string): void {
            replaced.push([_state, _title, url]);
          },
        },
      };
      const capture = (...args: unknown[]): void => {
        logged.push(args.map(String).join(" "));
      };
      console.log = capture;
      console.warn = capture;
      console.error = capture;

      expect(bootstrapTokenFromLocation()).toBe("secret-token");
      expect(storage.getItem(TOKEN_STORAGE_KEY)).toBe("secret-token");
      expect(replaced).toHaveLength(1);
      const nextUrl = replaced[0]![2];
      expect(nextUrl).toBe("/?x=1#/items");
      expect(nextUrl).not.toContain("secret-token");

      // 刷新: 地址栏已无 ?token=, 仍从 sessionStorage 读到同一 token
      (globalThis as { window?: unknown }).window = {
        location: { search: "", pathname: "/", hash: "#/items" },
        history: { replaceState: () => replaced.push([null, "", "unexpected"]) },
      };
      expect(bootstrapTokenFromLocation()).toBe("secret-token");
      expect(replaced).toHaveLength(1);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      (globalThis as { window?: unknown }).window = originalWindow;
      (globalThis as { sessionStorage?: unknown }).sessionStorage = originalSessionStorage;
    }
    expect(logged.join("\n")).not.toContain("secret-token");
  });
});
