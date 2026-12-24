/**
 * 浏览器访问 token 的落地 (ADR 0017 P3)。
 *
 * 用户用 `http://<nas>:<port>/?token=<token>` 首次打开: 把 token 存进 sessionStorage
 * (刷新/同标签页继续可用), 然后把 query 里的 token 从地址栏抹掉 —— 浏览器历史与
 * 屏幕分享里不再留着它。全程不打印 token, 也不把它放进任何日志/错误信息。
 */
export const TOKEN_STORAGE_KEY = "kura.token";

function storageOrNull(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function normalizeToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** 从 search / query 串解析 token (纯函数, 便于单测)。 */
export function tokenFromSearch(search: string): string | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  try {
    return normalizeToken(new URLSearchParams(raw).get("token"));
  } catch {
    return null;
  }
}

export function readStoredToken(storage: Storage | null = storageOrNull()): string | null {
  try {
    return normalizeToken(storage?.getItem(TOKEN_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function setStoredToken(token: string, storage: Storage | null = storageOrNull()): string | null {
  const normalized = normalizeToken(token);
  try {
    if (normalized) storage?.setItem(TOKEN_STORAGE_KEY, normalized);
    else storage?.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // 隐私模式 / 存储被禁: 仍返回本次 token, 内存里可用
  }
  return normalized;
}

/**
 * 首屏入口: `?token=` 优先 (并写进 sessionStorage + 从地址栏抹掉), 否则读 sessionStorage。
 * 只在浏览器里调用 (main.ts); 没有 window 时返回 null。
 */
export function bootstrapTokenFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const fromQuery = tokenFromSearch(window.location.search);
  if (fromQuery) {
    setStoredToken(fromQuery);
    try {
      const params = new URLSearchParams(window.location.search);
      params.delete("token");
      const qs = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`);
    } catch {
      // 改不了地址栏也不影响访问, token 已入 sessionStorage
    }
    return fromQuery;
  }
  return readStoredToken();
}
