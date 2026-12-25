/**
 * 当前库的整理模板 → 「整理维度」下拉里该选中的那一项 (纯函数, 可直接单测)。
 *
 * 下拉的选项是预设维度, 库里落的却是展开后的模板字符串, 两者不一定字面相等:
 * 默认建的番号库是 `{content_type}/{studio}/{number}`, 而「按类型」这个维度是
 * `{content_type}/{number}`。只做精确比对的话下拉永远是空的 (界面显示「当前模板」
 * 却选不中任何一项), 所以要先精确比对、再按首个占位符兜底。
 */
export interface DimensionOption {
  id: string;
  label: string;
  template: string;
}

/** 取模板里第一个占位符的名字; 没有占位符时返回 null。 */
function firstPlaceholder(template: string): string | null {
  return template.match(/\{(\w+)\}/)?.[1] ?? null;
}

/** 反查当前模板对应的维度 id; 匹配不到返回空串 (下拉留空, 但「当前模板」仍显示真实值)。 */
export function matchDimensionId(
  template: string | null | undefined,
  dimensions: readonly DimensionOption[],
): string {
  const value = template?.trim();
  if (!value || dimensions.length === 0) return "";
  const exact = dimensions.find((item) => item.template === value);
  if (exact) return exact.id;
  // 首个占位符决定第一层目录, 也正是维度之间的区别所在:
  // `{content_type}/{studio}/{number}` 的首个占位符是 content_type → 按类型。
  const first = firstPlaceholder(value);
  if (!first) return "";
  const byFirst = dimensions.find((item) => firstPlaceholder(item.template) === first);
  return byFirst?.id ?? "";
}
