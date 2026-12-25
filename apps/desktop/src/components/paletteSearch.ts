/**
 * Ctrl+K 命令面板的纯逻辑 (动作过滤 / 键盘索引 / 空结果文案)。
 *
 * 条目搜索本身要走异步接口 (防抖 + 丢弃过期响应), 这里只放能穷举测试的部分;
 * 面板把「条目命中」排在「动作」前面, 两者合成一份可选列表由 stepPaletteIndex 走。
 */
export interface PaletteActionLike {
  id: string;
  title: string;
  hint: string;
  disabled: boolean;
}

/** 输入后等这么久再打接口: 每敲一个字就查库会把大库拖慢, 150~200ms 是手感与请求数的折中。 */
export const PALETTE_SEARCH_DEBOUNCE_MS = 180;
/** 面板里最多列 8 条条目命中 —— 再多就不是"快速跳转"了。 */
export const PALETTE_SEARCH_LIMIT = 8;

/** 动作过滤: 标题或提示里包含关键词即命中; 空查询返回全部 (顺序不变)。 */
export function filterPaletteActions<T extends PaletteActionLike>(actions: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...actions];
  return actions.filter(
    (action) => action.title.toLowerCase().includes(needle) || action.hint.toLowerCase().includes(needle),
  );
}

/** 上下移动选中项: 到头绕回, 空列表停在 0 (否则取模会算出 -0/NaN)。 */
export function stepPaletteIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  return (((current + delta) % total) + total) % total;
}

/** 空结果文案: 有查询词、不在加载、且条目与动作都没命中时才提示; 其余返回 null 不显示。 */
export function paletteEmptyText(query: string, rowCount: number, loading: boolean): string | null {
  if (!query.trim()) return null;
  if (rowCount > 0 || loading) return null;
  return "没有匹配的条目或动作";
}
