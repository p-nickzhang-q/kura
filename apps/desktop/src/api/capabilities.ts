import type { KuraApi, KuraCapabilities } from "./types";

/**
 * 拉取最新宿主能力位; 失败返回 null, 让调用方保留上一次的值而不阻断主刷新链。
 *
 * 服务端的 organizeAvailable / organizeReason 取决于当前媒体库与卷挂载状态:
 * 添加/移除/改名/重定位/修复/只索引开关后都要重拉, 否则页面会一直停在启动时的
 * 「还没有媒体库」或只读原因上, 直到手动刷新整页。
 */
export async function refreshCapabilities(api: Pick<KuraApi, "capabilities">): Promise<KuraCapabilities | null> {
  try {
    return await api.capabilities();
  } catch {
    return null;
  }
}
