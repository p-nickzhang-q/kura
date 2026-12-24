import { EXIT, openRuntime } from "@kura/core";
import { resolveServerToken } from "./token";
import { startKuraServer } from "./server";
import { SERVER_VERSION } from "./version";
import { redactSecrets } from "./redact";

/**
 * packages/server 的独立入口 (ADR 0028 P0)。
 *
 * 默认监听 0.0.0.0:8080 (容器内约定; compose 样例映射宿主 48620:8080)。
 * 环境变量:
 *   KURA_PORT   监听端口 (默认 8080)
 *   KURA_HOST   监听地址 (默认 0.0.0.0)
 *   KURA_DATA_DIR 数据目录 (Docker 里为 /data; 未设置时同 core 的默认)
 *   KURA_TOKEN  访问 token (未设置时读 config.json 的 serverToken, 再没有就生成并写入 0600)
 * 日志绝不打印 token, 也不打印带 token 的完整 URL。
 */
function parsePort(raw: string | undefined): number {
  const fallback = 8080;
  const text = raw?.trim() ?? "";
  if (!text) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`KURA_PORT 必须是 1..65535 的整数, 收到: ${text}`);
  }
  return n;
}

async function main(): Promise<void> {
  const host = process.env.KURA_HOST?.trim() || "0.0.0.0";
  const port = parsePort(process.env.KURA_PORT);
  const rt = await openRuntime();
  let closing = false;
  const shutdown = async (code: number): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await info.close();
    } finally {
      rt.close();
    }
    process.exit(code);
  };

  const resolved = resolveServerToken(rt.paths, process.env);
  const secret = resolved.token;
  const info = await startKuraServer(rt, { token: secret, version: SERVER_VERSION, port, host });
  // 只说来源, 不打印 token / 带 token 的地址。
  const sourceLabel =
    resolved.source === "env" ? "KURA_TOKEN 环境变量" : resolved.source === "config" ? "config.json 的 serverToken" : "首次生成并写入 config.json (0600)";
  console.log(`[kura-server] v${SERVER_VERSION} 已启动: http://${info.host}:${info.port} (schema v${rt.schemaVersion}, token 来源: ${sourceLabel})`);
  console.log("[kura-server] 访问方式: 在浏览器/Android 打开地址时带 ?token=<访问 token>; 脚本可用 Authorization: Bearer <访问 token>");

  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
  process.on("uncaughtException", (err) => {
    console.error("[kura-server] uncaughtException:", redactSecrets(err instanceof Error ? err.message : String(err), [secret]));
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[kura-server] unhandledRejection:", redactSecrets(reason instanceof Error ? reason.message : String(reason), [secret]));
  });
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[kura-server] 启动失败: ${redactSecrets(message, [process.env.KURA_TOKEN])}`);
  process.exit(err && typeof err === "object" && "exitCode" in err ? Number((err as { exitCode?: number }).exitCode) || EXIT.INTERNAL : EXIT.INTERNAL);
});
