import type { Runtime } from "../runtime";

/**
 * NFO 的"写到哪儿了"基线: 上次成功写 nfo 时, 该库 `items.updated_at` 的最大值。
 *
 * 为什么要它: 待办页的「NFO 待回写」以前靠整库跑一遍 `syncNfo` 干跑 —— 逐条读
 * `.nfo` 比对内容, 条目一多就是几十秒, 而且把主进程占死。有了基线, 判断退化成
 * 一条 SQL: `exists(items.updated_at > 基线)`。
 *
 * 存在 `todo_cache` 里而不是新开一张表: 它本来就是"给待办页用的可变状态",
 * 一个 key 一行, 不值得为这个动 schema。**漏调用只会让那一行一直显示"有活"
 * (宁可多提示), 不会骗人说已经写好了。**
 */
const NFO_BASELINE_PREFIX = "nfo_at:";

/** 写完 nfo 之后调一次。 */
export function markNfoWritten(rt: Runtime, libraryId: number): void {
  const row = rt.db.get<{ stamp: number | null }>(
    "select coalesce(max(i.updated_at), 0) as stamp from items i where i.number in (select number from media_files where library_id = ?)",
    [libraryId],
  );
  rt.db.run(
    "insert into todo_cache (key, payload, computed_at) values (?, '', ?) on conflict(key) do update set computed_at = excluded.computed_at",
    [`${NFO_BASELINE_PREFIX}${libraryId}`, row?.stamp ?? 0],
  );
}

/** null = 从没写过 nfo, 调用方按"全是待办"处理。 */
export function readNfoBaseline(rt: Runtime, libraryId: number): number | null {
  const row = rt.db.get<{ computed_at: number }>("select computed_at from todo_cache where key = ?", [
    `${NFO_BASELINE_PREFIX}${libraryId}`,
  ]);
  return row ? row.computed_at : null;
}

/** 这个库有没有条目在基线之后改过 (找到一条就够)。 */
export function nfoPending(rt: Runtime, libraryId: number): boolean {
  const baseline = readNfoBaseline(rt, libraryId);
  // 按真假判断, 不写 `!== null`: bun 的 sqlite 查不到返回 null, Electron 里的
  // node:sqlite 返回 undefined —— 用 `!== null` 在桌面上会永远是"有待办"。
  const row = rt.db.get<{ one: number }>(
    `select 1 as one from items
     where updated_at > ? and number in (select number from media_files where library_id = ?)
     limit 1`,
    [baseline ?? -1, libraryId],
  );
  return Boolean(row);
}
