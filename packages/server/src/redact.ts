/**
 * 日志 / 错误响应的脱敏工具 (ADR 0028 P4)。
 *
 * token 等同密码: 任何输出 (日志 / 异常 / 错误 JSON) 都不带明文 token 或带 token 的完整 URL。
 * 这里只做兜底替换 —— 正常路径本来就不把 token 拼进日志/错误文案里。
 */
const TOKEN_QUERY_RE = /([?&]token=)([^&#\s"'<>]*)/gi;
const BEARER_RE = /(Bearer\s+)([A-Za-z0-9._~+/=-]+)/gi;

export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) {
    const value = typeof secret === "string" ? secret.trim() : "";
    if (!value) continue;
    out = out.split(value).join("[redacted]");
    const encoded = encodeURIComponent(value);
    if (encoded !== value) out = out.split(encoded).join("[redacted]");
  }
  out = out.replace(TOKEN_QUERY_RE, "$1[redacted]");
  out = out.replace(BEARER_RE, "$1[redacted]");
  return out;
}

/** 递归脱敏 JSON 值里的字符串 (错误 details 里可能嵌了用户输入)。 */
export function redactValue<T>(value: T, secrets: readonly (string | null | undefined)[] = []): T {
  if (typeof value === "string") return redactSecrets(value, secrets) as T;
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, secrets)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(entry, secrets);
    }
    return out as T;
  }
  return value;
}
