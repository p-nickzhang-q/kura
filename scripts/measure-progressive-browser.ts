/**
 * 可重复实测（ADR 0024）：安卓改用 progressive fMP4 前的网页对照基准。
 *
 * 只使用临时目录 + 合成 1080p 素材（testsrc2/sine）与本地临时 LAN 服务，
 * 不访问真实媒体库/网络/手机；不输出 token 或完整播放 URL。
 *
 * 用法：
 *   bun run scripts/measure-progressive-browser.ts
 *   KURA_CORE_ROOT=/path/to/worktree bun run scripts/measure-progressive-browser.ts
 *
 * 指标（每个场景 3 次取中位）：
 * - `/transcode` full/copy：响应头（首个数据块写出时才有响应头）、首字节、首段 append、
 *   requestVideoFrameCallback 首帧；另测同一会话内缓冲内跳转与远距重建（新 start）耗时。
 * - `/video/:id` 原文件直链：HTTP Range 首字节、`<video>` 首帧与远距 seek（currentTime）。
 * - `/hls/:id/index.m3u8?start=`：仅 HTTP 对照（Chrome Linux 不原生播放 HLS，不做浏览器首帧）；
 *   playlist 耗时 + 覆盖目标的 2s TS 分段完整返回耗时（HLS 播放器必须等整段）。
 */
import { spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const coreRoot = resolve(process.env.KURA_CORE_ROOT ?? process.cwd());
const core = (rel: string) => import(pathToFileURL(join(coreRoot, rel)).href);

const { startLanServer, generateLanToken, resetLanTranscodeCache } = await core("packages/core/src/lan.ts");
const { openRuntime } = await core("packages/core/src/runtime.ts");
const { createLibrary } = await core("packages/core/src/db/rows.ts");

const port = Number(process.env.KURA_MEASURE_PORT ?? 48633);
const chromePath = process.env.CHROME_BIN ?? "google-chrome";
const round = (n: number | null | undefined, digits = 1) =>
  typeof n === "number" && Number.isFinite(n) ? Number(n.toFixed(digits)) : null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function runFfmpeg(args: string[], timeoutMs = 120000): boolean {
  const res = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (res.status !== 0) {
    console.error("ffmpeg failed:", res.stderr?.slice(-500));
    return false;
  }
  return true;
}

function makeVideo(outPath: string, pixFmt: "yuv420p" | "yuv444p"): boolean {
  const args = [
    "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=24:duration=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=30",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-crf", pixFmt === "yuv444p" ? "30" : "26",
    "-pix_fmt", pixFmt,
    ...(pixFmt === "yuv444p"
      ? ["-profile:v", "high444"]
      : ["-profile:v", "high", "-level:v", "4.2"]),
    "-g", "24",
    "-keyint_min", "24",
    "-sc_threshold", "0",
    "-c:a", "aac",
    "-b:a", "128k",
    "-ac", "2",
    "-shortest",
    outPath,
  ];
  return runFfmpeg(args);
}

// UTF-8 JSON 传输给 CDP，避免脚本里出现 token/URL 明文日志。
function buildPageScript() {
  return `(() => {
  const round = (n) => typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
  const now = () => performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function addVideo() {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.style.width = '640px';
    document.body.appendChild(v);
    return v;
  }
  function waitFrame(video, predicate, timeoutMs, since) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; resolve(null); } }, timeoutMs);
      const cb = (frameNow, meta) => {
        if (done) return;
        if (predicate(meta, frameNow)) {
          done = true;
          clearTimeout(timer);
          resolve({ ms: round(performance.now() - since), mediaTime: round(meta.mediaTime * 1000) / 1000 });
          return;
        }
        video.requestVideoFrameCallback(cb);
      };
      video.requestVideoFrameCallback(cb);
    });
  }
  async function measureHls({ fileId, token, startSec }) {
    const auth = encodeURIComponent(token);
    const t0 = now();
    const res = await fetch('/hls/' + fileId + '/index.m3u8?start=' + startSec.toFixed(3) + '&token=' + auth, { cache: 'no-store' });
    const headersMs = round(now() - t0);
    const text = await res.text();
    const playlistMs = round(now() - t0);
    const extinfs = text.split('\\n').filter((l) => l.startsWith('#EXTINF:')).map((l) => Number(l.slice(8, -1)));
    const uris = text.split('\\n').filter((l) => l.startsWith('seg/'));
    let index = Math.floor(startSec / 2);
    if (index >= uris.length) index = Math.max(0, uris.length - 1);
    const relSeg = uris[index] ? uris[index].split('?')[0] : ('seg/' + index + '.ts');
    const segPath = '/hls/' + fileId + '/' + relSeg + '?token=' + auth;
    const t1 = now();
    const segRes = await fetch(segPath, { cache: 'no-store' });
    const segHeadersMs = round(now() - t1);
    const reader = segRes.body.getReader();
    let firstByteMs = null, bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      if (firstByteMs === null) firstByteMs = round(now() - t1);
      bytes += value.byteLength;
    }
    const segmentFullMs = round(now() - t1);
    return {
      status: res.status, segStatus: segRes.status, segmentCount: extinfs.length,
      playlistHeadersMs: headersMs, playlistMs, selectedSegment: index,
      segHeadersMs, segFirstByteMs: firstByteMs, segFullMs: segmentFullMs, segBytes: bytes,
    };
  }
  async function measureTranscode({ fileId, token, mode, startSec, bufferedSeekTarget, timeoutMs }) {
    const MIME = 'video/mp4; codecs="avc1.64002A, mp4a.40.2"';
    const result = { mode, startSec, mseSupported: MediaSource.isTypeSupported(MIME) };
    if (!result.mseSupported) return result;
    const auth = encodeURIComponent(token);
    const path = '/transcode/' + fileId + '?' + (mode === 'copy' ? 'mode=copy&' : '') + 'start=' + startSec.toFixed(3) + '&token=' + auth;
    const video = addVideo();
    const ms = new MediaSource();
    const objectUrl = URL.createObjectURL(ms);
    const controller = new AbortController();
    let stop = false;
    const fetchStart = now();
    try {
      const sourceBufferPromise = new Promise((resolve, reject) => {
        ms.addEventListener('sourceopen', () => {
          try { resolve(ms.addSourceBuffer(MIME)); } catch (e) { reject(e); }
        }, { once: true });
      });
      video.src = objectUrl;
      const res = await fetch(path, { signal: controller.signal, cache: 'no-store' });
      result.status = res.status;
      result.headersMs = round(now() - fetchStart);
      if (!res.ok) {
        result.error = (await res.text()).slice(0, 120);
        return result;
      }
      const reader = res.body.getReader();
      const sb = await sourceBufferPromise;
      result.sourceOpenMs = round(now() - fetchStart);
      const framePromise = waitFrame(video, () => true, timeoutMs, fetchStart);
      let bytes = 0, chunks = 0, firstByteMs = null, firstAppendMs = null;
      let playStarted = false;
      const waitUpdate = () => new Promise((resolve) => sb.addEventListener('updateend', resolve, { once: true }));
      const pump = (async () => {
        try {
          for (;;) {
            if (stop) break;
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            bytes += value.byteLength;
            if (firstByteMs === null) firstByteMs = round(now() - fetchStart);
            if (sb.updating) await waitUpdate();
            sb.appendBuffer(value);
            await waitUpdate();
            chunks += 1;
            if (firstAppendMs === null) firstAppendMs = round(now() - fetchStart);
            if (!playStarted) {
              playStarted = true;
              video.play().catch(() => {});
            }
          }
        } catch (_) {}
      })();
      const frame = await framePromise;
      result.firstByteMs = firstByteMs;
      result.firstAppendMs = firstAppendMs;
      result.firstFrameMs = frame ? frame.ms : null;
      result.firstFrameMediaTime = frame ? frame.mediaTime : null;
      result.bytesAtFirstFrame = bytes;
      result.chunksAtFirstFrame = chunks;
      if (bufferedSeekTarget == null) {
        stop = true;
        controller.abort();
        reader.cancel().catch(() => {});
      }
      if (bufferedSeekTarget != null && frame) {
        // 等缓冲覆盖目标；网页在已缓冲区间内直接改 currentTime（不重建会话）。
        const bufferedDeadline = now() + 20000;
        while (now() < bufferedDeadline && !stop) {
          let end = 0;
          if (video.buffered.length) end = video.buffered.end(video.buffered.length - 1);
          if (end >= bufferedSeekTarget + 1.0) break;
          await sleep(20);
        }
        let end = 0;
        if (video.buffered.length) end = video.buffered.end(video.buffered.length - 1);
        result.bufferedAheadAtSeek = round(Math.max(0, end - video.currentTime));
        const tSeek = now();
        const seekFramePromise = waitFrame(video, (meta) => meta.mediaTime >= bufferedSeekTarget - 0.25, 8000, tSeek);
        video.currentTime = bufferedSeekTarget;
        const seekFrame = await seekFramePromise;
        result.bufferedSeekMs = seekFrame ? seekFrame.ms : null;
        result.bufferedSeekFrameMediaTime = seekFrame ? seekFrame.mediaTime : null;
        result.bytesAfterBufferedSeek = bytes;
      }
      stop = true;
      controller.abort();
      reader.cancel().catch(() => {});
      return result;
    } catch (e) {
      if (!result.error) result.error = String(e).slice(0, 160);
      return result;
    } finally {
      stop = true;
      controller.abort();
      try { video.pause(); } catch (_) {}
      try { video.removeAttribute('src'); video.load(); } catch (_) {}
      try { URL.revokeObjectURL(objectUrl); } catch (_) {}
      try { video.remove(); } catch (_) {}
    }
  }
  async function measureDirect({ fileId, token, seekTarget, timeoutMs }) {
    const auth = encodeURIComponent(token);
    const path = '/video/' + fileId + '?token=' + auth;
    const result = { type: 'direct' };
    // HTTP Range 首字节
    try {
      const t0 = now();
      const res = await fetch(path, { headers: { Range: 'bytes=0-262143' }, cache: 'no-store' });
      result.httpStatus = res.status;
      result.httpHeadersMs = round(now() - t0);
      result.contentRange = res.headers.get('Content-Range');
      const reader = res.body.getReader();
      const first = await reader.read();
      result.httpFirstByteMs = round(now() - t0);
      result.httpFirstChunkBytes = first.value ? first.value.byteLength : 0;
      await reader.cancel().catch(() => {});
    } catch (e) { result.httpError = String(e).slice(0, 120); }
    const video = addVideo();
    const t0 = now();
    try {
      const framePromise = waitFrame(video, () => true, timeoutMs, t0);
      video.src = path;
      video.play().catch(() => {});
      const frame = await framePromise;
      result.firstFrameMs = frame ? frame.ms : null;
      result.firstFrameMediaTime = frame ? frame.mediaTime : null;
      result.readyState = video.readyState;
      if (seekTarget != null && frame) {
        const tSeek = now();
        const seekFramePromise = waitFrame(video, (meta) => meta.mediaTime >= seekTarget - 0.5, 10000, tSeek);
        video.currentTime = seekTarget;
        const seekFrame = await seekFramePromise;
        result.seekMs = seekFrame ? seekFrame.ms : null;
        result.seekFrameMediaTime = seekFrame ? seekFrame.mediaTime : null;
      }
      return result;
    } catch (e) {
      result.error = String(e).slice(0, 160);
      return result;
    } finally {
      try { video.pause(); } catch (_) {}
      try { video.removeAttribute('src'); video.load(); } catch (_) {}
      try { video.remove(); } catch (_) {}
    }
  }
  window.__kuraMeasure = { measureTranscode, measureDirect, measureHls };
})();`;
}

// ---- minimal CDP client over Node/Bun WebSocket ----
type CdpResponse = { id?: number; result?: any; error?: { message?: string } };
class Cdp {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as CdpResponse;
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message ?? "cdp error"));
          else p.resolve(msg.result);
        }
      }
    });
  }
  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("cdp websocket error")), { once: true });
    });
  }
  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

const root = await mkdtemp(join(tmpdir(), "kura-progressive-measure-"));
const rt = await openRuntime({ dataDir: join(root, "data") });
let server: { port: number } | null = null;
let chrome: ReturnType<typeof Bun.spawn> | null = null;
let cdp: Cdp | null = null;
const report: Record<string, unknown> = { coreRoot, ffmpeg: "", chrome: "", environment: {}, scenarios: {} };

try {
  const ffmpegVersion = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).stdout.split("\n")[0] ?? "";
  report.ffmpeg = ffmpegVersion.trim();
  const movies = join(root, "movies");
  const library = createLibrary(rt.db, { name: "measure-progressive", root: movies, domain: "av" });
  const token = generateLanToken();
  // 直接生成到库目录，避免再拷贝 30s 1080p 文件。
  const prep = async (number: string, pixFmt: "yuv420p" | "yuv444p") => {
    const dir = join(movies, number);
    await mkdir(dir, { recursive: true });
    const videoPath = join(dir, `${number}.mp4`);
    if (!makeVideo(videoPath, pixFmt)) throw new Error(`failed to make ${pixFmt} video`);
    rt.db.run("insert into items (number, content_type, title) values (?, 'censored', ?)", [number, "测量片"]);
    rt.db.run(
      "insert into media_files (path, library_id, number, size, mtime_ms) values (?, ?, ?, ?, ?)",
      [videoPath, library.id, number, 1024, 1],
    );
    return rt.db.get<{ id: number }>("select rowid as id from media_files where number = ?", [number])!.id;
  };
  const directId = await prep("MEAS-001", "yuv420p");
  const transcodeId = await prep("MEAS-002", "yuv444p");

  server = (await startLanServer(rt, { token, port, portAttempts: 1, host: "127.0.0.1" })) as { port: number };
  const baseUrl = `http://127.0.0.1:${server.port}`;

  // 启动隔离的 headless Chrome（空 profile，不碰用户浏览器）
  const chromePort = 9300 + Math.floor(Math.random() * 400);
  const chromeProfile = join(root, "chrome-profile");
  chrome = Bun.spawn(
    [
      chromePath,
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--autoplay-policy=no-user-gesture-required",
      "--mute-audio",
      `--remote-debugging-port=${chromePort}`,
      `--user-data-dir=${chromeProfile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  let targets: any[] = [];
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${chromePort}/json/list`);
      targets = (await res.json()) as any[];
      if (targets.some((t) => t.type === "page")) break;
    } catch {
      // wait
    }
    await sleep(150);
  }
  const page = targets.find((t) => t.type === "page");
  if (!page?.webSocketDebuggerUrl) throw new Error("headless Chrome page target not found");
  const versionRes = await fetch(`http://127.0.0.1:${chromePort}/json/version`);
  const version = (await versionRes.json()) as { Browser?: string };
  report.chrome = version.Browser ?? "";
  cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  // 同源 JSON 页面，便于同源 fetch /video /hls /transcode（不加载播放器页面逻辑）
  await cdp.send("Page.navigate", { url: `${baseUrl}/api/capabilities?token=${encodeURIComponent(token)}` });
  for (let i = 0; i < 60; i += 1) {
    const state = await cdp.send<{ result?: { value?: string } }>("Runtime.evaluate", {
      expression: "location.origin",
      returnByValue: true,
    });
    if (state.result?.value === baseUrl) break;
    await sleep(100);
  }
  await cdp.send("Runtime.evaluate", { expression: buildPageScript(), returnByValue: true });

  const evalMeasure = async (fn: string, args: Record<string, unknown>): Promise<any> => {
    const expression = `(async () => await window.__kuraMeasure.${fn}(${JSON.stringify(args)}))()`;
    const res = await cdp!.send<{ result?: { value?: any }; exceptionDetails?: any }>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 300));
    return res.result?.value;
  };

  const trials = (n: number) => Array.from({ length: n }, (_, i) => i);
  const median = (values: (number | null | undefined)[]) => {
    const list = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
    if (list.length === 0) return null;
    const mid = Math.floor(list.length / 2);
    return list.length % 2 === 0 ? round((list[mid - 1]! + list[mid]!) / 2) : round(list[mid]!);
  };
  const summarize = (samples: any[]) => {
    const keys = new Set<string>();
    for (const s of samples) for (const k of Object.keys(s ?? {})) keys.add(k);
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const values = samples.map((s) => s?.[key]).filter((v) => v !== undefined);
      if (values.every((v) => typeof v === "number")) {
        out[key] = { median: median(values), runs: values.map((v) => round(v as number)) };
      } else if (key === "error") {
        out[key] = [...new Set(values)];
      } else if (values.length > 0 && typeof values[0] !== "object") {
        out[key] = values[0];
      }
    }
    return out;
  };

  const measure = async (label: string, fn: string, args: Record<string, unknown>, n = 3) => {
    const samples: any[] = [];
    for (const i of trials(n)) {
      resetLanTranscodeCache();
      const sample = await evalMeasure(fn, args);
      console.error(`${label} trial ${i}: ${JSON.stringify(sample)}`);
      samples.push(sample);
      if (i === 0) {
        // 失败就不重复浪费时间
        if (sample?.error) break;
      }
      await sleep(120);
    }
    const summary = summarize(samples);
    (report.scenarios as Record<string, unknown>)[label] = summary;
    console.error(`${label}: ${JSON.stringify(summary)}`);
  };

  const fullFileId = transcodeId;
  const copyFileId = directId;
  await measure("full_start0", "measureTranscode", {
    fileId: fullFileId, token, mode: "transcode", startSec: 0, timeoutMs: 25000,
  });
  await measure("full_seek_far_22", "measureTranscode", {
    fileId: fullFileId, token, mode: "transcode", startSec: 22, timeoutMs: 25000,
  });
  await measure("full_start0_buffered_seek_15", "measureTranscode", {
    fileId: fullFileId, token, mode: "transcode", startSec: 0, bufferedSeekTarget: 15, timeoutMs: 25000,
  });
  await measure("copy_start0", "measureTranscode", {
    fileId: copyFileId, token, mode: "copy", startSec: 0, timeoutMs: 25000,
  });
  await measure("copy_seek_far_22", "measureTranscode", {
    fileId: copyFileId, token, mode: "copy", startSec: 22, timeoutMs: 25000,
  });
  await measure("direct_start0_seek_22", "measureDirect", {
    fileId: directId, token, seekTarget: 22, timeoutMs: 25000,
  });
  await measure("hls_full_start0", "measureHls", {
    fileId: fullFileId, token, startSec: 0,
  });
  await measure("hls_full_seek_far_22", "measureHls", {
    fileId: fullFileId, token, startSec: 22,
  });

  report.environment = {
    platform: process.platform,
    arch: process.arch,
    cpus: cpus().length,
    wsl: (await Bun.file("/proc/version").text()).trim().slice(0, 120),
    note: "合成 testsrc2/sine 1080p24 30s；临时库 + 127.0.0.1 回环；headless Chrome Linux 软件合成/解码；非真机、非 Wi-Fi 实测。",
  };
  await writeFile(join(root, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  cdp?.close();
  if (chrome) {
    try { chrome.kill(); } catch { /* ignore */ }
  }
  if (server) {
    try { (server as any).close?.(); } catch { /* ignore */ }
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
