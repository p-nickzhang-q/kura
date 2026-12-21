import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRuntime } from "../src/runtime";
import { createLibrary } from "../src/db/rows";
import {
  PLAYBACK_FINISHED_RATIO,
  PLAYBACK_RESUME_MIN_SEC,
  PLAYBACK_RESUME_TAIL_SEC,
  clampPlaybackPosition,
  getFileProgress,
  getPlaybackMap,
  isPlaybackFinished,
  isResumablePosition,
  recordPlayback,
  summarizeItemPlayback,
  summarizeItemsPlayback,
  type PlaybackFileEntry,
} from "../src/playback";

describe("播放进度纯函数", () => {
  test("常量口径: 95% 已看 / 5 秒起续播 / 尾部 10 秒不续播", () => {
    expect(PLAYBACK_FINISHED_RATIO).toBe(0.95);
    expect(PLAYBACK_RESUME_MIN_SEC).toBe(5);
    expect(PLAYBACK_RESUME_TAIL_SEC).toBe(10);
  });

  test("clampPlaybackPosition 钳制到 [0, duration], 非法回 0", () => {
    expect(clampPlaybackPosition(8, 30)).toBe(8);
    expect(clampPlaybackPosition(-3, 30)).toBe(0);
    expect(clampPlaybackPosition(99, 30)).toBe(30);
    expect(clampPlaybackPosition(Number.NaN, 30)).toBe(0);
    expect(clampPlaybackPosition(8, 0)).toBe(0);
    expect(clampPlaybackPosition(8, -1)).toBe(0);
    expect(clampPlaybackPosition(8, Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("isPlaybackFinished: 显式 true 或 >=95%; 显式 false 不推翻 95% 兜底", () => {
    expect(isPlaybackFinished(28.5, 30)).toBe(true); // 30 * 0.95
    expect(isPlaybackFinished(28.49, 30)).toBe(false);
    expect(isPlaybackFinished(1, 30, true)).toBe(true);
    expect(isPlaybackFinished(29, 30, false)).toBe(true);
    expect(isPlaybackFinished(1, 30, false)).toBe(false);
    expect(isPlaybackFinished(1, 0)).toBe(false);
  });

  test("isResumablePosition 过滤已看完 / 不足 5 秒 / 距结尾不足 10 秒", () => {
    expect(isResumablePosition(5, 30, false)).toBe(true);
    expect(isResumablePosition(4.99, 30, false)).toBe(false);
    expect(isResumablePosition(19.99, 30, false)).toBe(true);
    expect(isResumablePosition(20, 30, false)).toBe(false); // 距结尾正好 10 秒不算
    expect(isResumablePosition(8, 30, true)).toBe(false);
    expect(isResumablePosition(8, 0, false)).toBe(false);
    // 短片 (<=15s) 永远没有续播区间
    expect(isResumablePosition(5, 15, false)).toBe(false);
  });

  test("summarizeItemPlayback: 无文件 / 无进度 / 部分看完 / 全部看完", () => {
    expect(summarizeItemPlayback([])).toEqual({ watched: false, resume: null });

    const noProgress: PlaybackFileEntry[] = [
      { fileId: 1, positionSec: null, durationSec: null, finished: false, updatedAt: null },
    ];
    expect(summarizeItemPlayback(noProgress)).toEqual({ watched: false, resume: null });

    const partial = summarizeItemPlayback([
      { fileId: 1, positionSec: 30, durationSec: 30, finished: true, updatedAt: 100 },
      { fileId: 2, positionSec: null, durationSec: null, finished: false, updatedAt: null },
    ]);
    expect(partial.watched).toBe(false);
    expect(partial.resume).toBeNull();

    const allWatched = summarizeItemPlayback([
      { fileId: 1, positionSec: 30, durationSec: 30, finished: true, updatedAt: 100 },
      { fileId: 2, positionSec: 29, durationSec: 30, finished: true, updatedAt: 200 },
    ]);
    expect(allWatched.watched).toBe(true);
    expect(allWatched.resume).toBeNull();
  });

  test("summarizeItemPlayback: 多文件取 latest 未看完 resume, 过滤 <5s / 尾部 10s / 已看完", () => {
    const entries: PlaybackFileEntry[] = [
      { fileId: 1, positionSec: 4.5, durationSec: 300, finished: false, updatedAt: 900 }, // <5s
      { fileId: 2, positionSec: 290, durationSec: 300, finished: false, updatedAt: 950 }, // 距结尾 10s 内
      { fileId: 3, positionSec: 100, durationSec: 300, finished: true, updatedAt: 1000 }, // 已看完
      { fileId: 4, positionSec: 50, durationSec: 300, finished: false, updatedAt: 500 },
      { fileId: 5, positionSec: 80, durationSec: 300, finished: false, updatedAt: 800 },
    ];
    const summary = summarizeItemPlayback(entries);
    expect(summary.watched).toBe(false);
    expect(summary.resume).toEqual({ fileId: 5, positionSec: 80, durationSec: 300, updatedAt: 800 });

    // 更新时间相同按 fileId 大者稳定取胜
    const tie = summarizeItemPlayback([
      { fileId: 2, positionSec: 20, durationSec: 100, finished: false, updatedAt: 777 },
      { fileId: 1, positionSec: 30, durationSec: 100, finished: false, updatedAt: 777 },
    ]);
    expect(tie.resume?.fileId).toBe(2);
  });
});

describe("播放进度 SQLite 读写", () => {
  let root: string;
  let rt: Awaited<ReturnType<typeof openRuntime>>;
  let libraryId: number;
  let fileId: number;
  let fileId2: number;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kura-playback-"));
    rt = await openRuntime({ dataDir: join(root, "data") });
    const library = createLibrary(rt.db, { name: "片库", root: join(root, "movies"), domain: "av" });
    libraryId = library.id;
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', '片一')", ["ABC-001"]);
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [join(root, "movies", "ABC-001", "ABC-001.mp4"), libraryId, "ABC-001", 1024, 1],
    );
    fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where path like '%ABC-001.mp4'")!.id;
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [join(root, "movies", "ABC-001", "ABC-001-cd2.mp4"), libraryId, "ABC-001", 2048, 1],
    );
    fileId2 = rt.db.get<{ id: number }>("select rowid as id from media_files where path like '%cd2.mp4'")!.id;
  });

  afterEach(async () => {
    rt.close();
    await rm(root, { recursive: true, force: true });
  });

  test("recordPlayback 写入/覆盖 (upsert) 并按 95% 自动 finished", () => {
    const first = recordPlayback(rt, { fileId, positionSec: 8, durationSec: 30 }, 1000);
    expect(first).toEqual({
      fileId,
      positionSec: 8,
      durationSec: 30,
      finished: false,
      updatedAt: 1000,
    });
    expect(getFileProgress(rt, fileId)).toEqual(first);

    const second = recordPlayback(rt, { fileId, positionSec: 12, durationSec: 30 }, 2000);
    expect(second.positionSec).toBe(12);
    expect(second.updatedAt).toBe(2000);
    // 同一 file_id 只保留一行
    expect(rt.db.get<{ c: number }>("select count(*) c from playback_progress")?.c).toBe(1);

    const nearEnd = recordPlayback(rt, { fileId, positionSec: 28.5, durationSec: 30 }, 3000);
    expect(nearEnd.finished).toBe(true);

    // 从头重播: 位置 <95% 且显式 false 时已看状态清除
    const replay = recordPlayback(rt, { fileId, positionSec: 0, durationSec: 30, finished: false }, 4000);
    expect(replay.finished).toBe(false);
    expect(getFileProgress(rt, fileId)?.finished).toBe(false);

    // 显式 true 即使位置很低也算已看
    const explicit = recordPlayback(rt, { fileId, positionSec: 1, durationSec: 30, finished: true }, 5000);
    expect(explicit.finished).toBe(true);
  });

  test("recordPlayback clamps position into [0, duration]", () => {
    expect(recordPlayback(rt, { fileId, positionSec: -10, durationSec: 30 }, 1).positionSec).toBe(0);
    expect(recordPlayback(rt, { fileId, positionSec: 999, durationSec: 30 }, 2).positionSec).toBe(30);
  });

  test("recordPlayback 拒绝未知 fileId / 未绑定条目的文件 / 非法 duration / 非有限数", () => {
    expect(() => recordPlayback(rt, { fileId: 999999, positionSec: 1, durationSec: 30 })).toThrow(/不存在/);
    expect(() => recordPlayback(rt, { fileId: 0, positionSec: 1, durationSec: 30 })).toThrow(/正整数/);
    expect(() => recordPlayback(rt, { fileId: 1.5, positionSec: 1, durationSec: 30 })).toThrow(/正整数/);
    expect(() => recordPlayback(rt, { fileId, positionSec: 1, durationSec: 0 })).toThrow(/durationSec/);
    expect(() => recordPlayback(rt, { fileId, positionSec: 1, durationSec: -5 })).toThrow(/durationSec/);
    expect(() => recordPlayback(rt, { fileId, positionSec: Number.NaN, durationSec: 30 })).toThrow(/positionSec/);
    expect(() => recordPlayback(rt, { fileId, positionSec: 1, durationSec: Number.POSITIVE_INFINITY })).toThrow(/durationSec/);

    // number 为空的文件行也不能记
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, null, 10, 1)",
      [join(root, "movies", "loose.mp4"), libraryId],
    );
    const looseId = rt.db.get<{ id: number }>("select rowid as id from media_files where path like '%loose.mp4'")!.id;
    expect(() => recordPlayback(rt, { fileId: looseId, positionSec: 1, durationSec: 30 })).toThrow(/不存在/);
  });

  test("getPlaybackMap / summarizeItemsPlayback 聚合多文件、无文件与垃圾行", () => {
    recordPlayback(rt, { fileId, positionSec: 10, durationSec: 100 }, 1000);
    recordPlayback(rt, { fileId: fileId2, positionSec: 20, durationSec: 100 }, 2000);

    const map = getPlaybackMap(rt, [fileId, fileId2, 99999]);
    expect(map.get(fileId)?.positionSec).toBe(10);
    expect(map.get(fileId2)?.positionSec).toBe(20);
    expect(map.has(99999)).toBe(false);
    expect(getPlaybackMap(rt, []).size).toBe(0);
    expect(getFileProgress(rt, 99999)).toBeNull();

    const summaries = summarizeItemsPlayback(rt, ["ABC-001", "EMPTY-001"]);
    const summary = summaries.get("ABC-001")!;
    expect(summary.watched).toBe(false);
    expect(summary.resume).toEqual({
      fileId: fileId2,
      positionSec: 20,
      durationSec: 100,
      updatedAt: 2000,
    });
    expect(summaries.get("EMPTY-001")).toEqual({ watched: false, resume: null });

    // 两个文件都看完 → watched true, resume null
    recordPlayback(rt, { fileId, positionSec: 100, durationSec: 100 }, 3000);
    recordPlayback(rt, { fileId: fileId2, positionSec: 100, durationSec: 100 }, 4000);
    expect(summarizeItemsPlayback(rt, ["ABC-001"]).get("ABC-001")).toEqual({ watched: true, resume: null });

    // 只完一个文件: watched false (因为另一个文件没有 finished 也行? 这里两个都 finished 后重新打开第一个)
    recordPlayback(rt, { fileId, positionSec: 0, durationSec: 100, finished: false }, 5000);
    const partial = summarizeItemsPlayback(rt, ["ABC-001"]).get("ABC-001")!;
    expect(partial.watched).toBe(false);
    expect(partial.resume).toBeNull(); // 0 秒不续播

    // 条目有文件但没有任何 playback_progress 行
    rt.db.run("insert into items (number, content_type) values ('ABC-002', 'censored')");
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [join(root, "movies", "ABC-002", "ABC-002.mp4"), libraryId, "ABC-002", 10, 1],
    );
    const noProgress = summarizeItemsPlayback(rt, ["ABC-002"]).get("ABC-002")!;
    expect(noProgress).toEqual({ watched: false, resume: null });
  });
});
