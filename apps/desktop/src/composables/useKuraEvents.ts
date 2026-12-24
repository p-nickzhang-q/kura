import type { KuraApi } from "../api/types";

export interface KuraEventHandlers {
  onScanEvent?: (event: KuraScanEvent) => void;
  onTranslateProgress?: (update: { index: number; total: number; key: string; translated: string[]; error?: string }) => void;
  onNfoProgress?: (update: { index: number; total: number; key: string; action: string }) => void;
  onWindowState?: (state: { maximized: boolean }) => void;
  onOrganizeProgress?: (update: { index: number; total: number; key: string }) => void;
  onBindProgress?: (update: { index: number; total: number; dir: string }) => void;
  onSuggestProgress?: (update: { index: number; total: number; dir: string }) => void;
  onScrapeProgress?: (update: { index: number; total: number; key: string; ok: boolean; filled: number; error?: string }) => void;
}

/**
 * 8 个推送通道统一走 KuraApi 订阅 (ADR 0028 P3):
 * 桌面仍是 preload 的 ipcRenderer.on 原通道; 浏览器走 /api/events SSE。
 * 返回一个总退订函数, 组件卸载时一次清完。
 */
export function subscribeKuraEvents(api: KuraApi, handlers: KuraEventHandlers): () => void {
  const unsubs: Array<() => void> = [];
  if (handlers.onScanEvent) unsubs.push(api.onScanEvent(handlers.onScanEvent));
  if (handlers.onTranslateProgress) unsubs.push(api.onTranslateProgress(handlers.onTranslateProgress));
  if (handlers.onNfoProgress) unsubs.push(api.onNfoProgress(handlers.onNfoProgress));
  if (handlers.onWindowState) unsubs.push(api.onWindowState(handlers.onWindowState));
  if (handlers.onOrganizeProgress) unsubs.push(api.onOrganizeProgress(handlers.onOrganizeProgress));
  if (handlers.onBindProgress) unsubs.push(api.onBindProgress(handlers.onBindProgress));
  if (handlers.onSuggestProgress) unsubs.push(api.onSuggestProgress(handlers.onSuggestProgress));
  if (handlers.onScrapeProgress) unsubs.push(api.onScrapeProgress(handlers.onScrapeProgress));
  return () => {
    for (const unsubscribe of unsubs.splice(0)) unsubscribe();
  };
}
