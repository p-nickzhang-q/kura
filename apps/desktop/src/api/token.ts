/**
 * 浏览器访问 token 的落地 (ADR 0028 P3)。
 *
 * 用户用 `http://<nas>:<port>/?token=<token>` 首次打开: 把 token 存进 localStorage
 * (关掉浏览器重开仍可用, 等同密码存在这个浏览器 profile 里), 然后把 query 里的 token 从
 * 地址栏抹掉 —— 浏览器历史与屏幕分享里不再留着它。全程不打印 token, 也不把它放进任何日志/错误信息。
 *
 * 旧版本存在 sessionStorage: 读取时若 localStorage 没有而旧会话里还有 token, 就提升保存到
 * localStorage 并清掉旧值, 避免已登录用户升级后掉线。
 */
export const TOKEN_STORAGE_KEY = "kura.token";

function localOrNull(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function sessionOrNull(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function safeGet(storage: Storage | null): string | null {
  try {
    return normalizeToken(storage?.getItem(TOKEN_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** 返回是否真的写进去了: 迁移时写失败就保留旧 sessionStorage, 不把唯一副本清掉。 */
function safeSet(storage: Storage | null, token: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(TOKEN_STORAGE_KEY, token);
    return true;
  } catch {
    return false;
  }
}

function safeRemove(storage: Storage | null): void {
  try {
    storage?.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // 隐私模式 / 存储被禁: 内存里仍可用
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

/**
 * 网页版「远程播放」入口地址: 指向流媒体播放页 `/lan` 并带上当前访问 token。
 * 没有 token 时返回 null (入口不显示); 返回的只是相对路径, 调用方不得把它打进日志。
 */
export function lanPlayerHref(token: string | null | undefined): string | null {
  const normalized = normalizeToken(token);
  if (!normalized) return null;
  return `/lan?token=${encodeURIComponent(normalized)}`;
}

export function readStoredToken(
  storage: Storage | null = localOrNull(),
  legacy: Storage | null = sessionOrNull(),
): string | null {
  const current = safeGet(storage);
  if (current) return current;
  const old = safeGet(legacy);
  if (!old) return null;
  // 旧 sessionStorage 里的登录态升级: 先写进 localStorage, 成功了才清旧值。
  if (safeSet(storage, old) && legacy !== storage) safeRemove(legacy);
  return old;
}

export function setStoredToken(
  token: string,
  storage: Storage | null = localOrNull(),
  legacy: Storage | null = sessionOrNull(),
): string | null {
  const normalized = normalizeToken(token);
  if (normalized) safeSet(storage, normalized);
  else safeRemove(storage);
  if (legacy !== storage) safeRemove(legacy);
  return normalized;
}

/**
 * 首屏入口: `?token=` 优先 (并写进 localStorage + 从地址栏抹掉), 否则读 localStorage
 * (兼容迁移旧 sessionStorage)。只在浏览器里调用 (main.ts); 没有 window 时返回 null。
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
      // 改不了地址栏也不影响访问, token 已入 localStorage
    }
    return fromQuery;
  }
  return readStoredToken();
}
