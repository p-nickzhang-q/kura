/**
 * 可重复实测: HLS 连续分段管线 (改前/改后对照) + 安卓 ExoPlayer 缓冲策略参数.
 *
 * 用法:
 *   bun run scripts/measure-hls-android-buffer.ts
 *   KURA_CORE_ROOT=/path/to/worktree bun run scripts/measure-hls-android-buffer.ts
 *
 * 只使用临时目录 + 合成素材 (testsrc2/sine), 不访问真实媒体库/网络;
 * 输出 JSON 到 stdout, 不含 token/路径以外敏感值 (路径只在临时目录)。
 */
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const coreRoot = resolve(process.env.KURA_CORE_ROOT ?? process.cwd());
const core = (rel: string) => import(pathToFileURL(join(coreRoot, rel)).href);

const {
  startLanServer,
  generateLanToken,
  resetLanTranscodeCache,
  hlsSchedulerSnapshot,
  configureHlsIdleCleanup,
  HLS_SEGMENT_SEC,
} = await core("packages/core/src/lan.ts");
const { openRuntime } = await core("packages/core/src/runtime.ts");
const { createLibrary } = await core("packages/core/src/db/rows.ts");

const port = Number(process.env.KURA_MEASURE_PORT ?? 48632);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const round = (n: number, digits = 3) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);

function makeVideo(outPath: string, args: string[]): boolean {
  const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, outPath], {
    encoding: "utf8",
  });
  return made.status === 0;
}

function ffprobeJson(path: string, args: string[]): any {
  const out = spawnSync("ffprobe", ["-v", "error", ...args, "-of", "json", path], { encoding: "utf8" });
  if (out.status !== 0) return null;
  try {
    return JSON.parse(out.stdout);
  } catch {
    return null;
  }
}

function audioMetrics(path: string): {
  packets: number;
  dtsRegressions: number;
  maxOverlapSec: number;
  maxGapSec: number;
} {
  const out = spawnSync(
    "ffprobe",
    [
      "-v", "error", "-select_streams", "a:0",
      "-show_entries", "packet=pts_time,dts_time,duration_time",
      "-of", "csv=p=0", path,
    ],
    { encoding: "utf8" },
  );
  const rows: { dts: number; dur: number }[] = [];
  for (const line of out.stdout.split(/\r?\n/)) {
    const parts = line.split(",");
    if (parts.length < 3) continue;
    const dts = Number(parts[1]);
    const dur = Number(parts[2]);
    if (Number.isFinite(dts) && Number.isFinite(dur)) rows.push({ dts, dur });
  }
  let dtsRegressions = 0;
  let maxOverlap = 0;
  let maxGap = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const prev = rows[i - 1]!;
    const cur = rows[i]!;
    if (cur.dts < prev.dts - 1e-6) dtsRegressions += 1;
    const overlap = prev.dts + prev.dur - cur.dts;
    if (overlap > maxOverlap) maxOverlap = overlap;
    const gap = cur.dts - (prev.dts + prev.dur);
    if (gap > maxGap) maxGap = gap;
  }
  return {
    packets: rows.length,
    dtsRegressions,
    maxOverlapSec: round(maxOverlap, 4) ?? 0,
    maxGapSec: round(maxGap, 4) ?? 0,
  };
}

function videoMetrics(path: string): { packets: number; dtsRegressions: number; durationSec: number | null } {
  const out = spawnSync(
    "ffprobe",
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=dts_time", "-of", "csv=p=0", path],
    { encoding: "utf8" },
  );
  const dts: number[] = [];
  for (const line of out.stdout.split(/\r?\n/)) {
    const first = line.split(",")[0]?.trim() ?? "";
    if (!first) continue;
    const n = Number(first);
    if (Number.isFinite(n)) dts.push(n);
  }
  let dtsRegressions = 0;
  for (let i = 1; i < dts.length; i += 1) {
    if (dts[i]! < dts[i - 1]! - 1e-6) dtsRegressions += 1;
  }
  const fmt = ffprobeJson(path, ["-show_entries", "format=duration"]);
  const duration = Number(fmt?.format?.duration);
  return {
    packets: dts.length,
    dtsRegressions,
    durationSec: Number.isFinite(duration) ? round(duration, 3) : null,
  };
}

function parseExtinfs(playlist: string): number[] {
  return playlist
    .split("\n")
    .filter((line) => line.startsWith("#EXTINF:"))
    .map((line) => Number(line.slice(8, -1)));
}

const root = await mkdtemp(join(tmpdir(), "kura-hls-measure-"));
const rt = await openRuntime({ dataDir: join(root, "data") });
let info: Awaited<ReturnType<typeof startLanServer>> | null = null;
const report: Record<string, unknown> = { coreRoot, ffmpeg: "", hlsSegmentSec: HLS_SEGMENT_SEC, scenarios: {} };

try {
  const version = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).stdout.split("\n")[0] ?? "";
  report.ffmpeg = version.trim();
  const movies = join(root, "movies");
  const library = createLibrary(rt.db, { name: "measure", root: movies, domain: "av" });
  const token = generateLanToken();
  info = await startLanServer(rt, { token, port, portAttempts: 1, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${info.port}`;
  const auth = `token=${encodeURIComponent(token)}`;

  const addVideo = async (
    number: string,
    ffmpegArgs: string[],
    copyFrom?: string,
  ): Promise<{ fileId: number; videoPath: string } | null> => {
    const dir = join(movies, number);
    await mkdir(dir, { recursive: true });
    const videoPath = join(dir, `${number}.mp4`);
    if (copyFrom) {
      await copyFile(copyFrom, videoPath);
    } else if (!makeVideo(videoPath, ffmpegArgs)) {
      return null;
    }
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, "片一"]);
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [videoPath, library.id, number, 1024, 1],
    );
    const fileId = rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", [number])!.id;
    return { fileId, videoPath };
  };

  const measurePlaylist = async (
    fileId: number,
    query = "",
    fetchAllSegments = true,
    label = "sample",
  ): Promise<any> => {
    resetLanTranscodeCache();
    const t0 = Date.now();
    const plRes = await fetch(`${base}/hls/${fileId}/index.m3u8?${auth}${query}`);
    const playlist = await plRes.text();
    const playlistMs = Date.now() - t0;
    const extinfs = parseExtinfs(playlist);
    const targetDuration = /#EXT-X-TARGETDURATION:(\d+)/.exec(playlist)?.[1] ?? null;
    const afterPlaylist = hlsSchedulerSnapshot();
    const result: any = {
      label,
      status: plRes.status,
      playlistMs,
      segmentCount: extinfs.length,
      targetDuration,
      extinf: extinfs,
      segmentDurationMin: extinfs.length ? round(Math.min(...extinfs)) : null,
      segmentDurationMax: extinfs.length ? round(Math.max(...extinfs)) : null,
      sessionStartIndexes: afterPlaylist.sessions?.map((s) => s.startIndex) ?? [],
      spawnedAfterPlaylist: afterPlaylist.spawnedJobs,
    };
    if (!fetchAllSegments) return { result, playlist, extinfs };
    const segTimes: number[] = [];
    const segBytes: number[] = [];
    const segBodies: Buffer[] = [];
    const segStartTimes: (number | null)[] = [];
    const audioStartTimes: (number | null)[] = [];
    for (let i = 0; i < extinfs.length; i += 1) {
      const t = Date.now();
      const res = await fetch(`${base}/hls/${fileId}/seg/${i}.ts?${auth}`);
      const body = Buffer.from(await res.arrayBuffer());
      segTimes.push(Date.now() - t);
      segBytes.push(body.byteLength);
      segBodies.push(body);
      const segPath = join(root, `${label}-seg${i}.ts`);
      await writeFile(segPath, body);
      const streams = ffprobeJson(segPath, ["-show_entries", "stream=codec_type,start_time"]);
      const video = streams?.streams?.find((s: any) => s.codec_type === "video");
      const audioStream = streams?.streams?.find((s: any) => s.codec_type === "audio");
      segStartTimes.push(video ? Number(video.start_time) : null);
      audioStartTimes.push(audioStream ? Number(audioStream.start_time) : null);
    }
    const allPath = join(root, `${label}-all.ts`);
    await writeFile(allPath, Buffer.concat(segBodies));
    const finalSnap = hlsSchedulerSnapshot();
    const audio = audioMetrics(allPath);
    const video = videoMetrics(allPath);
    const sortedTimes = [...segTimes].sort((a, b) => a - b);
    const lastSegProbe = ffprobeJson(join(root, `${label}-seg${extinfs.length - 1}.ts`), [
      "-show_entries", "format=duration",
    ]);
    const firstSegStart = segStartTimes[0] ?? null;
    const expectedStart0 = 1.4;
    const maxDeviation = (values: (number | null)[]): number | null =>
      values.reduce<number | null>((max, value, idx) => {
        if (value === null) return max;
        const expected = expectedStart0 + idx * (extinfs[0] ?? 0);
        const dev = Math.abs(value - expected);
        return max === null || dev > max ? dev : max;
      }, null);
    const videoTimelineMaxDeviation = maxDeviation(segStartTimes);
    const audioTimelineMaxDeviation = maxDeviation(audioStartTimes);
    const avStartSkewMax = segStartTimes.reduce<number | null>((max, value, idx) => {
      const a = audioStartTimes[idx];
      if (value === null || a === null || a === undefined) return max;
      const diff = Math.abs(a - value);
      return max === null || diff > max ? diff : max;
    }, null);
    result.firstSegmentMs = segTimes[0] ?? null;
    result.perSegmentMs = segTimes;
    result.perSegmentMedianMs = sortedTimes.length ? sortedTimes[Math.floor(sortedTimes.length / 2)] : null;
    result.perSegmentMaxMs = sortedTimes.length ? sortedTimes[sortedTimes.length - 1] : null;
    result.segmentBytesMax = segBytes.length ? Math.max(...segBytes) : 0;
    result.segmentBytesSum = segBytes.reduce((a, b) => a + b, 0);
    result.spawnedJobs = finalSnap.spawnedJobs;
    result.cachedEntries = finalSnap.cachedEntries;
    result.cachedBytes = finalSnap.cachedBytes;
    result.activeSessions = finalSnap.active;
    result.video = video;
    result.audio = audio;
    result.videoStartDeviationMaxSec = round(videoTimelineMaxDeviation ?? 0, 4);
    result.audioStartDeviationMaxSec = round(audioTimelineMaxDeviation ?? 0, 4);
    result.avStartSkewMaxSec = round(avStartSkewMax ?? 0, 4);
    result.firstVideoStartSec = firstSegStart === null ? null : round(firstSegStart, 4);
    result.expectedFirstVideoStartSec = expectedStart0;
    result.lastSegmentDurationSec = Number(lastSegProbe?.format?.duration);
    result.lastSegmentDurationSec = Number.isFinite(result.lastSegmentDurationSec)
      ? round(result.lastSegmentDurationSec, 3)
      : null;
    return { result, playlist, extinfs };
  };

  // A) 30s 23.976fps + 48kHz AAC, yuv444p/high444 强制全转码
  const trans = await addVideo("MEAS-TRANS", [
    "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24000/1001:duration=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=30",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "48",
    "-c:a", "aac", "-b:a", "128k", "-ac", "2",
  ]);
  if (trans) {
    const { result: transResult } = await measurePlaylist(trans.fileId, "", true, "trans");
    (report.scenarios as any).transcode23976Aac = transResult;

    // D) playlist start 提示 (13s -> 覆盖目标的段), 不预取片头
    resetLanTranscodeCache();
    const hintRes = await fetch(`${base}/hls/${trans.fileId}/index.m3u8?${auth}&start=13`);
    const hintPlaylist = await hintRes.text();
    const hintExtinfs = parseExtinfs(hintPlaylist);
    const hintAfterPlaylist = hlsSchedulerSnapshot();
    // 等预取窗口跑完或被背压暂停 (最多 3s)
    for (let i = 0; i < 60; i += 1) {
      const snap = hlsSchedulerSnapshot();
      if (snap.cachedEntries >= 8 || snap.active === 0) break;
      await sleep(50);
    }
    const hintAfterPrefetch = hlsSchedulerSnapshot();
    const startIndex = hintAfterPlaylist.sessions?.[0]?.startIndex ?? null;
    const targetSeg = await fetch(`${base}/hls/${trans.fileId}/seg/${startIndex ?? 0}.ts?${auth}`);
    const targetBody = Buffer.from(await targetSeg.arrayBuffer());
    const targetPath = join(root, "hint-target.ts");
    await writeFile(targetPath, targetBody);
    const targetProbe = ffprobeJson(targetPath, ["-show_entries", "stream=codec_type,start_time"]);
    const targetVideo = targetProbe?.streams?.find((s: any) => s.codec_type === "video");
    // 片头 0 不在预取缓存里: 请求应触发新会话
    const beforeHead = hlsSchedulerSnapshot().spawnedJobs;
    const headSeg = await fetch(`${base}/hls/${trans.fileId}/seg/0.ts?${auth}`);
    await headSeg.arrayBuffer();
    const afterHead = hlsSchedulerSnapshot().spawnedJobs;
    // HEAD 不转码
    resetLanTranscodeCache();
    const headPl = await fetch(`${base}/hls/${trans.fileId}/index.m3u8?${auth}&start=10`, { method: "HEAD" });
    await headPl.arrayBuffer();
    const afterHeadRequest = hlsSchedulerSnapshot();
    (report.scenarios as any).playlistStartHint = {
      playlistSegmentCount: hintExtinfs.length,
      targetSegmentIndex: startIndex,
      prefetchWindowCachedEntries: hintAfterPrefetch.cachedEntries,
      spawnedAfterPlaylist: hintAfterPlaylist.spawnedJobs,
      spawnedAfterHeadSegment: afterHead - beforeHead,
      targetSegmentVideoStartSec: targetVideo ? round(Number(targetVideo.start_time), 4) : null,
      expectedTargetVideoStartSec: startIndex === null ? null : round(1.4 + startIndex * (hintExtinfs[0] ?? 0), 4),
      headStatus: headPl.status,
      headSpawned: afterHeadRequest.spawnedJobs,
      headActive: afterHeadRequest.active,
    };

    // 断连立即释放
    resetLanTranscodeCache();
    const controller = new AbortController();
    const aborted = fetch(`${base}/hls/${trans.fileId}/seg/0.ts?${auth}`, { signal: controller.signal }).catch(
      () => null,
    );
    controller.abort();
    await aborted;
    await sleep(200);
    const afterAbort = hlsSchedulerSnapshot();
    (report.scenarios as any).disconnect = {
      activeAfterAbort: afterAbort.active,
      waitersAfterAbort: afterAbort.sessions?.reduce((sum, s) => sum + s.waiting, 0) ?? 0,
    };

    // 空闲清理 (短窗口验证机制)
    resetLanTranscodeCache();
    configureHlsIdleCleanup(200);
    const idlePl = await fetch(`${base}/hls/${trans.fileId}/index.m3u8?${auth}`);
    await idlePl.text();
    const idleActiveStart = hlsSchedulerSnapshot().active;
    await sleep(700);
    const idleEnd = hlsSchedulerSnapshot();
    configureHlsIdleCleanup(null);
    (report.scenarios as any).idleCleanup = {
      activeAfterPlaylist: idleActiveStart,
      activeAfterIdle: idleEnd.active,
      jobsAfterIdle: idleEnd.jobs.length,
    };

    // 并发有界: 5 个不同文件同时请求首段, 活动会话峰值 <= 4
    const concDir = join(movies, "MEAS-CONC");
    await mkdir(concDir, { recursive: true });
    const concIds: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const number = `MEAS-CONC-${i}`;
      const path = join(concDir, `${number}.mp4`);
      await copyFile(trans.videoPath, path);
      rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, "片一"]);
      rt.db.run(
        "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
        [path, library.id, number, 1024, 1],
      );
      concIds.push(rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", [number])!.id);
    }
    resetLanTranscodeCache();
    let peakActive = 0;
    const poll = setInterval(() => {
      peakActive = Math.max(peakActive, hlsSchedulerSnapshot().active);
    }, 5);
    const concResults = await Promise.all(
      concIds.map(async (id) => {
        const res = await fetch(`${base}/hls/${id}/seg/0.ts?${auth}`);
        const body = Buffer.from(await res.arrayBuffer());
        return { status: res.status, bytes: body.byteLength };
      }),
    );
    clearInterval(poll);
    const concSnap = hlsSchedulerSnapshot();
    (report.scenarios as any).concurrency = {
      peakActiveSessions: peakActive,
      statuses: concResults.map((r) => r.status),
      okCount: concResults.filter((r) => r.status === 200).length,
      activeAfter: concSnap.active,
    };
    resetLanTranscodeCache();
  }

  // B) 24s 23.976fps + AAC 长 GOP (10s): 改前重封装长段, 改后超过 4s 上限回退 2s 全转码
  const longGop = await addVideo("MEAS-LONGGOP", [
    "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24000/1001:duration=24",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=24",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-profile:v", "high", "-level:v", "4.0",
    "-g", "240", "-keyint_min", "240", "-sc_threshold", "0",
    "-c:a", "aac", "-b:a", "96k", "-ac", "2",
  ]);
  if (longGop) {
    const { result } = await measurePlaylist(longGop.fileId, "", true, "longgop");
    (report.scenarios as any).longGop24s = result;
  }

  // C) 20s 24fps 无音轨 (1s GOP): 重封装 2s 段, 不因缺音轨失败
  const silent = await addVideo("MEAS-SILENT", [
    "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=20",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-profile:v", "high", "-level:v", "4.0",
    "-g", "24", "-keyint_min", "24", "-sc_threshold", "0",
  ]);
  if (silent) {
    const { result } = await measurePlaylist(silent.fileId, "", true, "silent");
    (report.scenarios as any).noAudio20s = result;
  }

  // E) LRU / 缓存窗口: 100s 10fps 强制全转码, 顺序取完所有段后回取第 0 段
  const window = await addVideo("MEAS-WINDOW", [
    "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10:duration=100",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=100",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-profile:v", "high444", "-g", "40",
    "-c:a", "aac", "-b:a", "64k", "-ac", "2",
  ]);
  if (window) {
    const { result } = await measurePlaylist(window.fileId, "", true, "window");
    const beforeHead = hlsSchedulerSnapshot().spawnedJobs;
    const headRes = await fetch(`${base}/hls/${window.fileId}/seg/0.ts?${auth}`);
    const headBody = Buffer.from(await headRes.arrayBuffer());
    const afterHead = hlsSchedulerSnapshot().spawnedJobs;
    const headPath = join(root, "window-head.ts");
    await writeFile(headPath, headBody);
    const headProbe = ffprobeJson(headPath, ["-show_entries", "stream=codec_type,start_time"]);
    const headVideo = headProbe?.streams?.find((s: any) => s.codec_type === "video");
    (report.scenarios as any).lruWindow100s = {
      ...result,
      headEvictedAndRebuilt: afterHead > beforeHead,
      spawnedBeforeHead: beforeHead,
      spawnedAfterHead: afterHead,
      headSegmentVideoStartSec: headVideo ? round(Number(headVideo.start_time), 4) : null,
    };
  }
} catch (err) {
  report.error = String((err as Error)?.message ?? err);
} finally {
  configureHlsIdleCleanup(null);
  try {
    resetLanTranscodeCache();
  } catch {
    // ignore
  }
  if (info) await info.close().catch(() => {});
  try {
    rt.close();
  } catch {
    // ignore
  }
  await rm(root, { recursive: true, force: true });
}

console.log(JSON.stringify(report, null, 2));
