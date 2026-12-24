import {
  generateLanToken,
  loadSettings,
  saveSettings,
  type Paths,
} from "@kura/core";

/**
 * 服务端访问 token 的来源 (ADR 0028 决策 3)。
 *
 * 优先级: 环境变量 KURA_TOKEN > config.json 的 serverToken > 首次启动生成并写入 config.json (0600)。
 * 与桌面内嵌 LAN 的 lanToken 不通用 (各是各的凭据), 但同一套算法 (generateLanToken / isValidLanToken)。
 * 这里返回的明文只交给进程内校验用, 调用方不得写日志或回显。
 */
export type ServerTokenSource = "env" | "config" | "generated";

export interface ResolvedServerToken {
  token: string;
  source: ServerTokenSource;
}

export function resolveServerToken(
  paths: Paths,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedServerToken {
  const fromEnv = env.KURA_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };
  const settings = loadSettings(paths);
  if (settings.serverToken) return { token: settings.serverToken, source: "config" };
  const token = generateLanToken();
  // saveSettings 固定 0600 (config.json 里还有来源凭据 / API key); 只写这一个字段, 其余原样保留。
  const saved = saveSettings(paths, { serverToken: token });
  return { token: saved.serverToken, source: "generated" };
}
