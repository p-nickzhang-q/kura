import { describe, expect, test } from "bun:test";
import {
  TOKEN_STORAGE_KEY,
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
