import { AppError, EXIT } from "../exit";
import type { Runtime } from "../runtime";
import { countItems } from "./scrape";

/**
 * 收藏: 人给条目打的单个标记。
 *
 * 为什么是"时间"而不是布尔: 卡片上要能说"什么时候收的", 而且按收藏时间排序
 * 不需要再加一列。取消收藏写回 null, 不保留历史 —— 收藏是**当前状态**,
 * 不是行为日志。
 */
export interface FavoriteResult {
  key: string;
  /** unix 秒; null = 已取消收藏。 */
  favoritedAt: number | null;
}

export function setFavorite(rt: Runtime, key: string, favorite: boolean): FavoriteResult {
  // 番号大小写不敏感: CLI 里 `item favorite ssis-001` 与界面点星标必须落到同一行
  const row = rt.db.get<{ number: string }>("select number from items where lower(number) = lower(?)", [key]);
  if (!row) throw new AppError(`条目不存在: ${key}`, EXIT.NOT_FOUND, { key });

  const favoritedAt = favorite ? Math.floor(Date.now() / 1000) : null;
  rt.db.run("update items set favorited_at = ? where number = ?", [favoritedAt, row.number]);
  return { key: row.number, favoritedAt };
}

/**
 * 收藏了多少条。
 *
 * 刻意走 countItems 而不是另写一句 count: 界面上的「★ 收藏 N」和点进去的列表
 * 必须同口径(尤其"按库"这条), 分两处写迟早对不上。
 */
export function countFavorites(rt: Runtime, options: { libraryId?: number } = {}): number {
  return countItems(rt, { favorite: true, libraryId: options.libraryId });
}
