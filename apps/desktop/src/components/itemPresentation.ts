/**
 * 条目在界面上的展示文本 (纯函数, 无 DOM/Vue 依赖, 可直接单测)。
 *
 * 列表 / 海报墙 / 命令面板共用同一套标题与占位规则: 抽出来免得三处各写一份,
 * 也免得「去掉开头番号」「取首字」这类细节改了一处忘了另一处。
 */
export interface ItemPresentationInput {
  number: string;
  title?: string | null;
  titleOriginal?: string | null;
  release_date?: string | null;
  duration_min?: number | null;
  tags?: readonly string[] | null;
  studio?: string | null;
  actors?: readonly string[] | null;
}

/**
 * 列表里的标题: 去掉开头的番号。
 *
 * 来源站给的标题常是「MIMK-182 住院期间…」, 但番号在左边那一列已经写了一遍,
 * 标题列又最缺宽度, 重复的这九个字符不如让给正文。
 */
export function displayTitle(item: ItemPresentationInput): string {
  if (!item.title) return "未刮削";
  const escaped = item.number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = item.title.replace(new RegExp(`^${escaped}[\\s:：\\-–—|]*`, "i"), "");
  // 标题如果就是番号本身 (没刮到真标题), 别把它清成空
  return stripped || item.title;
}

/**
 * 海报墙 / 列表 / 面板占位卡片上那个大字。
 *
 * 不能直接 `.slice(0, 1)`: 《黑神话：悟空》的第一"字"是「《」, 放到 44px 就是个孤零零的
 * 书名号, 看着像渲染坏了。取第一个真正的字母 / 数字 / 汉字。
 */
export function posterInitial(item: ItemPresentationInput): string {
  const match = displayTitle(item).match(/[\p{L}\p{N}]/u);
  if (match) return match[0]!.toUpperCase();
  // 标题全是符号时退回番号的第一个字符, 再不行给个占位符 —— 占位卡不能空着
  return item.number.trim().slice(0, 1).toUpperCase() || "?";
}

/**
 * 列表标题下那行识别信息的分段: 发行日期 / 时长 / 标签 (最多 maxTags 个) / 原文标题。
 *
 * 缺的字段直接不出现, 不留下孤零零的 ` / `。原文标题只在跟标题不同时才加 ——
 * 翻译过的条目 `title` 是中文、`titleOriginal` 是日文, 两条一起看才认得出是哪部。
 */
export function itemMetaParts(item: ItemPresentationInput, maxTags = 3): string[] {
  const parts: string[] = [];
  const release = item.release_date?.trim();
  if (release) parts.push(release);
  if (typeof item.duration_min === "number" && Number.isFinite(item.duration_min) && item.duration_min > 0) {
    parts.push(`${item.duration_min} 分钟`);
  }
  const tags = (item.tags ?? []).map((tag) => tag.trim()).filter(Boolean).slice(0, maxTags);
  parts.push(...tags);
  const original = item.titleOriginal?.trim();
  if (original && original.toLowerCase() !== (item.title ?? "").trim().toLowerCase()) {
    parts.push(original);
  }
  return parts;
}

/** 列表标题下的那行小字: 分段用 ` / ` 连接。 */
export function itemMetaLine(item: ItemPresentationInput, maxTags = 3): string {
  return itemMetaParts(item, maxTags).join(" / ");
}

/** 命令面板条目命中的副行: 片商 + 演员 (最多 maxActors 个), 帮人确认是不是那一条。 */
export function paletteItemSub(item: ItemPresentationInput, maxActors = 2): string {
  const parts: string[] = [];
  const studio = item.studio?.trim();
  if (studio) parts.push(studio);
  const actors = (item.actors ?? []).map((actor) => actor.trim()).filter(Boolean).slice(0, maxActors);
  if (actors.length > 0) parts.push(actors.join("、"));
  return parts.join(" / ");
}
