import { AppError, EXIT } from "./exit";
import type { Runtime } from "./runtime";

/**
 * 局域网播放进度 (ADR 0014)。
 *
 * 只写本机 SQLite 的 `playback_progress`: 不写 NFO、不碰桌面端 / CLI、
 * 不同步 Emby / Jellyfin。入口只有局域网播放页的 `POST /playback`。
 *
 * 阈值集中在这里, 服务端与页面 (页面内嵌一份同口径常量) 必须一致:
 *  - 看到 `duration * 0.95` 及以上, 或显式 `finished=true` → 已看;
 *  - 续播只认未看完 + 已看 ≥5 秒 + 距结尾 >10 秒的进度, 多文件取更新时间最新的一条。
 */
export const PLAYBACK_FINISHED_RATIO = 0.95;
export const PLAYBACK_RESUME_MIN_SEC = 5;
export const PLAYBACK_RESUME_TAIL_SEC = 10;
/** POST /playback 的请求体上限: 一个只有几个数字的 JSON, 4KB 足够防滥用。 */
export const MAX_PLAYBACK_BODY_BYTES = 4096;

export interface PlaybackProgress {
  fileId: number;
  positionSec: number;
  durationSec: number;
  finished: boolean;
  /** epoch 毫秒 (Date.now()) */
  updatedAt: number;
}

export interface PlaybackResume {
  fileId: number;
  positionSec: number;
  durationSec: number;
  updatedAt: number;
}

export interface ItemPlaybackSummary {
  watched: boolean;
  resume: PlaybackResume | null;
}

/**
 * 聚合用的纯输入: 条目名下每个文件一条。
 * 没有进度行的文件用 null 字段表示 (finished=false), 这样「至少 1 个文件且全部已看」
 * 才能把「某文件从没播过」正确算成未看完。
 */
export interface PlaybackFileEntry {
  fileId: number;
  positionSec: number | null;
  durationSec: number | null;
  finished: boolean;
  updatedAt: number | null;
}

export interface RecordPlaybackInput {
  fileId: number;
  positionSec: number;
  durationSec: number;
  finished?: boolean;
}

interface ProgressRow {
  file_id: number;
  position_sec: number;
  duration_sec: number;
  finished: number;
  updated_at: number;
}

function rowToProgress(row: ProgressRow): PlaybackProgress {
  return {
    fileId: row.file_id,
    positionSec: row.position_sec,
    durationSec: row.duration_sec,
    finished: row.finished === 1,
    updatedAt: row.updated_at,
  };
}

/** 把位置钳制到 [0, duration]; 非法输入回 0。纯函数。 */
export function clampPlaybackPosition(positionSec: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  if (!Number.isFinite(positionSec)) return 0;
  return Math.min(durationSec, Math.max(0, positionSec));
}

/**
 * 已看判定: 显式 `finished=true` 或位置达到 95% 阈值。
 * 显式 `finished=false` 不会推翻 ≥95% 的兜底 —— 位置已经到结尾了就是看完了。
 */
export function isPlaybackFinished(positionSec: number, durationSec: number, explicit?: boolean): boolean {
  if (explicit === true) return true;
  if (!Number.isFinite(positionSec) || !Number.isFinite(durationSec) || durationSec <= 0) return false;
  return positionSec >= durationSec * PLAYBACK_FINISHED_RATIO;
}

/** 这条进度是否适合当「继续播放」: 未看完、至少看了 5 秒、离结尾还剩 10 秒以上。 */
export function isResumablePosition(positionSec: number, durationSec: number, finished: boolean): boolean {
  if (finished) return false;
  if (!Number.isFinite(positionSec) || !Number.isFinite(durationSec) || durationSec <= 0) return false;
  return positionSec >= PLAYBACK_RESUME_MIN_SEC && positionSec < durationSec - PLAYBACK_RESUME_TAIL_SEC;
}

/**
 * 把一个条目的全部文件聚合成 watched / resume。纯函数。
 * 多文件 (剧集) 的续播取最近更新的一条未看完进度; 全部文件 finished 才算 watched。
 */
export function summarizeItemPlayback(files: PlaybackFileEntry[]): ItemPlaybackSummary {
  if (files.length === 0) return { watched: false, resume: null };
  const watched = files.every((file) => file.finished === true);
  let resume: PlaybackResume | null = null;
  for (const file of files) {
    if (file.positionSec === null || file.durationSec === null || file.updatedAt === null) continue;
    if (!isResumablePosition(file.positionSec, file.durationSec, file.finished === true)) continue;
    if (
      !resume ||
      file.updatedAt > resume.updatedAt ||
      (file.updatedAt === resume.updatedAt && file.fileId > resume.fileId)
    ) {
      resume = {
        fileId: file.fileId,
        positionSec: file.positionSec,
        durationSec: file.durationSec,
        updatedAt: file.updatedAt,
      };
    }
  }
  return { watched, resume };
}

/**
 * 记录/覆盖一个文件的播放进度。
 * fileId 必须是 media_files 里已登记且绑定条目的 rowid; durationSec 必须有限且 >0。
 * updatedAt 用 epoch 毫秒 (Date.now()) —— 多文件续播按它取最新, 秒级在快速切集时会并列。
 */
export function recordPlayback(rt: Runtime, input: RecordPlaybackInput, nowMs: number = Date.now()): PlaybackProgress {
  if (!Number.isSafeInteger(input.fileId) || input.fileId <= 0) {
    throw new AppError("fileId 必须是正整数", EXIT.USAGE, { fileId: input.fileId });
  }
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0) {
    throw new AppError("durationSec 必须是正的有限数", EXIT.USAGE, { durationSec: input.durationSec });
  }
  if (!Number.isFinite(input.positionSec)) {
    throw new AppError("positionSec 必须是有限数", EXIT.USAGE, { positionSec: input.positionSec });
  }
  const row = rt.db.get<{ number: string | null }>("select number from media_files where rowid = ?", [input.fileId]);
  if (!row || !row.number || row.number.trim() === "") {
    throw new AppError(`文件不存在或未绑定条目: ${input.fileId}`, EXIT.NOT_FOUND, { fileId: input.fileId });
  }
  const positionSec = clampPlaybackPosition(input.positionSec, input.durationSec);
  const finished = isPlaybackFinished(positionSec, input.durationSec, input.finished);
  const updatedAt = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  rt.db.run(
    `insert into playback_progress (file_id, number, position_sec, duration_sec, finished, updated_at)
     values (?, ?, ?, ?, ?, ?)
     on conflict(file_id) do update set
       number = excluded.number,
       position_sec = excluded.position_sec,
       duration_sec = excluded.duration_sec,
       finished = excluded.finished,
       updated_at = excluded.updated_at`,
    [input.fileId, row.number, positionSec, input.durationSec, finished ? 1 : 0, updatedAt],
  );
  return {
    fileId: input.fileId,
    positionSec,
    durationSec: input.durationSec,
    finished,
    updatedAt,
  };
}

/** 一次查一批文件 id 的进度 (列表/详情共用), 避免逐条 SQL。 */
export function getPlaybackMap(rt: Runtime, fileIds: number[]): Map<number, PlaybackProgress> {
  const ids = [...new Set(fileIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const map = new Map<number, PlaybackProgress>();
  // SQLite 默认变量上限 999; 分批查。
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = rt.db.all<ProgressRow>(
      `select file_id, position_sec, duration_sec, finished, updated_at
       from playback_progress where file_id in (${chunk.map(() => "?").join(", ")})`,
      chunk,
    );
    for (const row of rows) map.set(row.file_id, rowToProgress(row));
  }
  return map;
}

export function getFileProgress(rt: Runtime, fileId: number): PlaybackProgress | null {
  if (!Number.isSafeInteger(fileId) || fileId <= 0) return null;
  const row = rt.db.get<ProgressRow>(
    "select file_id, position_sec, duration_sec, finished, updated_at from playback_progress where file_id = ?",
    [fileId],
  );
  return row ? rowToProgress(row) : null;
}

/**
 * 一页条目的 watched / resume 聚合: 只查一次 media_files left join playback_progress,
 * 按 number 分组后交给纯函数 summarizeItemPlayback —— 不按条目逐个 SQL (N+1)。
 */
export function summarizeItemsPlayback(rt: Runtime, keys: string[]): Map<string, ItemPlaybackSummary> {
  const uniqueKeys = [...new Set(keys.filter((key) => typeof key === "string" && key !== ""))];
  const out = new Map<string, ItemPlaybackSummary>();
  for (const key of uniqueKeys) out.set(key, { watched: false, resume: null });
  if (uniqueKeys.length === 0) return out;
  const byKey = new Map<string, PlaybackFileEntry[]>();
  for (let i = 0; i < uniqueKeys.length; i += 500) {
    const chunk = uniqueKeys.slice(i, i + 500);
    const rows = rt.db.all<{
      number: string;
      file_id: number;
      position_sec: number | null;
      duration_sec: number | null;
      finished: number | null;
      updated_at: number | null;
    }>(
      `select m.number as number, m.rowid as file_id,
              p.position_sec as position_sec, p.duration_sec as duration_sec,
              p.finished as finished, p.updated_at as updated_at
       from media_files m
       left join playback_progress p on p.file_id = m.rowid
       where m.number in (${chunk.map(() => "?").join(", ")})`,
      chunk,
    );
    for (const row of rows) {
      const list = byKey.get(row.number) ?? [];
      list.push({
        fileId: row.file_id,
        positionSec: row.position_sec,
        durationSec: row.duration_sec,
        finished: row.finished === 1,
        updatedAt: row.updated_at,
      });
      byKey.set(row.number, list);
    }
  }
  for (const key of uniqueKeys) {
    out.set(key, summarizeItemPlayback(byKey.get(key) ?? []));
  }
  return out;
}
